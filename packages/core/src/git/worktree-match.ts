import { lstat, readlink } from "node:fs/promises";
import path from "node:path";

import type { GitChange } from "./git-repository.js";

type BaseBlob = { mode: string; oid: string };

export type RunPlumbing = (
  args: string[],
  input?: string,
) => Promise<{ exitCode: number; stdout: Buffer }>;

/**
 * Composed `"M"` paths that both `committed` and `workTree` touched: the only paths where a work
 * tree edit can have cancelled out a committed change back to `from`'s tree entry.
 */
export function overlappingModifiedPaths(
  committed: readonly GitChange[],
  workTree: readonly GitChange[],
  composed: readonly GitChange[],
): string[] {
  const committedTouched = new Set<string>();
  for (const change of committed) {
    committedTouched.add(change.path);
    if (change.oldPath !== undefined) {
      committedTouched.add(change.oldPath);
    }
  }
  const workTreeTouched = new Set(workTree.map((change) => change.path));
  return composed
    .filter(
      (change) =>
        change.status === "M" &&
        committedTouched.has(change.path) &&
        workTreeTouched.has(change.path) &&
        !/[\n\r]/.test(change.path),
    )
    .map((change) => change.path);
}

function parseBaseBlobs(output: string): Map<string, BaseBlob> {
  const entries = new Map<string, BaseBlob>();
  for (const row of output.split("\0")) {
    const match = /^(\d+) blob ([0-9a-f]{40}|[0-9a-f]{64})\t([\s\S]+)$/.exec(
      row,
    );
    if (
      match?.[1] !== undefined &&
      match[2] !== undefined &&
      match[3] !== undefined
    ) {
      entries.set(match[3], { mode: match[1], oid: match[2] });
    }
  }
  return entries;
}

async function classifyDiskCandidates(params: {
  cwd: string;
  candidates: readonly string[];
  baseEntries: ReadonlyMap<string, BaseBlob>;
  trackFileMode: boolean;
  mustRun: RunPlumbing;
}): Promise<{ unchanged: Set<string>; regularFiles: string[] }> {
  const unchanged = new Set<string>();
  const regularFiles: string[] = [];
  for (const candidate of params.candidates) {
    const baseEntry = params.baseEntries.get(candidate);
    const stats =
      baseEntry === undefined
        ? undefined
        : await lstat(path.join(params.cwd, candidate)).catch(() => undefined);
    if (baseEntry === undefined || stats === undefined) {
      continue;
    }
    if (stats.isSymbolicLink() && baseEntry.mode === "120000") {
      const target = await readlink(path.join(params.cwd, candidate), "utf8");
      const hashed = await params.mustRun(
        ["hash-object", "--no-filters", "--stdin"],
        target,
      );
      if (hashed.stdout.toString("utf8").trim() === baseEntry.oid) {
        unchanged.add(candidate);
      }
    } else if (stats.isFile() && baseEntry.mode !== "120000") {
      const diskMode = (stats.mode & 0o111) !== 0 ? "100755" : "100644";
      if (!params.trackFileMode || baseEntry.mode === diskMode) {
        regularFiles.push(candidate);
      }
    }
  }
  return { unchanged, regularFiles };
}

/**
 * Drop composed `"M"` entries whose work-tree type, mode and content match `from` again, using
 * read-only plumbing (`ls-tree` and `hash-object` without `-w`) so `.git/index` stays untouched.
 */
export async function filterUnchangedFromBase(params: {
  cwd: string;
  from: string;
  committed: readonly GitChange[];
  workTree: readonly GitChange[];
  composed: GitChange[];
  run: RunPlumbing;
  mustRun: RunPlumbing;
}): Promise<GitChange[]> {
  const candidates = overlappingModifiedPaths(
    params.committed,
    params.workTree,
    params.composed,
  );
  if (candidates.length === 0) {
    return params.composed;
  }
  const treeOut = await params.mustRun([
    "ls-tree",
    "-z",
    "--full-tree",
    params.from,
    "--",
    ...candidates,
  ]);
  const baseEntries = parseBaseBlobs(treeOut.stdout.toString("utf8"));
  if (baseEntries.size === 0) {
    return params.composed;
  }
  const modeOut = await params.run([
    "config",
    "--type=bool",
    "--get",
    "core.filemode",
  ]);
  const trackFileMode = modeOut.stdout.toString("utf8").trim() !== "false";
  const { unchanged, regularFiles } = await classifyDiskCandidates({
    cwd: params.cwd,
    candidates,
    baseEntries,
    trackFileMode,
    mustRun: params.mustRun,
  });
  if (regularFiles.length > 0) {
    const hashed = await params.mustRun(
      ["hash-object", "--stdin-paths"],
      regularFiles.map((filePath) => `${filePath}\n`).join(""),
    );
    const oids = hashed.stdout.toString("utf8").trim().split("\n");
    regularFiles.forEach((filePath, index) => {
      if (oids[index] === baseEntries.get(filePath)?.oid) {
        unchanged.add(filePath);
      }
    });
  }
  return unchanged.size === 0
    ? params.composed
    : params.composed.filter(
        (change) => !(change.status === "M" && unchanged.has(change.path)),
      );
}
