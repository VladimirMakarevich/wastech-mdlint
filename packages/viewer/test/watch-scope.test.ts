import { writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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
import { Corpus } from "../src/corpus.js";
import { startViewer, type RunningViewer } from "../src/server.js";
import {
  skipsUnder,
  WATCH_EVERYTHING,
  type WatchScope,
  watchRepository,
  type WorkTreeWatch,
} from "../src/watch.js";
import { mayMoveWatchScope, workTreeWatchScope } from "../src/watch-scope.js";

// On Linux a recursive watch costs one inotify watch per folder, and a repository's build output,
// IDE caches and the worktrees an agent checks out inside it can hold several times the folders of
// the rest of the tree: beside an editor spending most of the per-user limit, the viewer's watch
// failed outright. So the watch leaves out the folders no reader of its events can use. These tests
// pin which folders those are, and that the watch follows when one of them stops being one.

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
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return condition();
}

describe("skipsUnder", () => {
  // A skipped folder is left out with everything in it, and only it: a sibling sharing its name as a
  // prefix is not. `node_modules` and `.git` are left out whatever the scope says.
  it.each([
    ["docs", false],
    ["docs/guide.md", false],
    ["tools", false],
    ["tools/cache", true],
    ["tools/cache/a/b", true],
    ["tools/cache.md", false],
    ["build", true],
    ["build/site/report.html", true],
    ["build-notes.md", false],
    ["node_modules", true],
    ["packages/a/node_modules/x", true],
    [".git", true],
  ])("%s → %s", (relPath, expected) => {
    expect(skipsUnder({ skipped: ["build", "tools/cache"] })(relPath)).toBe(
      expected,
    );
  });
});

describe.skipIf(!hasGit)("workTreeWatchScope (requires git on PATH)", () => {
  let fixture: GitFixture | undefined;

  afterEach(async () => {
    if (fixture !== undefined) {
      await rm(fixture.dir, { recursive: true, force: true });
      fixture = undefined;
    }
  });

  async function repository(repo: GitFixture): Promise<GitRepository> {
    const opened = await openGitRepository(repo.repo, { env: repo.env });
    if (!opened.available) {
      throw new Error(opened.message);
    }
    return opened;
  }

  it(
    "leaves out the folders git ignores whole and the corpus never reaches, but the config's",
    async () => {
      fixture = await makeRepo();
      await fixture.write(".gitignore", "build/\ndrafts/\ntmp/\n*.log\n");
      await fixture.write("README.md", "# Fixture\n");
      // Excluded by default, but tracked: git reports an edit there, so it stays watched.
      await fixture.write("vendor/lib.md", "# Lib\n");
      fixture.commit("base");
      // Ignored and excluded by default: left out.
      await fixture.write("build/site/index.html", "built\n");
      await fixture.write("build/assets/app.js", "built\n");
      // Excluded by default and every file in it ignored, but no pattern names the folder: a new
      // file there is one `git status` lists, so it stays watched.
      await fixture.write("out/run.log", "ignored file\n");
      // Ignored, but a corpus that does not respect `.gitignore` reads its Markdown: watched.
      await fixture.write("drafts/idea.md", "# Idea\n");
      // Ignored and excluded by the config, which lives there: watched, so an edit to the config
      // still reloads the corpus.
      await fixture.write(
        "tmp/lint.json",
        JSON.stringify({ exclude: ["tmp/**"] }),
      );
      await fixture.write("tmp/cache/entry", "cached\n");

      const git = await repository(fixture);
      const withConfigThere = await Corpus.load({
        cwd: fixture.repo,
        configPath: path.join(fixture.repo, "tmp", "lint.json"),
      });
      expect(
        await workTreeWatchScope(withConfigThere, git, WATCH_EVERYTHING),
      ).toEqual({ skipped: ["build"] });

      await fixture.write(
        "wastech-mdlint.config.json",
        JSON.stringify({ exclude: ["tmp/**"] }),
      );
      const withConfigAtRoot = await Corpus.load({ cwd: fixture.repo });
      expect(
        await workTreeWatchScope(withConfigAtRoot, git, WATCH_EVERYTHING),
      ).toEqual({ skipped: ["build", "tmp"] });
    },
    TIMEOUT_MS,
  );

  // A clean build deletes its output folder before writing it again. Forgotten while it was gone,
  // the folder would be watched as the build fills it, a watch for every folder the build writes -
  // on a machine short of them, the very failure the scope exists to prevent.
  it(
    "keeps a skipped folder that is gone for as long as git would ignore it",
    async () => {
      fixture = await makeRepo();
      await fixture.write(".gitignore", "build/\n");
      await fixture.write("README.md", "# Fixture\n");
      fixture.commit("base");
      await fixture.write("build/site/index.html", "built\n");
      const git = await repository(fixture);
      const corpus = await Corpus.load({ cwd: fixture.repo });

      const first = await workTreeWatchScope(corpus, git, WATCH_EVERYTHING);
      expect(first).toEqual({ skipped: ["build"] });
      await rm(path.join(fixture.repo, "build"), { recursive: true });
      expect(await workTreeWatchScope(corpus, git, first)).toEqual(first);
      // Gone and no longer ignored: nothing keeps it.
      await fixture.write(".gitignore", "");
      expect(await workTreeWatchScope(corpus, git, first)).toEqual({
        skipped: [],
      });
    },
    TIMEOUT_MS,
  );

  // The config's path is spelled as it was given and git names a folder as it is on disk; where the
  // file system ignores case they can differ, and the folder holding the config must still be kept.
  it(
    "keeps the config's folder whatever the case of the path it was given by",
    async () => {
      const corpus = {
        rootDir: os.tmpdir(),
        membership: () => ({ configPath: "Build/lint.json" }),
        prunesFolder: () => Promise.resolve(true),
      } as unknown as Corpus;
      const git = {
        ignoredDirectories: () => Promise.resolve(["build", "out"]),
        ignoresDirectories: () => Promise.resolve([]),
      } as unknown as GitRepository;
      expect(await workTreeWatchScope(corpus, git, WATCH_EVERYTHING)).toEqual({
        skipped: ["out"],
      });
    },
    TIMEOUT_MS,
  );
});

describe("mayMoveWatchScope", () => {
  let dir: string | undefined;

  afterEach(async () => {
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
      dir = undefined;
    }
  });

  // Working the scope out asks git to walk the work tree, so it is done only after a batch that can
  // move it: never after a plain save, always after a folder or a file that decides what is ignored.
  it("asks for a new scope only after a batch that can move it", async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "mdlint-may-move-"));
    await mkdir(path.join(dir, "docs", "new"), { recursive: true });
    await writeFile(path.join(dir, "docs", "a.md"), "a\n");
    await writeFile(path.join(dir, ".gitignore"), "build/\n");
    await writeFile(path.join(dir, "lint.json"), "{}\n");
    const corpus = {
      rootDir: dir,
      membership: () => ({ configPath: "lint.json" }),
    } as unknown as Corpus;

    expect(await mayMoveWatchScope(corpus, ["docs/a.md"])).toBe(false);
    expect(await mayMoveWatchScope(corpus, ["docs/new"])).toBe(true);
    expect(await mayMoveWatchScope(corpus, ["docs/gone"])).toBe(true);
    expect(await mayMoveWatchScope(corpus, [".gitignore"])).toBe(true);
    expect(await mayMoveWatchScope(corpus, ["lint.json"])).toBe(true);
    expect(await mayMoveWatchScope(corpus, ["docs/a.md", "docs/new"])).toBe(
      true,
    );
  });
});

describe("watchRepository", () => {
  let dir: string | undefined;

  afterEach(async () => {
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
      dir = undefined;
    }
  });

  // The server narrows or widens the watch as folders change; a change in a folder the new scope
  // watches must be reported, and one the old scope left out must not have been.
  it(
    "reports nothing from a skipped folder, and its changes once rescoped",
    async () => {
      dir = await mkdtemp(path.join(os.tmpdir(), "mdlint-rescope-"));
      await mkdir(path.join(dir, "out"));
      await mkdir(path.join(dir, "docs"));
      const batches: string[][] = [];
      const lost: Error[] = [];
      const reported = () => batches.flat();
      const watching = watchRepository(
        dir,
        {
          onChange: (paths) => {
            batches.push(paths);
          },
          onLost: (error) => {
            lost.push(error);
          },
        },
        { skipped: ["out"] },
        20,
      );
      // A watch reports nothing until it runs, and nothing says when that is. On macOS a recursive
      // watch is an FSEvents stream that libuv creates on a thread of its own after `fs.watch` has
      // returned, and the stream reports only what happens after it exists: a file written in
      // between is never reported, however long the test then waits. Each new watch a rescope
      // starts has the same gap. So a write the test must see is repeated until it is seen.
      const writeUntilReported = (relPath: string) => {
        let revision = 0;
        return until(async () => {
          revision += 1;
          await writeFile(
            path.join(dir!, ...relPath.split("/")),
            `revision ${String(revision)}\n`,
          );
          return reported().includes(relPath);
        });
      };
      try {
        // Only a watch known to run can show that the skipped folder is left out: a write made
        // before it started would go unreported whatever the scope said.
        expect(await writeUntilReported("docs/a.md")).toBe(true);
        await writeFile(path.join(dir, "out", "report.html"), "first\n");
        // Events arrive in the order the files were written, so once a save made after the skipped
        // folder's is reported, a report of that folder would have arrived first.
        await writeFile(path.join(dir, "docs", "b.md"), "b\n");
        expect(await until(() => reported().includes("docs/b.md"))).toBe(true);
        expect(
          reported().filter((relPath) => relPath.startsWith("out")),
        ).toEqual([]);

        watching.rescope({ skipped: [] });
        expect(await writeUntilReported("out/report.html")).toBe(true);
        expect(lost).toEqual([]);
      } finally {
        watching.close();
      }
    },
    TIMEOUT_MS,
  );
});

describe.skipIf(!hasGit)(
  "the viewer's watch scope (requires git on PATH)",
  () => {
    let fixture: GitFixture;
    let viewer: RunningViewer | undefined;

    afterEach(async () => {
      await viewer?.close();
      viewer = undefined;
      await rm(fixture.dir, { recursive: true, force: true });
      vi.restoreAllMocks();
    });

    async function start(watchFiles?: typeof watchRepository): Promise<number> {
      viewer = await startViewer({
        cwd: fixture.repo,
        host: "127.0.0.1",
        port: 0,
        portExplicit: true,
        watch: true,
        gitEnv: fixture.env,
        ...(watchFiles === undefined ? {} : { watchFiles }),
      });
      return Number(new URL(viewer.url).port);
    }

    // Markdown outside the corpus, which `build` is by default, as the uncommitted review lists it.
    async function outsideCorpus(port: number): Promise<string[]> {
      return (
        JSON.parse(await getBody(port, "/api/changes?compare=uncommitted")) as {
          outsideCorpus: { path: string }[];
        }
      ).outsideCorpus.map((change) => change.path);
    }

    // A file saved into a folder while the watch still left it out, just before the watch reached
    // it, is reported by no event: the old watch skipped it, and the new one starts after it is
    // there. Only reading the folder again when the watch widens finds it. The save is made from
    // inside the rescope, so it lands in that window every time.
    it(
      "reads what was saved into a folder while the watch was being widened to it",
      async () => {
        fixture = await makeRepo();
        await fixture.write(".gitignore", "drafts/\n");
        await fixture.write(
          "wastech-mdlint.config.json",
          JSON.stringify({ respectGitignore: true }),
        );
        await fixture.write("README.md", "# Fixture\n");
        fixture.commit("base");
        await fixture.write("drafts/old.md", "# Old\n");

        const scopes: WatchScope[] = [];
        const port = await start((rootDir, handlers, scope, debounceMs) => {
          const watching = watchRepository(
            rootDir,
            handlers,
            scope,
            debounceMs,
          );
          return {
            rescope: (next) => {
              scopes.push(next);
              writeFileSync(
                path.join(fixture.repo, "drafts", "new.md"),
                "# New\n",
              );
              watching.rescope(next);
            },
            close: () => {
              watching.close();
            },
          };
        });
        const status = async (relPath: string) =>
          (await getResponse(port, `/doc/${relPath}`)).status;
        expect(await status("drafts/old.md")).toBe(404);

        await fixture.write(".gitignore", "");
        expect(await until(() => scopes.length > 0)).toBe(true);
        expect(scopes[0]).toEqual({ skipped: [] });
        expect(
          await until(async () => (await status("drafts/new.md")) === 200),
        ).toBe(true);
      },
      TIMEOUT_MS,
    );

    // Git's index and `.git/info/exclude` decide which folders git ignores whole, and neither is in
    // the work tree, so the work-tree watch reports neither. A folder that a `git add -f` gives a
    // tracked file, or one a line deleted from `info/exclude` stops ignoring, must be watched from
    // then on, and what it holds read: until then the review, kept until something reports a change,
    // goes on without it.
    it(
      "watches a skipped folder again once git's index tracks a file in it",
      async () => {
        fixture = await makeRepo();
        await fixture.write(".gitignore", "build/\n");
        await fixture.write("README.md", "# Fixture\n");
        fixture.commit("base");
        await fixture.write("build/notes.md", "# Notes\n");

        const port = await start();
        expect(await outsideCorpus(port)).toEqual([]);
        fixture.git("add", "-f", "build/notes.md");
        expect(
          await until(async () =>
            (await outsideCorpus(port)).includes("build/notes.md"),
          ),
        ).toBe(true);
      },
      TIMEOUT_MS,
    );

    it(
      "watches a skipped folder again once .git/info/exclude stops ignoring it",
      async () => {
        fixture = await makeRepo();
        await fixture.write("README.md", "# Fixture\n");
        fixture.commit("base");
        const exclude = path.join(fixture.repo, ".git", "info", "exclude");
        await writeFile(exclude, "build/\n");
        await fixture.write("build/notes.md", "# Notes\n");

        const port = await start();
        expect(await outsideCorpus(port)).toEqual([]);
        await writeFile(exclude, "");
        expect(
          await until(async () =>
            (await outsideCorpus(port)).includes("build/notes.md"),
          ),
        ).toBe(true);
      },
      TIMEOUT_MS,
    );

    // A watch lost to a burst of new folders - a worktree checked out inside the repository, a
    // first build - would otherwise leave the viewer asking git for the rest of its run, although
    // the folders that cost it the watch are ones it would now leave out.
    it(
      "tries a lost watch again once the folders it would leave out change",
      async () => {
        fixture = await makeRepo();
        await fixture.write(".gitignore", "");
        await fixture.write("README.md", "# Fixture\n");
        fixture.commit("base");
        await fixture.write("build/site/index.html", "built\n");

        const stderr = vi
          .spyOn(process.stderr, "write")
          .mockImplementation(() => true);
        const scopes: WatchScope[] = [];
        await start((_rootDir, handlers, scope) => {
          scopes.push(scope ?? { skipped: [] });
          if (scopes.length === 1) {
            handlers.onLost(
              Object.assign(
                new Error(
                  "ENOSPC: System limit for number of file watchers reached",
                ),
                { code: "ENOSPC" },
              ),
            );
          }
          return { rescope: () => {}, close: () => {} };
        });
        expect(scopes).toEqual([{ skipped: [] }]);

        // Git's poll reports the edit, and with it the folder becomes one the watch leaves out.
        await fixture.write(".gitignore", "build/\n");
        expect(await until(() => scopes.length === 2)).toBe(true);
        expect(scopes[1]).toEqual({ skipped: ["build"] });
        const written = () =>
          stderr.mock.calls.map(([chunk]) => String(chunk)).join("");
        expect(
          await until(() => written().includes("watching for changes again")),
        ).toBe(true);
      },
      TIMEOUT_MS,
    );

    // A recursive watch left open keeps the process alive and holds its inotify watches, so a
    // start that fails once the watch is up - here, at binding a port already taken - must close it.
    it(
      "closes the watch when the viewer cannot start",
      async () => {
        fixture = await makeRepo();
        await fixture.write("README.md", "# Fixture\n");
        fixture.commit("base");
        const taken = await start();

        let closed = 0;
        await expect(
          startViewer({
            cwd: fixture.repo,
            host: "127.0.0.1",
            port: taken,
            portExplicit: true,
            watch: true,
            gitEnv: fixture.env,
            watchFiles: (): WorkTreeWatch => ({
              rescope: () => {},
              close: () => {
                closed += 1;
              },
            }),
          }),
        ).rejects.toThrow();
        expect(closed).toBe(1);
      },
      TIMEOUT_MS,
    );

    // The corpus is loaded and the scope worked out before the watch starts, and a save made in
    // between is reported by no event. The watch starts by reading again what changed meanwhile.
    it(
      "reads again what changed before the watch started",
      async () => {
        fixture = await makeRepo();
        await fixture.write("README.md", "# Fixture\n\nOld text.\n");
        fixture.commit("base");

        const port = await start((): WorkTreeWatch => {
          writeFileSync(
            path.join(fixture.repo, "README.md"),
            "# Fixture\n\nSaved before the watch started.\n",
          );
          return { rescope: () => {}, close: () => {} };
        });
        expect((await getResponse(port, "/doc/README.md")).body).toContain(
          "Saved before the watch started.",
        );
      },
      TIMEOUT_MS,
    );
  },
);

async function getBody(port: number, rawPath: string): Promise<string> {
  return (await getResponse(port, rawPath)).body;
}

function getResponse(
  port: number,
  rawPath: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const outgoing = request(
      { host: "127.0.0.1", port, path: rawPath },
      (incoming) => {
        let body = "";
        incoming.setEncoding("utf8");
        incoming.on("data", (chunk: string) => (body += chunk));
        incoming.on("end", () => {
          resolve({ status: incoming.statusCode ?? 0, body });
        });
      },
    );
    outgoing.on("error", reject);
    outgoing.end();
  });
}
