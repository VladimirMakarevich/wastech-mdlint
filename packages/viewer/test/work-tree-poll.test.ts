import { mkdtempSync, rmSync, watch } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { request } from "node:http";
import os from "node:os";
import path from "node:path";

import { openGitRepository, type GitRepository } from "@wastech-mdlint/core";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  type GitFixture,
  hasGit,
  makeRepo,
} from "../../core/test/support/git-fixture.js";
import { startViewer, type RunningViewer } from "../src/server.js";
import { skipsUnder, workTreeWatchOptions } from "../src/watch.js";
import { pollWorkTree } from "../src/work-tree-poll.js";

// A viewer that cannot watch the work tree - on Linux, most often because editors have spent the
// per-user inotify limit - used to keep the corpus and the review of the branch exactly as they were
// at startup, for as long as it ran: an edit made afterwards never reached a page, and the Changes
// section said "No document changed" while `git status` listed the edit. These tests pin the two
// halves of the fix: the watch no longer spends watches on folders it never reports, and a viewer
// whose watch fails asks git for changes instead.

const TIMEOUT_MS = 30_000;

async function until(
  condition: () => boolean | Promise<boolean>,
  timeoutMs = 10_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return condition();
}

describe("workTreeWatchOptions", () => {
  // Matched against the path Node hands over, in the platform's separators; the folders it ignores
  // are exactly the ones whose events the viewer drops anyway, so nothing the corpus could use is lost.
  it.each([
    ["node_modules", true],
    [path.join("packages", "a", "node_modules"), true],
    [path.join("node_modules", "x", "README.md"), true],
    [".git", true],
    [path.join(".git", "objects"), true],
    ["docs", false],
    [path.join("docs", "guide.md"), false],
    [".github", false],
    ["node_modules.md", false],
  ])("ignores %s → %s", (filename, expected) => {
    expect(workTreeWatchOptions().ignore(filename)).toBe(expected);
  });
});

// Whether this Node knows `fs.watch`'s `ignore`: one that does validates it, one that does not skips
// it without a word and watches every folder, which is what this test would then see.
// Asked of an empty folder of its own, so a Node that does not validate the option watches nothing.
const watchKnowsIgnore = (() => {
  const empty = mkdtempSync(path.join(os.tmpdir(), "mdlint-ignore-"));
  try {
    watch(empty, {
      recursive: true,
      ignore: 1,
    } as unknown as Parameters<typeof watch>[1]).close();
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ERR_INVALID_ARG_TYPE";
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
})();

// The inotify watches this process holds, from its open descriptors: one `inotify` line per watch.
async function inotifyWatches(): Promise<number> {
  let count = 0;
  for (const fd of await readdir("/proc/self/fdinfo")) {
    const info = await readFile(`/proc/self/fdinfo/${fd}`, "utf8").catch(
      () => "",
    );
    count += info
      .split("\n")
      .filter((line) => line.startsWith("inotify")).length;
  }
  return count;
}

describe.skipIf(process.platform !== "linux" || !watchKnowsIgnore)(
  "watching the work tree on Linux",
  () => {
    // Linux is where a recursive watch costs one watch per folder, so it is where a dependency
    // folder's thousands of folders exhaust the limit; this counts what the watch actually holds.
    it(
      "spends no watch on the folders inside node_modules or .git",
      async () => {
        const dir = await mkdtemp(path.join(os.tmpdir(), "mdlint-watch-"));
        try {
          await mkdir(path.join(dir, "docs"));
          const hidden = 30;
          for (let index = 0; index < hidden; index += 1) {
            await mkdir(
              path.join(dir, "node_modules", `package-${String(index)}`),
              { recursive: true },
            );
            await mkdir(path.join(dir, ".git", "objects", String(index)), {
              recursive: true,
            });
          }
          const before = await inotifyWatches();
          const watcher = watch(dir, workTreeWatchOptions());
          try {
            // The root and `docs`, whatever else Node adds for itself - never one per hidden folder.
            expect((await inotifyWatches()) - before).toBeLessThan(hidden);
          } finally {
            watcher.close();
          }
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      },
      TIMEOUT_MS,
    );

    // A build's output or a worktree checked out inside the repository is where the folders come
    // from on a real machine: in one measured repository, 3,300 of its 4,000 watched folders.
    it(
      "spends no watch on the folders a scope skips",
      async () => {
        const dir = await mkdtemp(path.join(os.tmpdir(), "mdlint-watch-"));
        try {
          await mkdir(path.join(dir, "docs"));
          const hidden = 30;
          for (let index = 0; index < hidden; index += 1) {
            await mkdir(
              path.join(dir, ".claude", "worktrees", `tree-${String(index)}`),
              { recursive: true },
            );
          }
          const before = await inotifyWatches();
          const watcher = watch(
            dir,
            workTreeWatchOptions(
              skipsUnder({ skipped: [".claude/worktrees"] }),
            ),
          );
          try {
            // The root, `docs` and `.claude` - never one per skipped folder.
            expect((await inotifyWatches()) - before).toBeLessThan(hidden);
          } finally {
            watcher.close();
          }
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      },
      TIMEOUT_MS,
    );
  },
);

describe.skipIf(!hasGit)(
  "asking git instead of watching (requires git on PATH)",
  () => {
    let fixture: GitFixture;
    let viewer: RunningViewer | undefined;

    afterEach(async () => {
      await viewer?.close();
      viewer = undefined;
      vi.restoreAllMocks();
    });

    async function repository(): Promise<GitRepository> {
      const opened = await openGitRepository(fixture.repo, {
        env: fixture.env,
      });
      if (!opened.available) {
        throw new Error(opened.message);
      }
      return opened;
    }

    // Each edit changes the file's size as well as its time, so a filesystem with coarse timestamps
    // still tells one save from the next.
    it(
      "reports what differs from HEAD at once, then each later edit, revert and new file",
      async () => {
        fixture = await makeRepo();
        await fixture.write("docs/a.md", "a\n");
        await fixture.write("docs/b.md", "b\n");
        fixture.commit("base");
        await fixture.write("docs/a.md", "a, edited before the poll started\n");

        const batches: string[][] = [];
        const poll = pollWorkTree(
          await repository(),
          fixture.repo,
          (paths) => {
            batches.push(paths);
          },
          20,
        );
        const nextBatch = async (count: number) => {
          expect(await until(() => batches.length >= count)).toBe(true);
          return batches[count - 1];
        };
        const reportedAfter = (count: number) => batches.slice(count).flat();
        // Whether a look after the save reports it. How many looks do is not pinned: a save landing
        // while a look is under way - between git's `status` and the stat of what it listed, or
        // between the truncate and the write of `writeFile` - is reported by that look and again by
        // the next, which costs the corpus one comparison and loses nothing. On a loaded machine,
        // with looks 20 ms apart, that happened often enough to fail a test counting batches.
        const reportsSave = async (relPath: string, text: string) => {
          const before = batches.length;
          await fixture.write(relPath, text);
          return until(() => reportedAfter(before).includes(relPath));
        };
        try {
          // The watch it stands in for may have missed edits before it stopped, so the first look
          // reports every path that differs from HEAD.
          expect(await nextBatch(1)).toEqual(["docs/a.md"]);

          // Already listed as modified: only its time and size tell this save apart.
          expect(await reportsSave("docs/a.md", "a, edited again\n")).toBe(
            true,
          );

          // Back to its committed text, it leaves git's list, which is a change all the same.
          expect(await reportsSave("docs/a.md", "a\n")).toBe(true);

          const beforeNew = batches.length;
          expect(await reportsSave("docs/new/c.md", "c\n")).toBe(true);
          // Nothing else: at most the revert once more, from a look it fell into.
          for (const reported of reportedAfter(beforeNew)) {
            expect(["docs/a.md", "docs/new/c.md"]).toContain(reported);
          }

          // Nothing changed: once the last save has settled, more looks report nothing.
          await new Promise((resolve) => setTimeout(resolve, 200));
          const settled = batches.length;
          await new Promise((resolve) => setTimeout(resolve, 200));
          expect(batches).toHaveLength(settled);
        } finally {
          await poll.stop();
        }
      },
      TIMEOUT_MS,
    );

    // The defect as a reader met it: the watch failed at startup, a document was edited afterwards,
    // and the uncommitted comparison kept answering from the review made before the edit.
    it(
      "keeps the uncommitted review current when the work tree cannot be watched",
      async () => {
        fixture = await makeRepo();
        await fixture.write("README.md", "# Fixture\n");
        await fixture.write("docs/guide.md", "# Guide\n\nOld.\n");
        fixture.commit("base");

        const stderr = vi
          .spyOn(process.stderr, "write")
          .mockImplementation(() => true);
        viewer = await startViewer({
          cwd: fixture.repo,
          host: "127.0.0.1",
          port: 0,
          portExplicit: true,
          watch: true,
          gitEnv: fixture.env,
          watchFiles: (_rootDir, handlers) => {
            handlers.onLost(
              Object.assign(
                new Error(
                  "ENOSPC: System limit for number of file watchers reached",
                ),
                { code: "ENOSPC" },
              ),
            );
            return { rescope: () => {}, close: () => {} };
          },
        });
        const port = Number(new URL(viewer.url).port);
        const uncommitted = async () =>
          (
            JSON.parse(
              await getBody(port, "/api/changes?compare=uncommitted"),
            ) as { documents: { path: string; added: number }[] }
          ).documents;

        expect(await uncommitted()).toEqual([]);
        await fixture.write("docs/guide.md", "# Guide\n\nNew.\n\nAnd more.\n");
        expect(
          await until(async () =>
            (await uncommitted()).some(
              (document) => document.path === "docs/guide.md",
            ),
          ),
        ).toBe(true);
        // The corpus itself moved too, not only git's list: the diff is of the text on disk now.
        const [guide] = await uncommitted();
        expect(guide?.added).toBeGreaterThan(0);

        // The terminal says why it asks git, and what the reader can do about it.
        const written = stderr.mock.calls
          .map(([chunk]) => String(chunk))
          .join("");
        expect(written).toContain("asking git for them");
        expect(written).toContain("fs.inotify.max_user_watches");
      },
      TIMEOUT_MS,
    );
  },
);

function getBody(port: number, rawPath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const outgoing = request(
      { host: "127.0.0.1", port, path: rawPath },
      (incoming) => {
        let body = "";
        incoming.setEncoding("utf8");
        incoming.on("data", (chunk: string) => (body += chunk));
        incoming.on("end", () => resolve(body));
      },
    );
    outgoing.on("error", reject);
    outgoing.end();
  });
}
