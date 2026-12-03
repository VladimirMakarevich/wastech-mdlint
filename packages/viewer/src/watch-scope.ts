import { stat } from "node:fs/promises";
import path from "node:path";

import { compareStrings, type GitRepository } from "@wastech-mdlint/core";

import type { Corpus } from "./corpus.js";
import type { WatchScope } from "./watch.js";

// Which folders the work-tree watch can leave out without a page going stale. On Linux every folder
// watched costs one inotify watch from a per-user limit that editors share, and a repository's build
// output, IDE caches and the worktrees an agent checks out inside it can hold several times the
// folders of the rest of the tree - enough, beside an editor, to make the watch fail where the rest
// would fit.
//
// A watcher event has three readers, and a folder is left out only when none of them can use one
// from inside it:
//
// - the corpus, which needs every folder its scope reaches: so core's scope must prune the folder.
//   That also puts every file the viewer serves out of it, so no link resolves differently when a
//   file appears there - the corpus re-reads a page for a linked file only when whether it may be
//   served changes;
// - the review of the branch, which is rebuilt after every event because `git status` may list
//   anything git does not ignore: so git must ignore the folder whole - a pattern names it, and it
//   holds no tracked file;
// - the reload a config edit starts: so the folder must not hold the config the corpus was loaded
//   from, which `--config` may name anywhere.

/**
 * The scope the work tree under `corpus` can be watched with. `previous` is the scope the watch runs
 * with now: a folder it skips that is gone stays skipped for as long as git would ignore it, so the
 * build that deleted its output folder does not cost a watch for every folder it writes back. Throws
 * when git cannot be asked; the caller keeps watching as it did.
 */
export async function workTreeWatchScope(
  corpus: Corpus,
  git: GitRepository,
  previous: WatchScope,
): Promise<WatchScope> {
  const gone: string[] = [];
  for (const folder of previous.skipped) {
    if (!(await exists(corpus.rootDir, folder))) {
      gone.push(folder);
    }
  }
  const candidates = [
    ...new Set([
      ...(await git.ignoredDirectories()),
      ...(await git.ignoresDirectories(gone)),
    ]),
  ].sort(compareStrings);

  const { configPath } = corpus.membership();
  const skipped = new Set<string>();
  // Sorted, so a folder comes before every folder inside it, and one inside a folder already left out
  // costs no question: it goes with that one.
  for (const folder of candidates) {
    if (
      !within(folder, skipped) &&
      !(configPath !== undefined && holds(folder, configPath)) &&
      (await corpus.prunesFolder(folder))
    ) {
      skipped.add(folder);
    }
  }
  return { skipped: [...skipped].sort(compareStrings) };
}

/**
 * Whether a batch of changed paths can move the scope, which is worked out again only then: asking
 * git after every save would hold up the next one for a walk of the work tree. The scope rests on
 * which folders exist, what the `.gitignore` files say, and the config; a folder appearing or
 * disappearing is reported as its own path, and a path no longer there may have been a folder.
 * What lives outside the work tree - git's index, `.git/info/exclude` - is followed by the watcher
 * on git's directory instead.
 */
export async function mayMoveWatchScope(
  corpus: Corpus,
  paths: readonly string[],
): Promise<boolean> {
  const { configPath } = corpus.membership();
  for (const relPath of paths) {
    if (
      path.posix.basename(relPath) === ".gitignore" ||
      relPath === configPath
    ) {
      return true;
    }
    const stats = await stat(
      path.join(corpus.rootDir, ...relPath.split("/")),
    ).catch(() => undefined);
    if (stats === undefined || stats.isDirectory()) {
      return true;
    }
  }
  return false;
}

// Whether `relPath` lies inside one of `folders`.
function within(relPath: string, folders: ReadonlySet<string>): boolean {
  const segments = relPath.split("/");
  for (let end = 1; end < segments.length; end += 1) {
    if (folders.has(segments.slice(0, end).join("/"))) {
      return true;
    }
  }
  return false;
}

// Whether `relPath` lies inside `folder`, letter case aside. The config's path is spelled as it was
// given, while git names a folder as it is on disk, and on a file system that ignores case the two
// can differ for the same folder; on one that does not, a folder spared for a name differing only in
// case costs nothing but the watches it holds.
function holds(folder: string, relPath: string): boolean {
  return relPath.toLowerCase().startsWith(`${folder.toLowerCase()}/`);
}

async function exists(rootDir: string, relPath: string): Promise<boolean> {
  return stat(path.join(rootDir, ...relPath.split("/"))).then(
    () => true,
    () => false,
  );
}
