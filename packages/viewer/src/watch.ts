import { realpathSync, watch, type FSWatcher } from "node:fs";
import path from "node:path";

// Which paths reach the corpus. Almost any can change what the viewer shows, and none can be judged
// by its name alone: a config passed with `--config` may be called anything; an image a document
// embeds is no Markdown file; and a folder moved, renamed or deleted arrives as one event for the
// folder, with nothing for the documents inside it. So the corpus decides, against core's scope.
// Only git's own database and installed dependencies are dropped here by name, unseen: neither is
// ever part of a corpus, and both churn by the thousand on an install or a checkout. Any other folder
// is left out only by a `WatchScope`, which judges folders by what they hold rather than by name.
export function isRelevantChange(relPath: string): boolean {
  const segments = relPath.split("/");
  return !segments.includes("node_modules") && !segments.includes(".git");
}

/**
 * Whether a file git changed under its directory can move what a review compares: this work tree's
 * `HEAD` (a commit, a checkout, a reset), a ref (a branch moved, a fetch), or the packed refs a `gc`
 * or a fetch rewrites. Lock files are git's staging copies, renamed over the real file when done, and
 * the rename is what reports the change.
 */
export function isRefChange(relPath: string): boolean {
  if (relPath.endsWith(".lock")) {
    return false;
  }
  return (
    relPath === "HEAD" ||
    relPath === "packed-refs" ||
    relPath === "refs" ||
    relPath.startsWith("refs/")
  );
}

/**
 * Whether a file git changed under its directory can move which folders git ignores whole, which
 * the work-tree watch leaves out: the index, which a `git add -f` of a file inside an ignored folder
 * changes, and `info/exclude`, where tools add ignore patterns of their own. Both live outside the
 * work tree, so the work-tree watch never reports them.
 */
export function isIgnoreInputChange(relPath: string): boolean {
  return relPath === "index" || relPath === "info/exclude";
}

/**
 * Watch where git records what `HEAD` and the branches point at, and call `onMove` once per burst of
 * changes. Apart from the corpus watcher, which never looks inside `.git`: a commit, a `reset --soft`
 * or a fetch moves what a review compares without changing a single file of the work tree, and an
 * open Changes page should show that without waiting for the reader to reload it.
 *
 * `gitDir` holds this work tree's own `HEAD` and index; `commonDir` the refs and `info/exclude` every
 * worktree of the clone shares. They are the same directory in the main work tree. Only the top of
 * each is watched, plus `refs/` recursively and `info/`, so the objects a commit or a fetch writes by
 * the thousand never reach a callback. `onIndexOrExclude` is called once per burst of changes to the
 * index or `info/exclude`.
 *
 * `onLost` is called when one of the watches on `HEAD` and the refs could not start or has ended,
 * after which a move there would go unreported: the review is kept without asking git only while
 * this watch holds. The watch on `info/` reports no loss: without it an edit there waits for the next
 * change the work-tree watch sees, which is all that edit can cost.
 */
export function watchGitRefs(
  dirs: { gitDir: string; commonDir: string },
  handlers: {
    onMove: () => void;
    onLost: () => void;
    onIndexOrExclude?: () => void;
  },
  debounceMs = 150,
): () => void {
  const watchers: FSWatcher[] = [];
  const timers = new Map<() => void, NodeJS.Timeout>();
  const schedule = (callback: () => void) => {
    clearTimeout(timers.get(callback));
    timers.set(callback, setTimeout(callback, debounceMs));
  };
  const onIndexOrExclude = handlers.onIndexOrExclude;
  const report = (relPath: string) => {
    if (isRefChange(relPath)) {
      schedule(handlers.onMove);
    } else if (onIndexOrExclude !== undefined && isIgnoreInputChange(relPath)) {
      schedule(onIndexOrExclude);
    }
  };
  const watchDir = (
    dir: string,
    options: { recursive: boolean },
    toRelPath: (filename: string) => string,
    onLost: () => void,
  ) => {
    try {
      // The native realpath, for the reason `watchRepository` gives: libuv aborts the process when an
      // event's long path does not match a watched 8.3 short name.
      const watched = watch(
        realpathSync.native(dir),
        options,
        (_event, filename) => {
          if (filename !== null) {
            report(toRelPath(filename));
          }
        },
      );
      watched.on("error", () => {
        // A ref folder git removed and recreated (a `pack-refs`) ends its watch. The review is then
        // checked against git on every request again, so a page is at worst stale until the next one.
        watched.close();
        onLost();
      });
      watchers.push(watched);
    } catch {
      // A folder that cannot be watched - gone, or not readable - reports nothing, so the review is
      // checked against git on every request.
      onLost();
    }
  };
  const posix = (filename: string) => filename.split(path.sep).join("/");
  watchDir(dirs.gitDir, { recursive: false }, posix, handlers.onLost);
  if (dirs.commonDir !== dirs.gitDir) {
    watchDir(dirs.commonDir, { recursive: false }, posix, handlers.onLost);
  }
  watchDir(
    path.join(dirs.commonDir, "refs"),
    { recursive: true },
    (filename) => `refs/${posix(filename)}`,
    handlers.onLost,
  );
  if (onIndexOrExclude !== undefined) {
    watchDir(
      path.join(dirs.commonDir, "info"),
      { recursive: false },
      (filename) => `info/${posix(filename)}`,
      () => {},
    );
  }
  return () => {
    for (const timer of timers.values()) {
      clearTimeout(timer);
    }
    for (const watched of watchers) {
      watched.close();
    }
  };
}

/**
 * The folders the work-tree watch leaves out besides `node_modules` and `.git`, as sorted
 * repo-relative POSIX paths: neither they nor anything in them is watched. Data rather than a
 * function, so the server can tell whether a new scope differs from the one the watch runs with, and
 * restart it only then.
 */
export type WatchScope = { skipped: readonly string[] };

/** Every folder but those `isRelevantChange` drops: the scope where nothing more is known. */
export const WATCH_EVERYTHING: WatchScope = { skipped: [] };

/** Whether the watch leaves `relPath` (repo-relative POSIX) out under `scope`. */
export function skipsUnder(scope: WatchScope): (relPath: string) => boolean {
  const skipped = new Set(scope.skipped);
  return (relPath) => {
    if (!isRelevantChange(relPath)) {
      return true;
    }
    if (skipped.size === 0) {
      return false;
    }
    const segments = relPath.split("/");
    for (let end = 1; end <= segments.length; end += 1) {
      if (skipped.has(segments.slice(0, end).join("/"))) {
        return true;
      }
    }
    return false;
  };
}

/**
 * `fs.watch` options with `ignore`, which Node's own typings do not declare yet. A Node too old to
 * know the option skips it without complaint and watches every folder, as before it existed.
 */
type WatchOptionsWithIgnore = {
  recursive: boolean;
  ignore: (filename: string) => boolean;
};

/**
 * The options the work tree is watched with. Exported for tests.
 *
 * `ignore` keeps the watch out of the folders `skips` leaves out. Filtering their events is not
 * enough on Linux, where Node emulates a recursive watch with one inotify watch per folder and the
 * per-user limit is shared with every other program: a repository's `node_modules` alone can hold
 * several times the folders of the rest of the tree, and an editor watching the same checkout may
 * already spend most of the limit. Over it the watch fails with `ENOSPC`, and a viewer that cannot
 * watch is one whose pages go stale. With `ignore`, Node never descends into those folders, so they
 * cost no watch at all. Node asks it of every folder as it descends and of every path an event
 * names, both relative to the watched folder.
 */
export function workTreeWatchOptions(
  skips: (relPath: string) => boolean = skipsUnder(WATCH_EVERYTHING),
): WatchOptionsWithIgnore {
  return {
    recursive: true,
    ignore: (filename) => skips(filename.split(path.sep).join("/")),
  };
}

/** A running watch of the work tree. */
export type WorkTreeWatch = {
  /**
   * Watch with `scope` from now on. The new watch starts before the old one stops, so no change
   * falls between the two, and changes already gathered are still delivered with the next batch.
   */
  rescope(scope: WatchScope): void;
  close(): void;
};

/**
 * Watch the repository and report changed repo-relative POSIX paths in batches.
 *
 * Batched because one save is several events: editors write a temp file and rename it over the
 * original, and some platforms report both a `rename` and a `change`. Reading the file on the first
 * event can catch it half-written, or not there at all for an instant.
 *
 * Node's recursive `fs.watch` is used directly. On Windows and macOS it is one native subscription
 * for the whole tree; on Linux Node emulates it with one inotify watch per directory, which can
 * still exhaust the per-user watch limit on a large repository or beside an editor that spends most
 * of it - the known cost of keeping this dependency-free, and the reason `scope` exists.
 *
 * `onLost` is called, once, when the watch could not start or has stopped, with the reason: from
 * then on nothing reports a change, and the caller decides how the pages stay current without it.
 */
export function watchRepository(
  rootDir: string,
  handlers: {
    onChange: (paths: string[]) => void;
    onLost: (error: Error) => void;
  },
  scope: WatchScope = WATCH_EVERYTHING,
  debounceMs = 120,
): WorkTreeWatch {
  const pending = new Set<string>();
  let timer: NodeJS.Timeout | undefined;
  let current: FSWatcher | undefined;
  let ended = false;
  const lose = (error: Error) => {
    if (ended) {
      return;
    }
    ended = true;
    // Closed, so the folders it still watches give their watches back to the system's limit. A batch
    // already gathered is still delivered: those changes happened.
    current?.close();
    current = undefined;
    handlers.onLost(error);
  };
  const start = (watchedDir: string, next: WatchScope) => {
    const skips = skipsUnder(next);
    try {
      const options: { recursive: boolean } = workTreeWatchOptions(skips);
      const watcher = watch(watchedDir, options, (_event, filename) => {
        // Some platforms omit the name for an event; there is nothing to map it to.
        if (filename === null) {
          return;
        }
        const relPath = filename.split(path.sep).join("/");
        // Checked here as well as by `ignore`: on Windows and macOS the native watch reports the
        // whole tree whatever it is given, and a Node without `ignore` reports it everywhere.
        if (skips(relPath)) {
          return;
        }
        pending.add(relPath);
        clearTimeout(timer);
        timer = setTimeout(() => {
          const batch = [...pending];
          pending.clear();
          handlers.onChange(batch);
        }, debounceMs);
      });
      watcher.on("error", (error) => {
        // A watch already replaced by a rescope reports nothing anyone waits for.
        if (watcher === current) {
          lose(error);
        } else {
          watcher.close();
        }
      });
      const previous = current;
      current = watcher;
      previous?.close();
    } catch (error) {
      // A rescope that cannot start ends the old watch too: keeping the old scope would leave a
      // folder that must now be watched unwatched, with nothing saying so.
      lose(error as Error);
    }
  };

  let watchedDir: string;
  try {
    // The native realpath, because on Windows it also expands 8.3 short names (`C:\Users\VLADIM~1`,
    // which is what `os.tmpdir()` and some shells hand out). libuv compares each event's long path
    // against the watched directory's path as given and aborts the whole process on a mismatch - a
    // C assertion no JavaScript handler can catch.
    watchedDir = realpathSync.native(rootDir);
  } catch (error) {
    lose(error as Error);
    return { rescope: () => {}, close: () => {} };
  }
  start(watchedDir, scope);
  return {
    rescope(next) {
      if (!ended) {
        start(watchedDir, next);
      }
    },
    close() {
      ended = true;
      clearTimeout(timer);
      current?.close();
      current = undefined;
    },
  };
}
