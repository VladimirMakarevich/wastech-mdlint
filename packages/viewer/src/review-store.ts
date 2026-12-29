import { createHash, randomUUID } from "node:crypto";
import {
  link,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  stat,
  unlink,
  utimes,
} from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import {
  compareStrings,
  normalizeText,
  writeFileAtomic,
} from "@wastech-mdlint/core";

// What a reader has reviewed, kept per clone outside the work tree, so it survives restarts, a
// viewer on another port and a switch of branch. A mark is keyed by content, not by commit or time:
// a document stays reviewed while its text is the text that was marked, whatever branch, rebase or
// force-push brought it there, and turns "changed since review" the moment it differs.
//
// On disk, in the clone's own folder of the state directory:
//   review.json        the index: per path, the hashes of the texts reviewed there, newest first,
//                      and per path and section the hashes of the sections' own texts
//   review.lock        present only while a viewer is writing, holding that write's token
//   texts/<hash>.md    each reviewed text, once, for the diff "since my last review"
// The texts are kept because the version a reader reviewed may never have been committed, so git
// cannot give it back. Markdown is small, and a text no mark refers to is dropped on the next write.

/** Where a changed document stands against the reader's marks. Computed on every read, never stored. */
export type ReviewStatus = "unreviewed" | "reviewed" | "changed";

/**
 * The hash a mark is kept under: SHA-256 of the text as core normalizes it for a diff, not git's
 * blob id. Uncommitted text has no blob, and with `core.autocrlf` the blob and the file on disk differ
 * by every line ending although a reader sees the same document.
 */
export function contentHash(text: string): string {
  return createHash("sha256").update(normalizeText(text), "utf8").digest("hex");
}

// A deleted document's text. Its mark says "this deletion was reviewed" about one path only: looked
// up by content like any other, one reviewed deletion would mark every deleted document reviewed.
const EMPTY_HASH = contentHash("");

const HASH = /^[0-9a-f]{64}$/;
const TEXT_FILE = /^([0-9a-f]{64})\.md$/;
// Format 2 added per-section marks. A file of format 1 has none and is read as it is; a viewer that
// knew only format 1 refuses a file of format 2 rather than writing it back without its sections.
const FORMAT = 2;

// How many reviewed versions a path remembers. More than one, so switching back to a branch whose
// text was reviewed before finds it reviewed although another version was reviewed in between; a
// few, so a document reviewed on many branches over months does not keep every text it ever had.
const VERSIONS_PER_PATH = 10;

// A write of one mark holds the lock for milliseconds. One older than this was left by a viewer that
// died while writing, and is taken over rather than blocking every mark until someone deletes it by
// hand. A write that runs longer - marking every document of a large branch writes a text for each,
// which a virus scanner checking every new file can stretch past this - keeps its lock fresh on a
// timer while it works, so even one slow file does not let another viewer take the lock over.
//
// Age alone cannot tell a dead viewer from one that is merely stalled - suspended, its clock stepped
// by a time sync, its folder on a share whose clock differs - so a live write can still lose its lock.
// Each lock therefore holds a token of the write that made it, and a write checks the token is still
// there before it replaces the index and before it removes the lock. Without that check the stalled
// writer would rename an index read before the new holder's, dropping the new holder's mark, and
// then delete the new holder's lock, letting a third viewer in beside it.
const LOCK_STALE_MS = 10_000;
// How often a write touches its lock: well within the time after which it would count as left.
const LOCK_REFRESH_MS = 1_000;
// How long a write keeps its lock fresh at most. A write that has not finished by then is taken to
// be hung - a file on a share that never answers - and its lock is left to turn stale, so the other
// viewers of the clone can mark again; should the write ever resume, it finds its token gone before
// the index and gives up. Marking every document of a branch of thousands takes well under this.
const LOCK_HOLD_MS = 60_000;
const LOCK_RETRY_MS = 25;
const LOCK_WAIT_MS = 3_000;
// How many times a read of the lock is tried before a failure counts: a virus scanner that opens a
// file just written lets go of it within tens of milliseconds.
const LOCK_READ_ATTEMPTS = 20;

/** One section of a document as a page shows it: its key and the hash of its own text. */
export type SectionHash = { key: string; hash: string };

/** Per path, per section key, the hashes of the section texts reviewed there, newest first. */
export type SectionMarks = Map<string, Map<string, string[]>>;

/** The marks as one read of the index found them, with the questions the pages ask of them. */
export class ReviewMarks {
  // Every reviewed text but the empty one, for finding a document reviewed under another path.
  private readonly hashes: ReadonlySet<string>;

  constructor(
    // Keyed by path from the work tree's top level, as the index stores them.
    readonly documents: ReadonlyMap<string, readonly string[]>,
    readonly sections: SectionMarks,
    private readonly keyOf: (relPath: string) => string,
  ) {
    this.hashes = new Set(
      [...documents.values()].flat().filter((hash) => hash !== EMPTY_HASH),
    );
  }

  /**
   * Where one section stands: reviewed while its own text is a text reviewed under its key, whatever
   * happened to the rest of the document since; changed since review when its key has marks for
   * other texts. A renamed heading has a new key, and starts unreviewed.
   */
  sectionStatus(entry: {
    path: string;
    oldPath?: string;
    key: string;
    hash: string;
  }): ReviewStatus {
    const marked = [entry.path, entry.oldPath]
      .filter((relPath): relPath is string => relPath !== undefined)
      .flatMap(
        (relPath) =>
          this.sections.get(this.keyOf(relPath))?.get(entry.key) ?? [],
      );
    if (marked.includes(entry.hash)) {
      return "reviewed";
    }
    return marked.length > 0 ? "changed" : "unreviewed";
  }

  /**
   * Where a document stands. Reviewed when its text was marked under its path, under the path a
   * rename took it from, or under any path at all - so a document moved without an edit, or found
   * on another branch under another name, is not reviewed twice. Changed since review when its path
   * (or the path it was renamed from) has marks for other texts; `since` is the newest of them, the
   * version to compare with.
   */
  status(entry: {
    path: string;
    oldPath?: string;
    hash: string;
    // The document's sections as it is now: when every one is reviewed, so is the document, though
    // it was never marked as a whole in this version.
    sections?: readonly SectionHash[];
  }): {
    status: ReviewStatus;
    since?: string;
  } {
    const own = this.documents.get(this.keyOf(entry.path)) ?? [];
    const old =
      entry.oldPath === undefined
        ? []
        : (this.documents.get(this.keyOf(entry.oldPath)) ?? []);
    const sections = entry.sections ?? [];
    const sectionStatuses = sections.map((section) =>
      this.sectionStatus({
        path: entry.path,
        ...(entry.oldPath === undefined ? {} : { oldPath: entry.oldPath }),
        ...section,
      }),
    );
    if (
      own.includes(entry.hash) ||
      old.includes(entry.hash) ||
      (entry.hash !== EMPTY_HASH && this.hashes.has(entry.hash)) ||
      (sections.length > 0 &&
        sectionStatuses.every((status) => status === "reviewed"))
    ) {
      return { status: "reviewed" };
    }
    const since = own[0] ?? old[0];
    if (since !== undefined) {
      return { status: "changed", since };
    }
    // Sections reviewed one at a time, the document never as a whole: started, not finished.
    return sectionStatuses.some((status) => status !== "unreviewed")
      ? { status: "changed" }
      : { status: "unreviewed" };
  }
}

/** A change to the marks, in the host root's paths; the store restates them from the top level. */
// Marking a document marks its sections as they are too, so a later edit to one section leaves the
// others reviewed; unmarking it takes back the marks of its sections as they are.
export type MarkChange =
  | {
      kind: "mark";
      path: string;
      hash: string;
      text: string;
      sections?: readonly SectionHash[];
    }
  | {
      kind: "unmark";
      path: string;
      oldPath?: string;
      hash: string;
      sections?: readonly SectionHash[];
    }
  | {
      kind: "section";
      path: string;
      oldPath?: string;
      key: string;
      hash: string;
      reviewed: boolean;
    }
  | {
      kind: "reset";
      documents: readonly { path: string; oldPath?: string; hash: string }[];
    }
  // Every document a page listed, marked as one mark would mark each - but a document its own marks
  // already count as reviewed as it is stays exactly as it was: the reader reviewed it, and marking
  // it again would only reorder the versions its path remembers. `oldPath` is read only to tell
  // that; a mark is always recorded under the path the document has now.
  | {
      kind: "mark-all";
      documents: readonly {
        path: string;
        oldPath?: string;
        hash: string;
        text: string;
        sections?: readonly SectionHash[];
      }[];
    };

/** A reviewed text a change needs kept, for the diff "since my last review". */
type ReviewedText = { hash: string; text: string };

export type StoreRead =
  | { ok: true; marks: ReviewMarks }
  | { ok: false; message: string };

export type WriteOutcome =
  | { ok: true; marks: ReviewMarks }
  | { ok: false; status: "failed" | "busy" | "refused"; message: string };

export type ReviewStoreOptions = {
  // The state directory: the platform's default or `--state-dir`.
  stateDir: string;
  // The realpath of the clone's common git directory, shared by all its worktrees.
  commonDir: string;
  // A host-root path restated from the work tree's top level.
  keyOf: (relPath: string) => string;
  // How long a write waits for another viewer's; shortened by a test of a lock that is never let go.
  lockWaitMs?: number;
};

export class ReviewStore {
  /** The clone's own folder. Absolute, so it is never shown on a page or in a payload. */
  readonly directory: string;
  private readonly indexPath: string;
  private readonly lockPath: string;
  private readonly textsDir: string;
  private readonly commonDir: string;
  private readonly keyOf: (relPath: string) => string;
  private readonly lockWaitMs: number;
  // Writes from this process run one at a time, so they never wait on each other's lock.
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: ReviewStoreOptions) {
    this.commonDir = options.commonDir;
    this.keyOf = options.keyOf;
    this.lockWaitMs = options.lockWaitMs ?? LOCK_WAIT_MS;
    this.directory = path.join(
      options.stateDir,
      cloneFolder(options.commonDir),
    );
    this.indexPath = path.join(this.directory, "review.json");
    this.lockPath = path.join(this.directory, "review.lock");
    this.textsDir = path.join(this.directory, "texts");
  }

  /**
   * The marks as they are now. Creates nothing: a clone never marked, or a state directory that does
   * not exist, simply has no marks. Read without the lock, since every write replaces the index in
   * one rename and a reader sees either the old version or the new one, whole.
   */
  async read(): Promise<StoreRead> {
    const index = await this.readIndex();
    return index.ok
      ? {
          ok: true,
          marks: new ReviewMarks(index.documents, index.sections, this.keyOf),
        }
      : index;
  }

  /** The text a mark was made on, or `undefined` when it is no longer kept. */
  async snapshot(hash: string): Promise<string | undefined> {
    if (!HASH.test(hash)) {
      return undefined;
    }
    return readFile(path.join(this.textsDir, `${hash}.md`), "utf8").catch(
      () => undefined,
    );
  }

  /**
   * Apply a change and answer the marks it left.
   *
   * Under the lock every viewer of the clone takes, the index is read again, so two viewers merge
   * their marks rather than the later write dropping the other's: marks for different documents
   * both stay, and for the same document the later one wins, both being the same reader's. A text
   * goes in before the index that refers to it, so a failure in between leaves an unreferenced text
   * at worst, which is removed again. The index is replaced in one rename: a failed write leaves the
   * previous marks whole, and is reported rather than shown as done.
   */
  update(change: MarkChange): Promise<WriteOutcome> {
    const run = this.queue.then(() => this.locked(change));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async locked(change: MarkChange): Promise<WriteOutcome> {
    try {
      // Owner-only on POSIX: the folder holds copies of the repository's documents, and a home
      // directory that others can list would otherwise let them read these too.
      await mkdir(this.textsDir, { recursive: true, mode: 0o700 });
    } catch (error) {
      return failed(error);
    }
    const token = await this.acquire();
    if (typeof token !== "string") {
      return token;
    }
    // On a timer rather than between steps, so a single slow file - the index, or one text a virus
    // scanner holds - is covered too. `unref`, so the timer alone never keeps the process running.
    // Touches run one after another, and the last is awaited before the lock is let go, so none
    // lands on a lock another viewer made after this one was removed.
    const acquired = Date.now();
    let touching = Promise.resolve();
    const heartbeat = setInterval(() => {
      if (Date.now() - acquired > LOCK_HOLD_MS) {
        clearInterval(heartbeat);
        return;
      }
      touching = touching.then(() => this.touch(token));
    }, LOCK_REFRESH_MS);
    heartbeat.unref();
    try {
      return await this.write(change, token);
    } finally {
      clearInterval(heartbeat);
      await touching;
      await this.release(token);
    }
  }

  // The write itself, under the lock `token` names. Each step that touches what another viewer may
  // rely on - replacing the index, taking texts back, dropping the unreferenced ones - first checks
  // that the lock is still this write's.
  private async write(
    change: MarkChange,
    token: string,
  ): Promise<WriteOutcome> {
    const index = await this.readIndex();
    if (!index.ok) {
      return { ok: false, status: "refused", message: index.message };
    }
    const documents = new Map(
      [...index.documents].map(([key, hashes]) => [key, [...hashes]]),
    );
    const sections: SectionMarks = new Map(
      [...index.sections].map(([key, marks]) => [
        key,
        new Map([...marks].map(([section, hashes]) => [section, [...hashes]])),
      ]),
    );
    const texts = applyChange({ documents, sections }, change, this.keyOf);

    // Every text this change created is taken back if any later write fails - another text or the
    // index - so a failed mark of many documents leaves the folder as it found it, not with the
    // texts of the documents written before the one that failed. Only while the lock is provably
    // still this write's: a viewer that took it over may have found one of these texts on disk,
    // skipped writing it, and be about to write an index that refers to it. A text left behind that
    // no mark refers to is dropped by the next write.
    const created: string[] = [];
    const removeCreated = async () => {
      if ((await this.lockState(token, LOCK_READ_ATTEMPTS)).state === "mine") {
        await Promise.all(
          created.map((target) => unlink(target).catch(() => undefined)),
        );
      }
    };
    // One after another, so two listed documents with the same text find it already written
    // rather than both writing it.
    for (const { hash, text } of texts) {
      const target = path.join(this.textsDir, `${hash}.md`);
      const exists = await stat(target).then(
        () => true,
        () => false,
      );
      if (exists) {
        continue;
      }
      try {
        await writeFileAtomic(target, normalizeText(text));
      } catch (error) {
        await removeCreated();
        return failed(error);
      }
      created.push(target);
    }
    // A viewer that took the lock over has read the index too, perhaps after writing its own marks
    // into it, and renaming the index this write merged into over it would drop them. So the lock
    // is checked once the index's temporary file is written - the slow part - right before the
    // rename, and this write gives up when it is no longer its own, asking its reader to try again.
    // Only the rename itself is left between that answer and the commit; closing even that would
    // take a lock the operating system enforces. A lock that cannot be read at all proves nothing
    // either way, and is reported as the failure it is rather than as another viewer's write.
    // Typed by assertion rather than annotation: set inside `commitIf`, it must not be narrowed to
    // the value it starts with.
    let lock = { state: "mine" } as LockState;
    try {
      const committed = await writeFileAtomic(
        this.indexPath,
        serializeIndex(this.commonDir, documents, sections),
        {
          commitIf: async () => {
            lock = await this.lockState(token, LOCK_READ_ATTEMPTS);
            return lock.state === "mine";
          },
        },
      );
      if (!committed) {
        return lock.state === "unknown"
          ? failed(lock.error)
          : {
              ok: false,
              status: "busy",
              message:
                "Another viewer of this repository took over saving review marks while this one was saving, so nothing was changed. Try again in a moment.",
            };
      }
    } catch (error) {
      await removeCreated();
      return failed(error);
    }
    await this.dropUnreferencedTexts(documents, token);
    return {
      ok: true,
      marks: new ReviewMarks(documents, sections, this.keyOf),
    };
  }

  // Keeps this write's lock from counting as left. A lock that cannot be touched is still held; at
  // worst it ages as it did before. One another viewer took over is left alone: that viewer keeps it
  // fresh itself, and touching it would make a lock left by a viewer that then died look alive. A
  // lock that cannot be read this once is not touched either; the next tick asks again.
  private async touch(token: string): Promise<void> {
    if ((await this.lockState(token)).state === "mine") {
      const now = new Date();
      await utimes(this.lockPath, now, now).catch(() => undefined);
    }
  }

  // Removes the lock unless it is provably another viewer's. One that holds another write's token
  // was made by a viewer that took this one's over, and removing it would let a third viewer in
  // beside that one. One that cannot be read even after retrying is removed: left in place, if it is
  // this write's, it blocks every mark of every viewer of the clone until it turns stale, while
  // removing another viewer's costs that viewer only a write it gives up when it finds its own
  // token gone before the index - never a mark.
  private async release(token: string): Promise<void> {
    if ((await this.lockState(token, LOCK_READ_ATTEMPTS)).state !== "other") {
      await unlink(this.lockPath).catch(() => undefined);
    }
  }

  // Whether the lock is still the one this write made: "mine"; "other" when it is gone or holds
  // another write's token; "unknown" when it could not be read. Read back rather than remembered,
  // since another viewer may have removed it as stale and made its own in its place. A read can
  // fail for a moment without saying anything about the lock - Windows refuses to open a file a
  // virus scanner is checking, any system runs out of file handles under load - so it is tried
  // `attempts` times before the answer is "unknown".
  private async lockState(token: string, attempts = 1): Promise<LockState> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        const held = await readFile(this.lockPath, "utf8");
        return { state: held === lockText(token) ? "mine" : "other" };
      } catch (error) {
        if (errnoCode(error) === "ENOENT") {
          return { state: "other" };
        }
        if (attempt >= attempts) {
          return { state: "unknown", error };
        }
        await delay(LOCK_RETRY_MS);
      }
    }
  }

  /**
   * Take the clone's lock and answer the token written into it, or say why not. Creating the file
   * exclusively is atomic on every local filesystem the viewer runs on, so of two viewers only one
   * gets it.
   */
  private async acquire(): Promise<string | WriteOutcome> {
    const deadline = Date.now() + this.lockWaitMs;
    for (;;) {
      let handle: Awaited<ReturnType<typeof open>> | undefined;
      try {
        handle = await open(this.lockPath, "wx", 0o600);
      } catch (error) {
        if (!(await this.lockHeld(error))) {
          return failed(error);
        }
      }
      if (handle !== undefined) {
        // A lock whose token could not be written could never be shown to be this write's, so it
        // would be neither refreshed nor removed: it is given straight back instead.
        const token = randomUUID();
        try {
          await handle.writeFile(lockText(token));
        } catch (error) {
          await handle.close().catch(() => undefined);
          await unlink(this.lockPath).catch(() => undefined);
          return failed(error);
        }
        await handle.close().catch(() => undefined);
        return token;
      }
      // A stale lock that could not be taken over - another viewer got to it first, or it cannot be
      // moved - is waited on like a live one, so a lock this viewer can never remove ends in "busy"
      // at the deadline rather than in a loop that never yields.
      if (await this.takeOverStale()) {
        continue;
      }
      if (Date.now() >= deadline) {
        return {
          ok: false,
          status: "busy",
          message:
            "Another viewer of this repository is saving review marks. Try again in a moment.",
        };
      }
      await delay(LOCK_RETRY_MS);
    }
  }

  // Removes the lock when it is stale, and only the stale one; answers whether it did. Two viewers
  // can find the same stale lock at once, and if each removed whatever lock was at the path, the
  // slower would remove the lock the faster had just made in its place. Renaming the lock aside
  // first takes exactly one file, the one at the path at that instant, so it is judged after it is
  // taken: still stale, it is deleted; fresh - another viewer's, made since - it is put back with a
  // link, which fails rather than replace a lock made in the meantime. Should it fail, the viewer
  // whose lock it was finds its token gone before it writes the index, and gives up.
  private async takeOverStale(): Promise<boolean> {
    const age = await stat(this.lockPath).then(
      (stats) => Date.now() - stats.mtimeMs,
      () => 0,
    );
    if (age <= LOCK_STALE_MS) {
      return false;
    }
    const aside = `${this.lockPath}.${randomUUID()}.stale`;
    try {
      await rename(this.lockPath, aside);
    } catch {
      // Gone already, or held open the way Windows holds a file a virus scanner is reading.
      return false;
    }
    const movedAge = await stat(aside).then(
      (stats) => Date.now() - stats.mtimeMs,
      () => Infinity,
    );
    if (movedAge <= LOCK_STALE_MS) {
      await link(aside, this.lockPath).catch(() => undefined);
    }
    await unlink(aside).catch(() => undefined);
    return movedAge > LOCK_STALE_MS;
  }

  // Whether creating the lock failed because another viewer holds it, rather than because the folder
  // cannot be written. Windows refuses to create a file that is still being deleted with an access
  // error rather than "exists", so an access error counts as held while the lock is still there.
  private async lockHeld(error: unknown): Promise<boolean> {
    const code = errnoCode(error);
    if (code === "EEXIST") {
      return true;
    }
    if (code !== "EPERM" && code !== "EACCES") {
      return false;
    }
    return stat(this.lockPath).then(
      () => true,
      (statError: unknown) => {
        const statCode = errnoCode(statError);
        return statCode === "EPERM" || statCode === "EACCES";
      },
    );
  }

  private async readIndex(): Promise<ParsedIndex> {
    let text: string;
    try {
      text = await readFile(this.indexPath, "utf8");
    } catch (error) {
      const code = errnoCode(error);
      // Nothing stored yet - or a state directory that is not a directory, where nothing can be.
      if (code === "ENOENT" || code === "ENOTDIR") {
        return { ok: true, documents: new Map(), sections: new Map() };
      }
      return {
        ok: false,
        message: `The review marks could not be read (${code ?? "read error"}).`,
      };
    }
    return parseIndex(text);
  }

  // The folder is listed first and the lock checked after, right before anything is removed: a
  // text a viewer that took the lock over writes for its own index is either written after the
  // listing, so not in it, or written after the takeover, which the check then sees. Unless the lock
  // is provably still this write's, nothing is dropped; a later write drops what is left.
  private async dropUnreferencedTexts(
    documents: ReadonlyMap<string, readonly string[]>,
    token: string,
  ): Promise<void> {
    const referenced = new Set([...documents.values()].flat());
    const names = await readdir(this.textsDir).catch(() => [] as string[]);
    const unreferenced = names.filter((name) => {
      const hash = TEXT_FILE.exec(name)?.[1];
      return hash !== undefined && !referenced.has(hash);
    });
    if (
      unreferenced.length === 0 ||
      (await this.lockState(token, LOCK_READ_ATTEMPTS)).state !== "mine"
    ) {
      return;
    }
    await Promise.all(
      unreferenced.map((name) =>
        unlink(path.join(this.textsDir, name)).catch(() => undefined),
      ),
    );
  }
}

/**
 * The clone's folder name: a hash of its common git directory, so every worktree of one clone shares
 * it and a fresh clone starts empty, after the clone's own folder name, so a person looking at the
 * state directory can tell which folder to delete. Only characters every filesystem accepts.
 */
export function cloneFolder(commonDir: string): string {
  const digest = createHash("sha256")
    .update(commonDir, "utf8")
    .digest("hex")
    .slice(0, 16);
  // `.git` inside a work tree: the work tree's folder names the clone. A bare clone's own folder
  // (`name.git`) names it.
  const base = path.basename(commonDir);
  const name =
    base.toLowerCase() === ".git"
      ? path.basename(path.dirname(commonDir))
      : base.replace(/\.git$/i, "");
  const label = name
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 40);
  return `${label === "" ? "repository" : label}-${digest}`;
}

type MarkState = { documents: Map<string, string[]>; sections: SectionMarks };

// Applies a change to the marks read from the index, and answers the reviewed texts it recorded,
// which must be kept before the index that refers to them is written.
function applyChange(
  state: MarkState,
  change: MarkChange,
  keyOf: (relPath: string) => string,
): ReviewedText[] {
  const editor = new MarkEditor(state, keyOf);
  let texts: ReviewedText[] = [];
  switch (change.kind) {
    case "mark":
      editor.mark(change);
      texts = [change];
      break;
    case "unmark":
      editor.unmark(change);
      break;
    case "section":
      editor.section(change);
      break;
    case "reset":
      editor.reset(change);
      break;
    case "mark-all":
      texts = editor.markAll(change);
      break;
  }
  dropEmpty(state);
  return texts;
}

// The edits one change makes to the marks read from the index, before they are written back.
class MarkEditor {
  constructor(
    private readonly state: MarkState,
    private readonly keyOf: (relPath: string) => string,
  ) {}

  mark(change: Extract<MarkChange, { kind: "mark" }>): void {
    const { documents } = this.state;
    const key = this.keyOf(change.path);
    const hashes = documents.get(key) ?? [];
    documents.set(
      key,
      [change.hash, ...hashes.filter((hash) => hash !== change.hash)].slice(
        0,
        VERSIONS_PER_PATH,
      ),
    );
    for (const section of change.sections ?? []) {
      this.markSection(key, section);
    }
  }

  // A document is left as it is only when its own marks already say it is reviewed: its text under
  // its path or the path it was renamed from, or every one of its sections. One reviewed only
  // because another path holds the same text is marked under its own path too - that other path
  // keeps a few versions only, and once newer ones push this text out the document would turn
  // unreviewed again without the reader touching it. Judged on the marks as they were before this
  // change, all documents first, so one listed document just marked never decides for another.
  markAll(change: Extract<MarkChange, { kind: "mark-all" }>): ReviewedText[] {
    const before = new ReviewMarks(
      this.state.documents,
      this.state.sections,
      this.keyOf,
    );
    const left = change.documents.filter((entry) => {
      const own = this.keysOf(entry).flatMap(
        (key) => this.state.documents.get(key) ?? [],
      );
      const sections = entry.sections ?? [];
      const bySections =
        sections.length > 0 &&
        sections.every(
          (section) =>
            before.sectionStatus({
              path: entry.path,
              ...(entry.oldPath === undefined
                ? {}
                : { oldPath: entry.oldPath }),
              ...section,
            }) === "reviewed",
        );
      return !own.includes(entry.hash) && !bySections;
    });
    for (const entry of left) {
      this.mark({
        kind: "mark",
        path: entry.path,
        hash: entry.hash,
        text: entry.text,
        ...(entry.sections === undefined ? {} : { sections: entry.sections }),
      });
    }
    return left;
  }

  unmark(change: Extract<MarkChange, { kind: "unmark" }>): void {
    const keys = this.keysOf(change);
    this.removeEverywhere(change.hash, keys);
    for (const section of change.sections ?? []) {
      this.unmarkSection(keys, section);
    }
  }

  section(change: Extract<MarkChange, { kind: "section" }>): void {
    if (change.reviewed) {
      this.markSection(this.keyOf(change.path), change);
    } else {
      this.unmarkSection(this.keysOf(change), change);
    }
  }

  // Starting over: the documents forget every version reviewed under their paths, not only the
  // current one, or an older mark would leave them "changed since review" rather than unreviewed.
  reset(change: Extract<MarkChange, { kind: "reset" }>): void {
    const { documents, sections } = this.state;
    for (const entry of change.documents) {
      const keys = this.keysOf(entry);
      for (const key of keys) {
        documents.delete(key);
        sections.delete(key);
      }
      this.removeEverywhere(entry.hash, keys);
    }
  }

  private keysOf(entry: { path: string; oldPath?: string }): string[] {
    return [entry.path, entry.oldPath]
      .filter((relPath): relPath is string => relPath !== undefined)
      .map(this.keyOf);
  }

  private markSection(documentKey: string, section: SectionHash): void {
    const { sections } = this.state;
    let marks = sections.get(documentKey);
    if (marks === undefined) {
      marks = new Map();
      sections.set(documentKey, marks);
    }
    const hashes = marks.get(section.key) ?? [];
    marks.set(
      section.key,
      [section.hash, ...hashes.filter((hash) => hash !== section.hash)].slice(
        0,
        VERSIONS_PER_PATH,
      ),
    );
  }

  private unmarkSection(
    documentKeys: readonly string[],
    section: SectionHash,
  ): void {
    for (const documentKey of documentKeys) {
      const marks = this.state.sections.get(documentKey);
      const hashes = marks?.get(section.key);
      if (marks !== undefined && hashes !== undefined) {
        marks.set(
          section.key,
          hashes.filter((hash) => hash !== section.hash),
        );
      }
    }
  }

  // Removing a text removes it under every path, since a text marked under one path counts under
  // all of them; the empty text of a deletion is the exception, counted under its own path only.
  private removeEverywhere(hash: string, keys: readonly string[]): void {
    const { documents } = this.state;
    for (const [key, hashes] of documents) {
      if (hash !== EMPTY_HASH || keys.includes(key)) {
        documents.set(
          key,
          hashes.filter((entry) => entry !== hash),
        );
      }
    }
  }
}

// A path or a section left with no reviewed text is dropped, so the index holds no empty entries.
function dropEmpty({ documents, sections }: MarkState): void {
  for (const [key, hashes] of documents) {
    if (hashes.length === 0) {
      documents.delete(key);
    }
  }
  for (const [key, marks] of sections) {
    for (const [section, hashes] of marks) {
      if (hashes.length === 0) {
        marks.delete(section);
      }
    }
    if (marks.size === 0) {
      sections.delete(key);
    }
  }
}

// Paths in code-point order and pretty-printed, so the same marks always make the same file and a
// person reading it finds a path where they expect it.
function serializeIndex(
  repository: string,
  documents: ReadonlyMap<string, readonly string[]>,
  sections: SectionMarks,
): string {
  const sorted: Record<string, readonly string[]> = {};
  for (const key of [...documents.keys()].sort(compareStrings)) {
    sorted[key] = documents.get(key)!;
  }
  const sortedSections: Record<string, Record<string, readonly string[]>> = {};
  for (const key of [...sections.keys()].sort(compareStrings)) {
    const marks = sections.get(key)!;
    const entry: Record<string, readonly string[]> = {};
    for (const section of [...marks.keys()].sort(compareStrings)) {
      entry[section] = marks.get(section)!;
    }
    sortedSections[key] = entry;
  }
  return `${JSON.stringify(
    { format: FORMAT, repository, documents: sorted, sections: sortedSections },
    null,
    2,
  )}\n`;
}

const UNREADABLE =
  "The review marks file is not one this viewer can read, so it is left as it is. Fix it or delete it to mark documents again.";

type ParsedIndex =
  | {
      ok: true;
      documents: Map<string, readonly string[]>;
      sections: SectionMarks;
    }
  | { ok: false; message: string };

const isHashList = (value: unknown): value is string[] =>
  Array.isArray(value) &&
  value.every((hash) => typeof hash === "string" && HASH.test(hash));

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function parseIndex(text: string): ParsedIndex {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, message: UNREADABLE };
  }
  if (!isRecord(json)) {
    return { ok: false, message: UNREADABLE };
  }
  const { format, documents, sections } = json;
  if (typeof format === "number" && format > FORMAT) {
    return {
      ok: false,
      message:
        "The review marks were saved by a newer version of the viewer, so this one leaves them as they are. Update the viewer to mark documents again.",
    };
  }
  if (
    (format !== 1 && format !== FORMAT) ||
    !isRecord(documents) ||
    (sections !== undefined && !isRecord(sections))
  ) {
    return { ok: false, message: UNREADABLE };
  }
  const parsed = documentMarksOf(documents);
  const parsedSections = sectionMarksOf(sections ?? {});
  if (parsed === undefined || parsedSections === undefined) {
    return { ok: false, message: UNREADABLE };
  }
  return { ok: true, documents: parsed, sections: parsedSections };
}

// Each path's reviewed texts, or `undefined` when one entry is not a list of hashes. A path with no
// texts left is not kept.
function documentMarksOf(
  documents: Record<string, unknown>,
): Map<string, readonly string[]> | undefined {
  const parsed = new Map<string, readonly string[]>();
  for (const [key, hashes] of Object.entries(documents)) {
    if (!isHashList(hashes)) {
      return undefined;
    }
    if (hashes.length > 0) {
      parsed.set(key, hashes);
    }
  }
  return parsed;
}

// Each path's sections and their reviewed texts, or `undefined` when one entry is malformed. Empty
// sections, and paths left with none, are not kept.
function sectionMarksOf(
  sections: Record<string, unknown>,
): SectionMarks | undefined {
  const parsed: SectionMarks = new Map();
  for (const [key, marks] of Object.entries(sections)) {
    if (!isRecord(marks)) {
      return undefined;
    }
    const entry = new Map<string, string[]>();
    for (const [section, hashes] of Object.entries(marks)) {
      if (!isHashList(hashes)) {
        return undefined;
      }
      if (hashes.length > 0) {
        entry.set(section, hashes);
      }
    }
    if (entry.size > 0) {
      parsed.set(key, entry);
    }
  }
  return parsed;
}

type LockState =
  | { state: "mine" | "other" }
  | { state: "unknown"; error: unknown };

// The process id is for a person who finds a lock left behind; the token, made fresh for each write,
// is what tells that write's lock from one another viewer made in its place after taking it over.
function lockText(token: string): string {
  return `${String(process.pid)}\n${token}\n`;
}

function failed(error: unknown): WriteOutcome {
  return {
    ok: false,
    status: "failed",
    message: `The review mark could not be saved (${errnoCode(error) ?? "write error"}); nothing was changed.`,
  };
}

function errnoCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
}
