import { stat } from "node:fs/promises";
import path from "node:path";

import { compareStrings, type GitRepository } from "@wastech-mdlint/core";

// How the viewer learns of changes when the operating system will not watch the work tree for it -
// on Linux, most often because the per-user inotify limit is spent. Without a watcher nothing would
// report an edit: every page would show the files as they were at startup, and the review of the
// branch, kept until a watcher says otherwise, would keep saying that nothing is uncommitted while
// `git status` lists edits.
//
// So git is asked instead, on a timer: `status` lists every path that differs from `HEAD`, and each
// one is stated, so an edit to a file already listed as modified is seen too. A path whose entry is
// new, gone or different since the last look is reported, exactly as the watcher would report it.
// What git does not list - a file it ignores, or one that matches `HEAD` and stays that way - cannot
// be seen this way; a file reverted to its committed text leaves the list, which is itself reported.

/** How often git is asked: long enough that it costs nothing noticeable, short enough to feel live. */
export const POLL_INTERVAL_MS = 2_000;

export type WorkTreePoll = {
  /** Stops asking, and resolves once a look in progress has finished. */
  stop(): Promise<void>;
};

/**
 * Report changed root-relative POSIX paths to `onChange` by asking git every `intervalMs`, the first
 * time at once. That first look reports every path that differs from `HEAD` now: the watcher it
 * stands in for may have stopped after edits it never delivered, and a path reported for nothing
 * costs only a comparison with the text already loaded.
 *
 * Looks never overlap, and the next starts `intervalMs` after the last finished, so a repository
 * where `status` is slow is asked less often rather than by several processes at once. A look git
 * fails is skipped and the next one tries again.
 */
export function pollWorkTree(
  git: GitRepository,
  rootDir: string,
  onChange: (paths: string[]) => Promise<void> | void,
  intervalMs = POLL_INTERVAL_MS,
): WorkTreePoll {
  let previous = new Map<string, string>();
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;

  const look = async () => {
    const current = await workTreeState(git, rootDir);
    if (stopped) {
      return;
    }
    const changed = [...new Set([...previous.keys(), ...current.keys()])]
      .filter((relPath) => previous.get(relPath) !== current.get(relPath))
      .sort(compareStrings);
    previous = current;
    if (changed.length > 0) {
      await onChange(changed);
    }
  };

  let running: Promise<void> = Promise.resolve();
  const next = () => {
    running = look()
      .catch(() => undefined)
      .then(() => {
        if (!stopped) {
          timer = setTimeout(next, intervalMs);
        }
      });
  };
  next();

  return {
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await running;
    },
  };
}

// Every path `status` lists, the source of a rename included, mapped to what it is now: its status
// and, while it is on disk, its modification time and size - enough to tell one save from the next
// without reading the file.
async function workTreeState(
  git: GitRepository,
  rootDir: string,
): Promise<Map<string, string>> {
  const state = new Map<string, string>();
  for (const change of await git.workTreeChanges()) {
    const onDisk = await stat(path.join(rootDir, ...change.path.split("/")))
      .then((stats) => `${String(stats.mtimeMs)}:${String(stats.size)}`)
      .catch(() => "absent");
    state.set(change.path, `${change.status}:${onDisk}`);
    if (change.oldPath !== undefined) {
      state.set(change.oldPath, "moved");
    }
  }
  return state;
}
