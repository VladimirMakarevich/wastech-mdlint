import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import type * as Fs from "node:fs/promises";

import type * as Core from "@wastech-mdlint/core";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  cloneFolder,
  contentHash,
  type MarkChange,
  ReviewStore,
} from "../src/review-store.js";
import { defaultStateDir } from "../src/state-dir.js";

// Hooks a test can set to act at one exact step of a write in progress - as another viewer would
// while this one is stalled, or as a file system that refuses a read for a moment - instead of
// racing the store's own timing. The mocks below wrap the real functions and run a hook first only
// when it is set, so every other test here sees the real calls, failures included.
//   beforeWrite       before each text or index write through core's `writeFileAtomic`; the lock is
//                     created by the store itself, not through that write, so this never sees it
//   afterCommitCheck  after the store's `commitIf` has answered, before the index is renamed
//   beforeRename      before each `rename` the store makes itself, which is how it takes over a
//                     stale lock
//   beforeRead        before each `readFile`, which is how the store reads its lock back
const hooks = vi.hoisted(() => ({
  beforeWrite: undefined as ((target: string) => Promise<void>) | undefined,
  afterCommitCheck: undefined as
    | ((target: string) => Promise<void>)
    | undefined,
  beforeRename: undefined as ((from: string) => Promise<void>) | undefined,
  beforeRead: undefined as ((file: string) => Promise<void>) | undefined,
}));

vi.mock("@wastech-mdlint/core", async (importOriginal) => {
  const actual: typeof Core = await importOriginal();
  return {
    ...actual,
    writeFileAtomic: async (
      target: string,
      content: string,
      options: Core.AtomicWriteOptions = {},
    ) => {
      await hooks.beforeWrite?.(target);
      const { commitIf } = options;
      return actual.writeFileAtomic(
        target,
        content,
        commitIf === undefined
          ? {}
          : {
              commitIf: async () => {
                const answer = await commitIf();
                await hooks.afterCommitCheck?.(target);
                return answer;
              },
            },
      );
    },
  };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual: typeof Fs = await importOriginal();
  return {
    ...actual,
    readFile: async (file: string, options?: BufferEncoding) => {
      await hooks.beforeRead?.(String(file));
      return actual.readFile(file, options);
    },
    rename: async (from: string, to: string) => {
      await hooks.beforeRename?.(String(from));
      return actual.rename(from, to);
    },
  };
});

const COMMON_DIR = path.join(os.tmpdir(), "clone", ".git");

const dirs: string[] = [];

afterEach(async () => {
  hooks.beforeWrite = undefined;
  hooks.afterCommitCheck = undefined;
  hooks.beforeRename = undefined;
  hooks.beforeRead = undefined;
  vi.useRealTimers();
  await Promise.all(
    dirs.splice(0).map(async (dir) => {
      // A test that took write permission away gives it back first, or the folder cannot be removed.
      await chmod(dir, 0o700).catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }),
  );
});

async function stateDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wastech-viewer-state-"));
  dirs.push(dir);
  return dir;
}

// A host started in the clone's `docs/` folder, as the viewer may be: paths cross to the top level.
function store(
  dir: string,
  options: { lockWaitMs?: number } = {},
): ReviewStore {
  return new ReviewStore({
    stateDir: dir,
    commonDir: COMMON_DIR,
    keyOf: (relPath) => `docs/${relPath}`,
    ...options,
  });
}

function mark(relPath: string, text: string): MarkChange {
  return { kind: "mark", path: relPath, hash: contentHash(text), text };
}

// One document of a list a page sends to be marked as a whole.
function listed(relPath: string, text: string, oldPath?: string) {
  return {
    path: relPath,
    ...(oldPath === undefined ? {} : { oldPath }),
    hash: contentHash(text),
    text,
  };
}

async function statusOf(
  target: ReviewStore,
  entry: { path: string; oldPath?: string; text: string },
) {
  const read = await target.read();
  if (!read.ok) {
    throw new Error(read.message);
  }
  return read.marks.status({
    path: entry.path,
    ...(entry.oldPath === undefined ? {} : { oldPath: entry.oldPath }),
    hash: contentHash(entry.text),
  });
}

async function saved(target: ReviewStore, change: MarkChange): Promise<void> {
  const outcome = await target.update(change);
  if (!outcome.ok) {
    throw new Error(outcome.message);
  }
}

describe("contentHash", () => {
  it("hashes the text a reader sees, whatever its line endings or byte order mark", () => {
    const lf = "# Title\n\nText.\n";
    expect(contentHash("# Title\r\n\r\nText.\r\n")).toBe(contentHash(lf));
    expect(contentHash(`${String.fromCharCode(0xfeff)}${lf}`)).toBe(
      contentHash(lf),
    );
    expect(contentHash("# Title\n\nText!\n")).not.toBe(contentHash(lf));
  });
});

describe("defaultStateDir", () => {
  it("uses each platform's place for local state", () => {
    expect(
      defaultStateDir(
        "win32",
        { LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local" },
        "C:\\Users\\me",
      ),
    ).toBe("C:\\Users\\me\\AppData\\Local\\wastech-mdlint\\viewer");
    expect(defaultStateDir("win32", {}, "C:\\Users\\me")).toBe(
      "C:\\Users\\me\\AppData\\Local\\wastech-mdlint\\viewer",
    );
    expect(defaultStateDir("darwin", {}, "/Users/me")).toBe(
      "/Users/me/Library/Application Support/wastech-mdlint/viewer",
    );
    expect(
      defaultStateDir("linux", { XDG_STATE_HOME: "/data/state" }, "/home/me"),
    ).toBe("/data/state/wastech-mdlint/viewer");
    expect(defaultStateDir("linux", {}, "/home/me")).toBe(
      "/home/me/.local/state/wastech-mdlint/viewer",
    );
  });

  it("ignores a relative XDG_STATE_HOME, as the XDG specification asks", () => {
    expect(
      defaultStateDir("linux", { XDG_STATE_HOME: "state" }, "/home/me"),
    ).toBe("/home/me/.local/state/wastech-mdlint/viewer");
  });
});

describe("cloneFolder", () => {
  it("names a clone's folder after it, with a hash of its git directory", () => {
    const folder = cloneFolder(path.join(os.tmpdir(), "my repo", ".git"));
    expect(folder).toMatch(/^my-repo-[0-9a-f]{16}$/);
    expect(cloneFolder(path.join(os.tmpdir(), "my repo", ".git"))).toBe(folder);
    expect(
      cloneFolder(path.join(os.tmpdir(), "other", "my repo", ".git")),
    ).not.toBe(folder);
    expect(cloneFolder(path.join(os.tmpdir(), "mirror.git"))).toMatch(
      /^mirror-[0-9a-f]{16}$/,
    );
    expect(cloneFolder(path.join(os.tmpdir(), "Проект", ".git"))).toMatch(
      /^repository-[0-9a-f]{16}$/,
    );
  });
});

describe("ReviewStore", () => {
  it("creates nothing to read, and reads no marks where none were made", async () => {
    const dir = await stateDir();
    const absent = path.join(dir, "not-yet");
    const read = await store(absent).read();
    expect(read.ok && [...read.marks.documents]).toEqual([]);
    await expect(stat(absent)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("follows content: reviewed, changed since review, and unreviewed", async () => {
    const target = store(await stateDir());
    await saved(target, mark("guide.md", "v1\r\n"));
    expect(await statusOf(target, { path: "guide.md", text: "v1\n" })).toEqual({
      status: "reviewed",
    });
    expect(await statusOf(target, { path: "guide.md", text: "v2\n" })).toEqual({
      status: "changed",
      since: contentHash("v1\n"),
    });
    expect(await statusOf(target, { path: "other.md", text: "v2\n" })).toEqual({
      status: "unreviewed",
    });
    expect(await target.snapshot(contentHash("v1\n"))).toBe("v1\n");
  });

  it("keeps a renamed document with the same text reviewed, and finds a text reviewed under any path", async () => {
    const target = store(await stateDir());
    await saved(target, mark("old.md", "text\n"));
    expect(
      await statusOf(target, {
        path: "new.md",
        oldPath: "old.md",
        text: "text\n",
      }),
    ).toEqual({ status: "reviewed" });
    expect(await statusOf(target, { path: "copy.md", text: "text\n" })).toEqual(
      {
        status: "reviewed",
      },
    );
    expect(
      await statusOf(target, {
        path: "new.md",
        oldPath: "old.md",
        text: "edited\n",
      }),
    ).toEqual({ status: "changed", since: contentHash("text\n") });
  });

  it("counts a reviewed deletion for its own path only", async () => {
    const target = store(await stateDir());
    await saved(target, mark("gone.md", ""));
    expect(await statusOf(target, { path: "gone.md", text: "" })).toEqual({
      status: "reviewed",
    });
    expect(await statusOf(target, { path: "also-gone.md", text: "" })).toEqual({
      status: "unreviewed",
    });
  });

  it("remembers earlier versions, so a branch with a text reviewed before finds it reviewed", async () => {
    const target = store(await stateDir());
    await saved(target, mark("guide.md", "on the feature branch\n"));
    await saved(target, mark("guide.md", "on another branch\n"));
    expect(
      await statusOf(target, {
        path: "guide.md",
        text: "on the feature branch\n",
      }),
    ).toEqual({ status: "reviewed" });
    expect(
      await statusOf(target, { path: "guide.md", text: "third\n" }),
    ).toEqual({
      status: "changed",
      since: contentHash("on another branch\n"),
    });
  });

  it("keys paths from the work tree's top level, and writes the same marks the same way", async () => {
    const dir = await stateDir();
    const target = store(dir);
    await saved(target, mark("b.md", "b\n"));
    await saved(target, mark("a.md", "a\n"));
    const index = await readFile(
      path.join(target.directory, "review.json"),
      "utf8",
    );
    expect(JSON.parse(index)).toEqual({
      format: 2,
      repository: COMMON_DIR,
      documents: {
        "docs/a.md": [contentHash("a\n")],
        "docs/b.md": [contentHash("b\n")],
      },
      sections: {},
    });
    expect(index.indexOf('"docs/a.md"')).toBeLessThan(
      index.indexOf('"docs/b.md"'),
    );
    expect(target.directory).toBe(path.join(dir, cloneFolder(COMMON_DIR)));
  });

  it("unmarks a text under every path, and drops the texts no mark refers to", async () => {
    const target = store(await stateDir());
    await saved(target, mark("one.md", "shared\n"));
    await saved(target, mark("two.md", "shared\n"));
    await saved(target, mark("three.md", "own\n"));
    await saved(target, {
      kind: "unmark",
      path: "one.md",
      hash: contentHash("shared\n"),
    });
    expect(
      await statusOf(target, { path: "two.md", text: "shared\n" }),
    ).toEqual({
      status: "unreviewed",
    });
    expect(await readdir(path.join(target.directory, "texts"))).toEqual([
      `${contentHash("own\n")}.md`,
    ]);
  });

  it("forgets every version of the documents a reset names", async () => {
    const target = store(await stateDir());
    await saved(target, mark("guide.md", "v1\n"));
    await saved(target, mark("guide.md", "v2\n"));
    await saved(target, mark("kept.md", "kept\n"));
    await saved(target, {
      kind: "reset",
      documents: [{ path: "guide.md", hash: contentHash("v3\n") }],
    });
    expect(await statusOf(target, { path: "guide.md", text: "v3\n" })).toEqual({
      status: "unreviewed",
    });
    expect(await statusOf(target, { path: "kept.md", text: "kept\n" })).toEqual(
      {
        status: "reviewed",
      },
    );
    expect(await readdir(path.join(target.directory, "texts"))).toEqual([
      `${contentHash("kept\n")}.md`,
    ]);
  });

  it("keeps a few versions per path, not every one ever reviewed", async () => {
    const target = store(await stateDir());
    for (let version = 1; version <= 12; version += 1) {
      await saved(target, mark("guide.md", `v${String(version)}\n`));
    }
    expect(
      await statusOf(target, { path: "guide.md", text: "v1\n" }),
    ).toMatchObject({
      status: "changed",
    });
    expect(await statusOf(target, { path: "guide.md", text: "v3\n" })).toEqual({
      status: "reviewed",
    });
    expect(await readdir(path.join(target.directory, "texts"))).toHaveLength(
      10,
    );
  });

  // Two viewers of one clone - two ports, or a viewer per worktree - marking at the same moment.
  // Without the lock both would read the same index and the later rename would drop the other's
  // marks; with it every mark of both survives.
  it("merges concurrent marks from two viewers of one clone", async () => {
    const dir = await stateDir();
    const first = store(dir);
    const second = store(dir);
    const paths = Array.from(
      { length: 8 },
      (_, index) => `doc-${String(index)}.md`,
    );
    await Promise.all(
      paths.flatMap((relPath) => [
        saved(first, mark(`a/${relPath}`, `a ${relPath}\n`)),
        saved(second, mark(`b/${relPath}`, `b ${relPath}\n`)),
      ]),
    );
    const read = await first.read();
    expect(read.ok && read.marks.documents.size).toBe(16);
    await expect(
      stat(path.join(first.directory, "review.lock")),
    ).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("takes over a lock a viewer left behind when it died while writing", async () => {
    const target = store(await stateDir());
    await mkdir(target.directory, { recursive: true });
    const lock = path.join(target.directory, "review.lock");
    await writeFile(lock, "12345\n");
    const longAgo = new Date(Date.now() - 60_000);
    await utimes(lock, longAgo, longAgo);
    await saved(target, mark("guide.md", "text\n"));
    await expect(stat(lock)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("says another viewer is busy rather than writing past a lock that is still held", async () => {
    const target = store(await stateDir(), { lockWaitMs: 100 });
    await mkdir(target.directory, { recursive: true });
    await writeFile(path.join(target.directory, "review.lock"), "12345\n");
    expect(await target.update(mark("guide.md", "text\n"))).toMatchObject({
      ok: false,
      status: "busy",
    });
    expect((await readdir(target.directory)).sort()).toEqual([
      "review.lock",
      "texts",
    ]);
  });

  // What another viewer leaves in the lock once it has taken it over: its own process id and token.
  const OTHER_LOCK = "999\nanother-viewer-token\n";

  // A viewer stalled past the stale age while writing - suspended, or its clock stepped - finds on
  // resuming that another took the lock over. The defect this guards: it went on, renamed an index
  // read before the other's over it, dropping the other's mark, and then deleted the other's lock,
  // letting a third viewer in. It must give up before the index is renamed, say so, and leave the
  // lock alone - whether the takeover came while a text was written or during the index's own write,
  // which is the slow part the last check comes after.
  it.each([
    [
      "while a text is written",
      (file: string, index: string) => file !== index,
    ],
    [
      "while the index is written",
      (file: string, index: string) => file === index,
    ],
  ])(
    "gives up a write whose lock another viewer took over %s, and leaves that viewer's lock alone",
    async (_moment, takeOverAt) => {
      const target = store(await stateDir());
      await saved(target, mark("kept.md", "kept\n"));
      const index = path.join(target.directory, "review.json");
      const lock = path.join(target.directory, "review.lock");
      const before = await readFile(index, "utf8");
      hooks.beforeWrite = async (file) => {
        if (takeOverAt(file, index)) {
          await rm(lock);
          await writeFile(lock, OTHER_LOCK, { flag: "wx" });
        }
      };
      expect(await target.update(mark("guide.md", "text\n"))).toEqual({
        ok: false,
        status: "busy",
        message: expect.stringMatching(/took over saving review marks/),
      });
      expect(await readFile(index, "utf8")).toBe(before);
      expect(await readFile(lock, "utf8")).toBe(OTHER_LOCK);
      expect(
        (await readdir(target.directory)).filter((name) =>
          name.endsWith(".tmp"),
        ),
      ).toEqual([]);

      // Once that viewer lets go, the same mark goes through.
      hooks.beforeWrite = undefined;
      await rm(lock);
      await saved(target, mark("guide.md", "text\n"));
      expect(
        await statusOf(target, { path: "guide.md", text: "text\n" }),
      ).toEqual({ status: "reviewed" });
    },
  );

  // A takeover in the moment between the last check and the index rename itself is not caught, but
  // even then the lock the other viewer made is never this write's to remove.
  it("never removes a lock another viewer made in its place", async () => {
    const target = store(await stateDir());
    await mkdir(target.directory, { recursive: true });
    const lock = path.join(target.directory, "review.lock");
    hooks.afterCommitCheck = async () => {
      await rm(lock);
      await writeFile(lock, OTHER_LOCK, { flag: "wx" });
    };
    await saved(target, mark("guide.md", "text\n"));
    expect(await readFile(lock, "utf8")).toBe(OTHER_LOCK);
  });

  // Reading the lock back can fail for a moment without saying anything about whose it is - Windows
  // refuses to open a file a virus scanner is checking. Taken as "not mine", that failure made a
  // write that still held the lock give up as if another viewer had taken it over, and left the
  // lock behind to block every viewer of the clone until it turned stale.
  it("reads its lock again when a read fails for a moment, and saves the mark", async () => {
    const target = store(await stateDir());
    await mkdir(target.directory, { recursive: true });
    const lock = path.join(target.directory, "review.lock");
    let refused = 0;
    hooks.beforeRead = (file) => {
      if (file === lock && refused < 2) {
        refused += 1;
        return Promise.reject(
          Object.assign(new Error("busy"), { code: "EBUSY" }),
        );
      }
      return Promise.resolve();
    };
    await saved(target, mark("guide.md", "text\n"));
    expect(refused).toBe(2);
    expect(
      await statusOf(target, { path: "guide.md", text: "text\n" }),
    ).toEqual({ status: "reviewed" });
    await expect(stat(lock)).rejects.toMatchObject({ code: "ENOENT" });
  });

  // A lock that cannot be read at all proves nothing either way: the write reports the failure it
  // is, not another viewer's write, changes no mark, and still removes the lock, since leaving its
  // own behind would block every mark of every viewer until it turned stale.
  it("reports a lock it cannot read back as a failure, and still lets go of it", async () => {
    const target = store(await stateDir());
    await saved(target, mark("kept.md", "kept\n"));
    const index = path.join(target.directory, "review.json");
    const lock = path.join(target.directory, "review.lock");
    const before = await readFile(index, "utf8");
    hooks.beforeRead = (file) =>
      file === lock
        ? Promise.reject(Object.assign(new Error("busy"), { code: "EBUSY" }))
        : Promise.resolve();
    expect(await target.update(mark("guide.md", "text\n"))).toEqual({
      ok: false,
      status: "failed",
      message:
        "The review mark could not be saved (EBUSY); nothing was changed.",
    });
    hooks.beforeRead = undefined;
    expect(await readFile(index, "utf8")).toBe(before);
    await expect(stat(lock)).rejects.toMatchObject({ code: "ENOENT" });
  });

  // Two viewers can find the same stale lock at once. The defect this guards: each removed whatever
  // lock was at the path, so the slower one removed the lock the faster had just made in place of
  // the stale one. Here the other viewer replaces the stale lock just before this one moves it
  // aside: this one must put the other's lock back, wait on it as on any live lock, and leave
  // nothing of its own beside it.
  it("removes only the stale lock it found, never one another viewer made in its place", async () => {
    const target = store(await stateDir(), { lockWaitMs: 100 });
    await mkdir(target.directory, { recursive: true });
    const lock = path.join(target.directory, "review.lock");
    await writeFile(lock, "12345\n");
    const longAgo = new Date(Date.now() - 60_000);
    await utimes(lock, longAgo, longAgo);
    hooks.beforeRename = async (from) => {
      if (from === lock) {
        hooks.beforeRename = undefined;
        await rm(lock);
        await writeFile(lock, OTHER_LOCK, { flag: "wx" });
      }
    };
    expect(await target.update(mark("guide.md", "text\n"))).toMatchObject({
      ok: false,
      status: "busy",
    });
    expect(await readFile(lock, "utf8")).toBe(OTHER_LOCK);
    expect((await readdir(target.directory)).sort()).toEqual([
      "review.lock",
      "texts",
    ]);
  });

  // A single file can be slow - a virus scanner holding a new file - so the lock is touched on a
  // timer through the whole write, not only between files: here it is aged past the stale age while
  // the index is being written, and must be fresh again before that write ends, or another viewer
  // would take it over. The timer is faked so it fires when the test says, not when a slow machine
  // happens to let it.
  it("keeps its lock fresh while one slow file is written", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const target = store(await stateDir());
    await mkdir(target.directory, { recursive: true });
    const index = path.join(target.directory, "review.json");
    const lock = path.join(target.directory, "review.lock");
    let refreshed = false;
    hooks.beforeWrite = async (file) => {
      if (file !== index) {
        return;
      }
      const longAgo = new Date(Date.now() - 60_000);
      await utimes(lock, longAgo, longAgo);
      vi.advanceTimersByTime(1_000);
      // The touch is a file-system call of its own: wait for it to land.
      for (let tries = 0; tries < 400 && !refreshed; tries += 1) {
        refreshed = Date.now() - (await stat(lock)).mtimeMs < 10_000;
        if (!refreshed) {
          await delay(5);
        }
      }
    };
    await saved(target, mark("guide.md", "text\n"));
    expect(refreshed).toBe(true);
    await expect(stat(lock)).rejects.toMatchObject({ code: "ENOENT" });
  });

  // A write that never finishes - a file on a share that never answers - must not hold the clone's
  // lock for as long as its process lives. Past a minute the timer stops touching the lock, so it
  // turns stale and other viewers can mark again. The clock is faked to jump past that minute
  // without the test waiting it out.
  it("stops keeping its lock fresh once a write has run for a minute", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const target = store(await stateDir());
    await mkdir(target.directory, { recursive: true });
    const index = path.join(target.directory, "review.json");
    const lock = path.join(target.directory, "review.lock");
    const longAgo = new Date(Date.now() - 60_000);
    let mtimeAfter = 0;
    hooks.beforeWrite = async (file) => {
      if (file !== index) {
        return;
      }
      await utimes(lock, longAgo, longAgo);
      vi.setSystemTime(Date.now() + 61_000);
      vi.advanceTimersByTime(1_000);
      // Time for a touch to land, had one been started.
      await delay(50);
      mtimeAfter = (await stat(lock)).mtimeMs;
    };
    await saved(target, mark("guide.md", "text\n"));
    expect(Math.abs(mtimeAfter - longAgo.getTime())).toBeLessThan(1_000);
  });

  it("leaves a marks file it cannot read as it is, and refuses to write over it", async () => {
    const target = store(await stateDir());
    await mkdir(target.directory, { recursive: true });
    const index = path.join(target.directory, "review.json");
    for (const text of ["{ not json", '{"format":3,"documents":{}}']) {
      await writeFile(index, text);
      const read = await target.read();
      expect(read.ok).toBe(false);
      expect(await target.update(mark("guide.md", "text\n"))).toMatchObject({
        ok: false,
        status: "refused",
      });
      expect(await readFile(index, "utf8")).toBe(text);
    }
  });

  it("reads marks saved before sections were kept", async () => {
    const target = store(await stateDir());
    await mkdir(target.directory, { recursive: true });
    await writeFile(
      path.join(target.directory, "review.json"),
      JSON.stringify({
        format: 1,
        repository: COMMON_DIR,
        documents: { "docs/guide.md": [contentHash("v1\n")] },
      }),
    );
    expect(await statusOf(target, { path: "guide.md", text: "v1\n" })).toEqual({
      status: "reviewed",
    });
  });

  // A document marked as a whole records its sections as they were; an edit to one section leaves
  // the others reviewed, and that one section can then be marked on its own.
  it("keeps sections reviewed while their own text holds, and counts a document done when all are", async () => {
    const target = store(await stateDir());
    const sections = (intro: string, use: string) => [
      { key: "", hash: contentHash(intro) },
      { key: "use", hash: contentHash(use) },
    ];
    await saved(target, {
      ...mark("guide.md", "v1\n"),
      sections: sections("intro", "use v1"),
    });

    const read = async () => {
      const result = await target.read();
      if (!result.ok) {
        throw new Error(result.message);
      }
      return result.marks;
    };
    let marks = await read();
    const edited = sections("intro", "use v2");
    expect(
      marks.status({
        path: "guide.md",
        hash: contentHash("v2\n"),
        sections: edited,
      }),
    ).toEqual({ status: "changed", since: contentHash("v1\n") });
    expect(marks.sectionStatus({ path: "guide.md", ...edited[0]! })).toBe(
      "reviewed",
    );
    expect(marks.sectionStatus({ path: "guide.md", ...edited[1]! })).toBe(
      "changed",
    );

    await saved(target, {
      kind: "section",
      path: "guide.md",
      ...edited[1]!,
      reviewed: true,
    });
    marks = await read();
    expect(
      marks.status({
        path: "guide.md",
        hash: contentHash("v2\n"),
        sections: edited,
      }),
    ).toEqual({ status: "reviewed" });

    await saved(target, {
      kind: "section",
      path: "guide.md",
      ...edited[1]!,
      reviewed: false,
    });
    marks = await read();
    expect(marks.sectionStatus({ path: "guide.md", ...edited[1]! })).toBe(
      "changed",
    );

    await saved(target, {
      kind: "reset",
      documents: [{ path: "guide.md", hash: contentHash("v2\n") }],
    });
    marks = await read();
    expect(marks.sectionStatus({ path: "guide.md", ...edited[0]! })).toBe(
      "unreviewed",
    );
    expect(
      JSON.parse(
        await readFile(path.join(target.directory, "review.json"), "utf8"),
      ),
    ).toMatchObject({ format: 2, documents: {}, sections: {} });
  });

  // Marking everything a page listed: what the reader had left is marked at the version the page
  // shows, with its sections, under the path the document has now. A document the marks already
  // count as reviewed - as it is, or through the name a rename took it from - keeps exactly the
  // versions it had, in their order: marking it again would make an older text the newest reviewed
  // one, and "since my last review" would then compare with the wrong version.
  it("marks every listed document in one change, leaving the ones its own marks hold reviewed as they are", async () => {
    const target = store(await stateDir());
    await saved(target, mark("kept.md", "k1\n"));
    await saved(target, mark("kept.md", "k2\n"));
    await saved(target, mark("guide.md", "v1\n"));
    await saved(target, mark("old.md", "moved\n"));
    await saved(target, mark("was.md", "r1\n"));
    await saved(target, mark("source.md", "same\n"));
    const sections = [
      { key: "", hash: contentHash("intro") },
      { key: "use", hash: contentHash("use") },
    ];
    await saved(target, {
      kind: "mark-all",
      documents: [
        listed("kept.md", "k1\n"),
        listed("guide.md", "v2\n"),
        { ...listed("new.md", "new\n"), sections },
        listed("moved.md", "moved\n", "old.md"),
        listed("renamed.md", "r2\n", "was.md"),
        // Reviewed only because another path holds the same text: marked under its own path too,
        // or it would turn unreviewed once newer versions of that other path push the text out.
        listed("copy.md", "same\n"),
      ],
    });
    const index = JSON.parse(
      await readFile(path.join(target.directory, "review.json"), "utf8"),
    ) as { documents: unknown; sections: unknown };
    expect(index.documents).toEqual({
      "docs/guide.md": [contentHash("v2\n"), contentHash("v1\n")],
      "docs/kept.md": [contentHash("k2\n"), contentHash("k1\n")],
      "docs/new.md": [contentHash("new\n")],
      "docs/old.md": [contentHash("moved\n")],
      "docs/copy.md": [contentHash("same\n")],
      "docs/renamed.md": [contentHash("r2\n")],
      "docs/source.md": [contentHash("same\n")],
      "docs/was.md": [contentHash("r1\n")],
    });
    expect(index.sections).toEqual({
      "docs/new.md": { "": [contentHash("intro")], use: [contentHash("use")] },
    });
    for (const entry of [
      { path: "kept.md", text: "k1\n" },
      { path: "guide.md", text: "v2\n" },
      { path: "new.md", text: "new\n" },
      { path: "moved.md", oldPath: "old.md", text: "moved\n" },
      { path: "renamed.md", oldPath: "was.md", text: "r2\n" },
    ]) {
      expect(await statusOf(target, entry), entry.path).toEqual({
        status: "reviewed",
      });
    }
    expect(
      (await readdir(path.join(target.directory, "texts"))).sort(),
    ).toEqual(
      [
        "k1\n",
        "k2\n",
        "v1\n",
        "v2\n",
        "new\n",
        "moved\n",
        "r1\n",
        "r2\n",
        "same\n",
      ]
        .map((text) => `${contentHash(text)}.md`)
        .sort(),
    );
  });

  it("marks nothing of a list while another viewer holds the lock", async () => {
    const target = store(await stateDir(), { lockWaitMs: 100 });
    await saved(target, mark("kept.md", "kept\n"));
    const index = path.join(target.directory, "review.json");
    const before = await readFile(index, "utf8");
    await writeFile(path.join(target.directory, "review.lock"), "12345\n");
    expect(
      await target.update({
        kind: "mark-all",
        documents: [listed("a.md", "a\n"), listed("b.md", "b\n")],
      }),
    ).toMatchObject({ ok: false, status: "busy" });
    expect(await readFile(index, "utf8")).toBe(before);
    expect(await readdir(path.join(target.directory, "texts"))).toEqual([
      `${contentHash("kept\n")}.md`,
    ]);
  });

  // @boundary-guard write-failure
  //
  // Marking a whole list writes a text per document before the index that refers to them, so a
  // failure at the index comes after several files were created. Here the index is a link to a file
  // in a folder that refuses new files, where its temporary copy has to go: every listed text is
  // written, then the index fails. That must be reported as a failure, the index must be as it was,
  // and every text this mark created must be gone again, with no temporary file or lock left. The
  // same list goes through once the folder accepts files, which shows the index was the only thing
  // in the way. A link and POSIX permissions are what make this happen, so it runs where both apply:
  // not on Windows, and not as root, which the permissions do not stop.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "takes back every text of a list whose index could not be written",
    async () => {
      const dir = await stateDir();
      const target = store(dir);
      await saved(target, mark("kept.md", "kept\n"));
      const index = path.join(target.directory, "review.json");
      const before = await readFile(index, "utf8");
      const elsewhere = path.join(dir, "elsewhere");
      await mkdir(elsewhere);
      await writeFile(path.join(elsewhere, "review.json"), before);
      await rm(index);
      await symlink(path.join(elsewhere, "review.json"), index);
      const change: MarkChange = {
        kind: "mark-all",
        documents: [
          listed("a.md", "a\n"),
          listed("b.md", "b\n"),
          listed("c.md", "c\n"),
        ],
      };
      await chmod(elsewhere, 0o500);
      try {
        expect(await target.update(change)).toEqual({
          ok: false,
          status: "failed",
          message: expect.stringMatching(
            /^The review mark could not be saved \([A-Z]+\); nothing was changed\.$/,
          ),
        });
        expect(await readFile(index, "utf8")).toBe(before);
        expect(await readdir(elsewhere)).toEqual(["review.json"]);
        expect((await readdir(target.directory)).sort()).toEqual([
          "review.json",
          "texts",
        ]);
        expect(await readdir(path.join(target.directory, "texts"))).toEqual([
          `${contentHash("kept\n")}.md`,
        ]);
      } finally {
        await chmod(elsewhere, 0o700);
      }
      await saved(target, change);
      expect(await readdir(path.join(target.directory, "texts"))).toHaveLength(
        4,
      );
      expect(await statusOf(target, { path: "c.md", text: "c\n" })).toEqual({
        status: "reviewed",
      });
    },
  );

  // @boundary-guard write-failure
  //
  // The clone's folder losing its write permission after a first mark: the next mark fails before
  // anything is staged. It must be reported as a failure, leave the marks the folder already held
  // exactly as they were, and leave no temporary file or lock beside them. POSIX permissions are
  // what make the folder unwritable, so this runs where they apply: not on Windows, and not as
  // root, which they do not stop. The HTTP test of the same failure, which runs everywhere, is in
  // `review.test.ts`.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "reports a mark it could not write and leaves the marks it had whole",
    async () => {
      const dir = await stateDir();
      const target = store(dir);
      await saved(target, mark("guide.md", "v1\n"));
      const before = await readFile(
        path.join(target.directory, "review.json"),
        "utf8",
      );
      await chmod(path.join(target.directory, "texts"), 0o500);
      await chmod(target.directory, 0o500);
      dirs.push(target.directory, path.join(target.directory, "texts"));
      try {
        expect(await target.update(mark("guide.md", "v2\n"))).toEqual({
          ok: false,
          status: "failed",
          message: expect.stringMatching(
            /^The review mark could not be saved \([A-Z]+\); nothing was changed\.$/,
          ),
        });
        expect(
          await readFile(path.join(target.directory, "review.json"), "utf8"),
        ).toBe(before);
        expect((await readdir(target.directory)).sort()).toEqual([
          "review.json",
          "texts",
        ]);
        expect(await readdir(path.join(target.directory, "texts"))).toEqual([
          `${contentHash("v1\n")}.md`,
        ]);
      } finally {
        await chmod(path.join(target.directory, "texts"), 0o700);
        await chmod(target.directory, 0o700);
      }
    },
  );
});
