import { readdir } from "node:fs/promises";
import path from "node:path";

import type { ViewerContext } from "./viewer-context.js";
import {
  skipsUnder,
  WATCH_EVERYTHING,
  type WatchScope,
  type watchRepository,
  type WorkTreeWatch,
} from "./watch.js";
import { mayMoveWatchScope, workTreeWatchScope } from "./watch-scope.js";
import {
  POLL_INTERVAL_MS,
  pollWorkTree,
  type WorkTreePoll,
} from "./work-tree-poll.js";

// Keeping the corpus and the review current as the work tree changes: one watch of the work tree,
// git asked on a timer where the watch cannot hold, and the scope that tells the watch which folders
// to leave out.

/** The work-tree watch as the server runs it. */
export type CorpusWatch = {
  /**
   * Work the watch scope out again, for a change the work-tree watch cannot report: git's index or
   * `.git/info/exclude`, which decide which folders git ignores whole.
   */
  refreshScope(): void;
  stop(): Promise<void>;
};

// How often the scope is worked out again while the watch is lost. A watch lost to a burst of new
// folders - a worktree checked out, a first build - fits again once git is found to ignore them, so
// it is tried again then; one lost with the same scope it would start with is not, as trying would
// only spend the limit again, every other program's share of it included.
const LOST_WATCH_RETRY_MS = 10_000;

/**
 * Watch the work tree under `ctx` and apply what changed. Resolves once the watch has started and
 * what changed while the corpus loaded has been read again.
 *
 * The scope is worked out before the watch starts, not after: a watch started on every folder first
 * would spend the very watches the scope exists to save, and on a machine short of them fail before
 * it could be narrowed.
 */
export async function watchCorpus(
  ctx: ViewerContext,
  watchFiles: typeof watchRepository,
): Promise<CorpusWatch> {
  const scope =
    (await watchScopeNow(ctx, WATCH_EVERYTHING)) ?? WATCH_EVERYTHING;
  const watcher = new CorpusWatcher(ctx, watchFiles, scope);
  watcher.start(scope);
  await watcher.enqueue(() => watcher.catchUp());
  return {
    refreshScope: () => {
      void watcher.enqueue(() => watcher.rescope());
    },
    stop: () => watcher.stop(),
  };
}

// Changes are applied one batch at a time, in order: two overlapping updates could otherwise finish
// out of order and leave the older corpus in place. Git's answers when the watch is lost go through
// the same queue, and so does every new look at the scope, which is worked out again after a batch
// that can move it, when git's index or `info/exclude` moves, and on a timer while the watch is lost;
// the watch is restarted only when the scope changed.
class CorpusWatcher {
  private current: WorkTreeWatch | undefined;
  private poll: WorkTreePoll | undefined;
  private retry: NodeJS.Timeout | undefined;
  private stopped = false;
  // A poll a watch that started again replaced, finishing its last look.
  private pollStopping: Promise<void> = Promise.resolve();
  private updates = Promise.resolve();

  constructor(
    private readonly ctx: ViewerContext,
    private readonly watchFiles: typeof watchRepository,
    // The scope last handed to a watch, whether or not that watch holds.
    private scope: WatchScope,
  ) {}

  enqueue(step: () => Promise<void>): Promise<void> {
    this.updates = this.updates.then(step).catch((error: unknown) => {
      process.stderr.write(
        `wastech-mdlint-viewer: could not apply changes: ${(error as Error).message}\n`,
      );
    });
    return this.updates;
  }

  /** Starts a watch with `next`; false when it could not start. */
  start(next: WatchScope): boolean {
    this.scope = next;
    const attempt: { watch?: WorkTreeWatch; lost: boolean } = { lost: false };
    const watch = this.watchFiles(
      this.ctx.corpus.rootDir,
      {
        onChange: (paths) => {
          void this.apply(paths);
        },
        onLost: (error) => {
          attempt.lost = true;
          // During `watchFiles` the attempt has no watch yet; later, only the live one counts.
          if (attempt.watch === undefined || attempt.watch === this.current) {
            this.lose(error);
          }
        },
      },
      next,
    );
    attempt.watch = watch;
    if (attempt.lost) {
      return false;
    }
    this.current = watch;
    return true;
  }

  /**
   * What changed while nothing watched - while the corpus loaded and the scope was worked out, or
   * between git's last look and a watch started again - read again: every document, and every path
   * git lists as differing from HEAD. A path that did not change costs one comparison.
   */
  async catchUp(): Promise<void> {
    const paths = new Set(this.ctx.corpus.documents.keys());
    const changed = await this.ctx.git?.workTreeChanges().catch(() => []);
    for (const change of changed ?? []) {
      paths.add(change.path);
      if (change.oldPath !== undefined) {
        paths.add(change.oldPath);
      }
    }
    await applyChanges(this.ctx, [...paths]);
  }

  async rescope(): Promise<void> {
    const next = await watchScopeNow(this.ctx, this.scope);
    if (next === undefined || this.stopped || sameScope(next, this.scope)) {
      return;
    }
    if (this.current === undefined) {
      await this.watchAgain(next);
      return;
    }
    const stillSkipped = skipsUnder(next);
    const widened = this.scope.skipped.filter(
      (folder) => !stillSkipped(folder),
    );
    this.scope = next;
    this.current.rescope(next);
    if (widened.length > 0) {
      void this.apply(await this.reportedOnWidening(widened, stillSkipped));
    }
  }

  /**
   * What a watch reaching `widened` folders reports for them: whatever was written there while it
   * did not reach them is reported by nothing else. Each folder's own path, as any reported path
   * rebuilds the review; and, in a folder the corpus now reaches, every file, as if each had just
   * been saved - the corpus looks into a folder it already holds documents in only for the files
   * reported in it. A folder the corpus still prunes holds nothing it reads.
   */
  private async reportedOnWidening(
    widened: readonly string[],
    stillSkipped: (relPath: string) => boolean,
  ): Promise<string[]> {
    const paths = [...widened];
    for (const folder of widened) {
      if (await this.ctx.corpus.prunesFolder(folder)) {
        continue;
      }
      const entries = await readdir(
        path.join(this.ctx.corpus.rootDir, ...folder.split("/")),
        { recursive: true },
      ).catch(() => []);
      for (const entry of entries) {
        const relPath = `${folder}/${entry.split(path.sep).join("/")}`;
        if (!stillSkipped(relPath)) {
          paths.push(relPath);
        }
      }
    }
    return paths;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.retry);
    this.current?.close();
    this.current = undefined;
    await this.poll?.stop();
    await this.pollStopping;
    await this.updates;
  }

  private apply(paths: readonly string[]): Promise<void> {
    return this.enqueue(async () => {
      await applyChanges(this.ctx, paths);
      if (await mayMoveWatchScope(this.ctx.corpus, paths)) {
        await this.rescope();
      }
    });
  }

  private lose(error: Error): void {
    this.current = undefined;
    this.poll ??= pollInsteadOfWatching(this.ctx, error, (paths) =>
      this.apply(paths),
    );
    if (this.retry === undefined && this.ctx.git !== undefined) {
      this.retry = setInterval(() => {
        void this.enqueue(() => this.rescope());
      }, LOST_WATCH_RETRY_MS);
      this.retry.unref();
    }
  }

  // A lost watch tried again with a scope it was not lost with. Git's poll is stopped only once the
  // watch holds, and what changed since its last look is read again.
  private async watchAgain(next: WatchScope): Promise<void> {
    if (!this.start(next)) {
      return;
    }
    clearInterval(this.retry);
    this.retry = undefined;
    // Not awaited here: this runs in the queue, and a look of the poll's that is under way waits for
    // the queue to apply what it found, so waiting for the look would wait for itself. `stop` awaits
    // it instead.
    this.pollStopping = this.poll?.stop() ?? Promise.resolve();
    this.poll = undefined;
    process.stderr.write(
      "wastech-mdlint-viewer: watching for changes again.\n",
    );
    await this.catchUp();
  }
}

function sameScope(left: WatchScope, right: WatchScope): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

// The folders the watch can leave out now, or `undefined` when git could not say: a scope narrowed
// on a guess could leave a folder git reports unwatched. Outside a git work tree there is no review
// to keep current and no telling what git ignores, so every folder is watched.
async function watchScopeNow(
  ctx: ViewerContext,
  previous: WatchScope,
): Promise<WatchScope | undefined> {
  if (ctx.git === undefined) {
    return WATCH_EVERYTHING;
  }
  try {
    return await workTreeWatchScope(ctx.corpus, ctx.git, previous);
  } catch {
    return undefined;
  }
}

// The watch is gone, and with it every report of an edit: the corpus and the review kept from before
// would stay as they are for as long as the viewer runs, the review saying nothing is uncommitted
// while git lists edits. In a git work tree, git is asked on a timer instead; elsewhere there is
// nothing to ask, and the terminal says so. Either way it says why, since the cause is usually the
// machine's rather than the viewer's.
function pollInsteadOfWatching(
  ctx: ViewerContext,
  error: Error,
  apply: (paths: readonly string[]) => Promise<void>,
): WorkTreePoll | undefined {
  // On Linux every recursive watch spends one inotify watch per folder from a per-user limit that
  // editors and other watchers share; it is the usual reason, and one the user can fix. The watch is
  // tried again only when the folders it would leave out change, not when watches are given back,
  // which nothing reports - so the hint names the restart that the fix needs.
  const hint =
    (error as NodeJS.ErrnoException).code === "ENOSPC"
      ? " The system's limit on file watchers is reached (on Linux, fs.inotify.max_user_watches, shared with editors watching the same files); raise it, or stop another program watching the same files, and restart the viewer to watch again."
      : "";
  const git = ctx.git;
  if (git === undefined) {
    process.stderr.write(
      `wastech-mdlint-viewer: cannot watch for changes (${error.message}); pages will not reload on their own.${hint}\n`,
    );
    return undefined;
  }
  process.stderr.write(
    `wastech-mdlint-viewer: cannot watch for changes (${error.message}); asking git for them every ${String(POLL_INTERVAL_MS / 1000)} s instead, which misses files git ignores.${hint}\n`,
  );
  return pollWorkTree(git, ctx.corpus.rootDir, apply);
}

async function applyChanges(
  ctx: ViewerContext,
  paths: readonly string[],
): Promise<void> {
  const { corpus, changes, events } = ctx;
  const change = await corpus.applyChanges(paths);
  // Every reported path, even one that changed no document: a Markdown file outside the corpus, or a
  // document saved back to its committed text, changes the review all the same.
  changes?.invalidate();
  if (change.structural) {
    ctx.renders.clear();
  }
  for (const changedPath of change.changed) {
    const document = corpus.documents.get(changedPath);
    if (document !== undefined) {
      ctx.renders.forget(document);
    }
  }
  if (change.changed.length === 0 && !change.structural) {
    return;
  }
  // Every open page answers this event - a document page by reloading and waiting for its review,
  // every other page's script by asking for the changes - so the review they will all join is
  // started before they ask, and its context after it.
  if (changes !== undefined && events.size > 0) {
    changes.warm();
  }
  events.broadcast("change", {
    paths: change.changed,
    structural: change.structural,
  });
  ctx.relint();
}
