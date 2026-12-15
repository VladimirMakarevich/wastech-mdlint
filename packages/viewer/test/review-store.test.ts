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

import { afterEach, describe, expect, it } from "vitest";

import {
  cloneFolder,
  contentHash,
  type MarkChange,
  ReviewStore,
} from "../src/review-store.js";
import { defaultStateDir } from "../src/state-dir.js";

const COMMON_DIR = path.join(os.tmpdir(), "clone", ".git");

const dirs: string[] = [];

afterEach(async () => {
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
