import type { GitChange } from "./git-repository.js";

// What git prints about changed paths, read into `GitChange`s, and two change lists composed into
// one. Pure functions of git's text, apart from `GitRepository` so that the class holds what runs
// git and this file what reads its answers; every path stays as git printed it, relative to the work
// tree's top level, until the class restates it for the host root.

/**
 * Parse `status --porcelain=v1 -z` into changes from `HEAD` to the work tree. Each entry is `XY`
 * - `X` the index against `HEAD`, `Y` the work tree against the index - a space and a path; a
 * rename or a copy adds the source path as the next field. Only what the two columns mean together
 * matters here: whether the path exists at `HEAD`, whether it exists on disk, and where it came from.
 */
export function parseStatusPorcelain(text: string): GitChange[] {
  const fields = text.split("\0");
  const changes: GitChange[] = [];
  let index = 0;
  while (index < fields.length) {
    const entry = fields[index] ?? "";
    if (entry.length < 4) {
      break;
    }
    const x = entry[0];
    const y = entry[1];
    const filePath = entry.slice(3);
    const renamedOrCopied = x === "R" || x === "C" || y === "R" || y === "C";
    const source = renamedOrCopied ? (fields[index + 1] ?? "") : undefined;
    index += renamedOrCopied ? 2 : 1;

    const change = statusChange(`${x ?? " "}${y ?? " "}`, filePath, source);
    if (change !== undefined) {
      changes.push(change);
    }
  }
  return changes;
}

function statusChange(
  xy: string,
  filePath: string,
  source: string | undefined,
): GitChange | undefined {
  const untrackedOrUnmerged = untrackedOrUnmergedChange(xy, filePath);
  if (untrackedOrUnmerged !== undefined) {
    return untrackedOrUnmerged;
  }
  const deletedOnDisk = xy[1] === "D";
  if (source !== undefined) {
    // A copy leaves its source in place, so only the new path is a change.
    if (xy.includes("C")) {
      return deletedOnDisk ? undefined : { status: "A", path: filePath };
    }
    return deletedOnDisk
      ? { status: "D", path: source }
      : { status: "R", path: filePath, oldPath: source };
  }
  if (xy.startsWith("A") || xy[1] === "A") {
    // Staged as new, then removed from disk: it never existed at either end.
    return deletedOnDisk ? undefined : { status: "A", path: filePath };
  }
  if (xy.startsWith("D") || deletedOnDisk) {
    return { status: "D", path: filePath };
  }
  return { status: "M", path: filePath };
}

// The change for an untracked path or an unmerged one, or undefined for any other status code.
function untrackedOrUnmergedChange(
  xy: string,
  filePath: string,
): GitChange | undefined {
  if (xy === "??") {
    return { status: "A", path: filePath };
  }
  // Unmerged paths, by which side has the file: deleted on both sides is gone; added only by the
  // other side, or deleted by ours, is absent at `HEAD` and present on disk; the rest exist at both.
  if (xy === "DD") {
    return { status: "D", path: filePath };
  }
  if (xy === "UA" || xy === "DU") {
    return { status: "A", path: filePath };
  }
  if (xy.includes("U") || xy === "AA") {
    return { status: "M", path: filePath };
  }
  return undefined;
}

/**
 * Compose two consecutive change lists - `first` from snapshot A to B, `second` from B to C - into
 * the changes from A to C, following each path back through both: a rename in one and a rename of
 * the result in the other is one rename, an addition later deleted is nothing, a deletion and a
 * re-creation at the same path is a modification.
 *
 * A path changed in `first` and changed back in `second` still reads as modified: telling that
 * apart takes the texts, which the diff of the two texts settles anyway.
 */
export function composeChanges(
  first: readonly GitChange[],
  second: readonly GitChange[],
): GitChange[] {
  // For each side: every path it touches at its newer snapshot, mapped to the path it came from at
  // the older one (`null` when it was added), and the older paths that no longer exist.
  const side = (changes: readonly GitChange[]) => {
    const origin = new Map<string, string | null>();
    const gone = new Set<string>();
    for (const change of changes) {
      if (change.status === "D") {
        gone.add(change.path);
      } else if (change.status === "R" && change.oldPath !== undefined) {
        origin.set(change.path, change.oldPath);
        gone.add(change.oldPath);
      } else {
        origin.set(change.path, change.status === "A" ? null : change.path);
      }
    }
    return { origin, gone };
  };
  const early = side(first);
  const late = side(second);
  const originAtStart = (middle: string | null): string | null => {
    if (middle === null) {
      return null;
    }
    return early.origin.has(middle)
      ? (early.origin.get(middle) ?? null)
      : middle;
  };

  const result = new Map<string, GitChange>();
  const reached = new Set<string>();
  const endPaths = new Set([
    ...late.origin.keys(),
    ...[...early.origin.keys()].filter((middle) => !late.gone.has(middle)),
  ]);
  for (const end of endPaths) {
    const middle = late.origin.has(end) ? (late.origin.get(end) ?? null) : end;
    const start = originAtStart(middle);
    // A source path that is also present at the end (for example, renamed in a commit and then
    // restored on disk alongside the new path) was copied rather than moved, so the new path is an
    // addition and the restored source settles as a modification below.
    if (start === null || (start !== end && endPaths.has(start))) {
      result.set(end, { status: "A", path: end });
      continue;
    }
    reached.add(start);
    result.set(
      end,
      start === end
        ? { status: "M", path: end }
        : { status: "R", path: end, oldPath: start },
    );
  }

  const removedAtStart = new Set([
    ...early.gone,
    ...[...late.gone].map(originAtStart),
  ]);
  for (const start of removedAtStart) {
    if (start === null || reached.has(start)) {
      continue;
    }
    const addedThere = result.get(start);
    // Removed and then created again at the same path: it exists at both ends, so it changed.
    result.set(
      start,
      addedThere?.status === "A"
        ? { status: "M", path: start }
        : { status: "D", path: start },
    );
  }
  return [...result.values()];
}

// A one-letter name-status other than a rename or a copy: an addition, a deletion, or - for every
// other letter, a type change included - a modification.
function addedDeletedOrModified(kind: string | undefined): "A" | "D" | "M" {
  if (kind === "A" || kind === "D") {
    return kind;
  }
  return "M";
}

/**
 * Parse `diff --name-status -z`: a status, then one path, or two for a rename or a copy (old, new).
 * Paths are as git printed them, relative to the work tree's top level.
 */
export function parseNameStatus(text: string): GitChange[] {
  const fields = text.split("\0");
  const changes: GitChange[] = [];
  let index = 0;
  while (index < fields.length) {
    const status = fields[index] ?? "";
    if (status === "") {
      break;
    }
    const kind = status[0];
    if (kind === "R" || kind === "C") {
      const oldPath = fields[index + 1] ?? "";
      const newPath = fields[index + 2] ?? "";
      changes.push(
        kind === "R"
          ? { status: "R", path: newPath, oldPath }
          : { status: "A", path: newPath },
      );
      index += 3;
      continue;
    }
    const filePath = fields[index + 1] ?? "";
    changes.push({ status: addedDeletedOrModified(kind), path: filePath });
    index += 2;
  }
  return changes;
}
