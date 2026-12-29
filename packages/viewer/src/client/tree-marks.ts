// The marks beside the tree's files and on the header's Changes section, as the page script redraws
// them when an event says they changed. The server draws the same marks into every page
// (`tree-marks.ts` beside the server's modules), and these builders produce exactly its markup - a
// test renders both and holds them equal - so a mark redrawn here looks like the one it replaces.
// They describe a mark rather than build it, so that test can read them without a page.

export type ReviewStatus = "unreviewed" | "reviewed" | "changed";

export type ChangeLetter = "A" | "M" | "D" | "R";

/** A `<span>` as a mark is drawn: its classes, its text and its other attributes. */
export type MarkSpec = {
  className: string;
  text: string;
  attributes: Record<string, string>;
};

const STATUS_NAMES: Record<ChangeLetter, string> = {
  A: "Added",
  M: "Modified",
  D: "Deleted",
  R: "Renamed",
};

// Where a comparison's changes were made, as a tooltip ends. A comparison the server names that this
// script does not know reads as the whole branch's, the default.
const COMPARE_PLACES: Record<string, string> = {
  branch: "in this branch",
  commits: "in this branch's commits",
  uncommitted: "since the last commit",
};

function placeOf(compare: string): string {
  return COMPARE_PLACES[compare] ?? "in this branch";
}

const REVIEW_NAMES: Record<Exclude<ReviewStatus, "reviewed">, string> = {
  unreviewed: "Not reviewed yet",
  changed: "Changed since your review",
};

/** A file's count of findings, red when any is an error. */
export function findingsBadge(counts: {
  errors: number;
  warnings: number;
}): MarkSpec {
  return {
    className: counts.errors > 0 ? "tree-badge tree-badge-error" : "tree-badge",
    text: String(counts.errors + counts.warnings),
    attributes: {
      title: [
        counts.errors > 0 ? plural(counts.errors, "error") : "",
        counts.warnings > 0 ? plural(counts.warnings, "warning") : "",
      ]
        .filter((part) => part !== "")
        .join(", "),
    },
  };
}

/**
 * The letter of what the comparison did to a file, naming the comparison and where a renamed one
 * came from.
 */
export function changeLetter(
  entry: { status: ChangeLetter; oldPath?: string },
  compare: string,
): MarkSpec {
  const name = `${STATUS_NAMES[entry.status]} ${placeOf(compare)}`;
  return {
    className: `tree-change tree-change-${entry.status}`,
    text: entry.status,
    attributes: {
      title:
        entry.oldPath === undefined ? name : `${name}, from ${entry.oldPath}`,
    },
  };
}

/** The dot beside a changed file left to review: never reviewed, or changed since. */
export function reviewDot(status: ReviewStatus | null): MarkSpec | undefined {
  if (status === null || status === "reviewed") {
    return undefined;
  }
  return {
    className: `tree-review-dot tree-review-${status}`,
    text: "",
    attributes: {
      role: "img",
      "aria-label": REVIEW_NAMES[status],
      title: REVIEW_NAMES[status],
    },
  };
}

/**
 * The count on the header's Changes section: what is left against everything that changed, or only
 * how many changed where marks cannot be read. Nothing when nothing changed. The tooltip names the
 * comparison.
 */
export function changesCount(
  changed: number,
  review: { left: number; total: number } | null,
  compare: string,
): MarkSpec | undefined {
  if (changed === 0) {
    return undefined;
  }
  const place = placeOf(compare);
  if (review === null) {
    return {
      className: "segment-count",
      text: String(changed),
      attributes: {
        title: `${changed} ${documents(changed)} changed ${place}`,
      },
    };
  }
  return {
    className: review.left === 0 ? "segment-count is-done" : "segment-count",
    text: `${review.left}/${review.total}`,
    attributes: {
      title: `${review.left} of ${review.total} ${documents(review.total)} changed ${place} left to review`,
    },
  };
}

/**
 * Whether the tree's rows for deleted documents are exactly the deletions the review lists. The
 * server draws those rows, folders and all, so when the two differ only a new page can show the
 * review's: the marks can be redrawn here, but a row cannot be added in its place.
 */
export function showsDeletions(
  drawn: readonly string[],
  changed: readonly { path: string; status: ChangeLetter }[],
): boolean {
  const shown = new Set(drawn);
  const deleted = new Set(
    changed.flatMap((entry) => (entry.status === "D" ? [entry.path] : [])),
  );
  return (
    shown.size === deleted.size &&
    [...shown].every((relPath) => deleted.has(relPath))
  );
}

export function markElement(spec: MarkSpec): HTMLSpanElement {
  const element = document.createElement("span");
  element.className = spec.className;
  if (spec.text !== "") {
    element.textContent = spec.text;
  }
  for (const [name, value] of Object.entries(spec.attributes)) {
    element.setAttribute(name, value);
  }
  return element;
}

/** Whether the server drew these marks into the page as they are now, so none need asking for. */
export function drawnByServer(marks: "findings" | "changes"): boolean {
  const marked =
    document.querySelector<HTMLElement>(".sidebar")?.dataset.marked ?? "";
  return marked.split(" ").includes(marks);
}

function documents(count: number): string {
  return count === 1 ? "document" : "documents";
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}
