import type { Element } from "hast";
import { h } from "hastscript";

import { stats, statusBadge, statusName } from "./change-diff.js";
import {
  changeCardId,
  type CompareMode,
  type DocumentReview,
} from "./changes.js";
import { documentHref } from "./render-document.js";
import {
  type Baseline,
  type DocumentMark,
  reviewChip,
  type SectionMark,
  reviewToggle,
} from "./review-state.js";

// The line above a changed document's text, and the addresses both it and the Changes page build:
// which view of the changes, which baseline they compare with and which comparison is shown live in
// the address, so a reload and a shared link show the same thing.

/**
 * How a changed document's page shows its changes: marked on the rendered text, as its source diff
 * in place of the text, or not at all. Kept in the address (`?diff=`), so a reload and a shared link
 * show the same view; anything else there is the default, `rendered`.
 */
export type DiffView = "rendered" | "source" | "off";

export function diffViewOf(params: URLSearchParams): DiffView {
  const value = params.get("diff");
  return value === "source" || value === "off" ? value : "rendered";
}

const DIFF_VIEWS: readonly (readonly [DiffView, string])[] = [
  ["rendered", "Rendered"],
  ["source", "Source"],
  ["off", "Off"],
];

/**
 * The comparisons the Changes page offers, by their captions. The whole branch is the default and
 * comes first; each of the other two leaves part of it out - the work not committed yet, or
 * everything already committed. One list for both switches, so a comparison never reads as one word
 * on the Changes page and another above a document.
 */
export const COMPARE_SEGMENTS: readonly (readonly [CompareMode, string])[] = [
  ["branch", "Branch"],
  ["commits", "Commits only"],
  ["uncommitted", "Uncommitted"],
];

/**
 * The comparisons a document's page can show. It renders the file on disk and marks its changes on
 * those very lines, so it shows only a comparison that ends at the file on disk: the whole branch, or
 * the uncommitted work. Commits only ends at the last commit, whose lines are not the ones on screen
 * once the file has uncommitted edits - its marks would land on the wrong blocks - so that
 * comparison stays on the Changes page, where a card shows its diff on its own.
 */
export type DocumentCompare = Exclude<CompareMode, "commits">;

/** What a document's page shows for the comparison in its address; commits only reads as the branch. */
export function documentCompareOf(compare: CompareMode): DocumentCompare {
  return compare === "uncommitted" ? "uncommitted" : "branch";
}

/** What the line above a changed document says about the reader's review of it. */
export type BannerReview = {
  mark: DocumentMark;
  // Each section's own place in the review, by its key, for the outline.
  sections: ReadonlyMap<string, SectionMark>;
  baseline: Baseline;
  // The document's review since the reader's last review, when the page compares with that.
  since?: DocumentReview;
};

/**
 * The changes a document's page shows, and the review a "Viewed" mark is made against. The two
 * differ on the uncommitted comparison: a mark names the text on disk and is kept whatever the page
 * compares with, so it is made against the branch's review wherever the branch changed the document
 * - the same mark the Changes page's Branch list shows - and against the uncommitted review only for
 * a document whose uncommitted edits bring it back to the base, which the branch does not list.
 */
export type BannerChanges = {
  compare: DocumentCompare;
  // The comparison's review of the document; `undefined` for a document the branch changed only in
  // its commits, shown on the uncommitted comparison.
  review: DocumentReview | undefined;
  marked: { review: DocumentReview; compare: CompareMode };
};

export const BASELINES: readonly (readonly [Baseline, string])[] = [
  ["base", "Base branch"],
  ["review", "My last review"],
];

/**
 * A baseline's caption under a comparison: on the uncommitted one the review starts from the last
 * commit, which a reader would not recognise as "the base branch".
 */
export function baselineLabel(
  baseline: Baseline,
  compare: CompareMode,
): string {
  if (baseline === "review") {
    return "My last review";
  }
  return compare === "uncommitted" ? "Last commit" : "Base branch";
}

// Why "My last review" cannot be picked yet, on a document never marked: there is no version to
// compare with until the reader marks one.
const NOTHING_REVIEWED =
  "Mark the document as viewed first: this then compares with the version you viewed.";

/**
 * The line above a changed document's text, on two rows. The first says what changed and holds what
 * acts on the document - the "Viewed" mark and the way to its card on the Changes page. The second
 * holds the three choices of how to show it, each under its own caption: which comparison, from
 * which baseline, in which view. Captioned because three rows of segments with nothing beside them
 * read as one control, and which choice did what had to be learned by clicking. Rows of their own
 * because on one wrapping line the controls broke wherever the width ran out, a different place on
 * every document, and the switches landed in a ragged second row.
 *
 * Rendered with the page, from the review the page was marked with, so it is there without script
 * and nothing below it moves once the page has loaded. Every switch is a row of links, which work
 * without script too.
 *
 * The stylesheet pins the line under the header while the text scrolls, so the views and the
 * "Viewed" mark stay in reach on a long document. The commits that last touched the document are
 * therefore not part of it: opened inside a pinned line, their list would cover the text it was
 * meant to sit above. The page renders them below the line instead, as it does for any document.
 *
 * `compare` is the comparison the page was asked for - named in its address, or the one the reader
 * chose last - kept in every link the line draws but the switch's own, so the way back to the
 * Changes page returns to the list the reader was working through - also from commits only, which
 * this page shows as the whole branch.
 */
export function renderChangeBanner(
  changes: BannerChanges,
  view: DiffView,
  compare: CompareMode,
  reviewed?: BannerReview,
): Element {
  const baseline = reviewed?.baseline ?? "base";
  const { review } = changes;
  return h("div.changes-banner", [
    h("div.changes-banner-status", [
      review === undefined ? undefined : statusBadge(review.status),
      h("span.changes-banner-text", bannerText(changes, reviewed, baseline)),
      reviewChip(reviewed?.mark),
      h("span.changes-banner-actions", [
        reviewed === undefined
          ? undefined
          : reviewToggle(
              changes.marked.review,
              reviewed.mark,
              changes.marked.compare,
            ),
        h(
          "a.changes-banner-link",
          {
            href: `${changesHref(compare, baseline)}#${changeCardId(changes.marked.review.path)}`,
          },
          "Changes page",
        ),
      ]),
    ]),
    bannerControls(changes, { view, baseline, compare }, reviewed),
  ]);
}

// The second row: the three switches, each leading to this page with its own choice changed and the
// other two kept.
function bannerControls(
  changes: BannerChanges,
  shown: ViewChoices,
  reviewed: BannerReview | undefined,
): Element {
  const page = documentHref(changes.marked.review.path);
  const segment = (label: string, href: string, current: boolean) =>
    h("a.segment", { href, ariaCurrent: current ? "page" : undefined }, label);
  return h("div.changes-banner-controls", [
    bannerGroup(
      "Compare",
      h(
        "nav.changes-compare.segmented.is-compact.is-even",
        { ariaLabel: "What to compare" },
        COMPARE_SEGMENTS.filter(([value]) => value !== "commits").map(
          ([value, label]) =>
            segment(
              label,
              documentViewHref(page, { ...shown, compare: value }, "compare"),
              value === changes.compare,
            ),
        ),
      ),
    ),
    reviewed === undefined
      ? undefined
      : bannerGroup(
          "From",
          baselineSwitch(shown.baseline, reviewed, changes.compare, (value) =>
            documentViewHref(page, { ...shown, baseline: value }, "since"),
          ),
        ),
    bannerGroup(
      "Show",
      h(
        "nav.changes-view.segmented.is-compact.is-even",
        { ariaLabel: "Show the changes" },
        DIFF_VIEWS.map(([value, label]) =>
          segment(
            label,
            documentViewHref(page, { ...shown, view: value }, "diff"),
            value === shown.view,
          ),
        ),
      ),
    ),
  ]);
}

// A switch with its caption before it. The caption is hidden from assistive technology, which reads
// the switch's own label - a fuller one than a word that only has to fit beside it.
function bannerGroup(caption: string, control: Element): Element {
  return h("div.changes-banner-group", [
    h("span.changes-banner-caption", { ariaHidden: "true" }, caption),
    control,
  ]);
}

// What the comparison did to the document, or - compared with the reader's last review - what changed
// since then.
function bannerText(
  changes: BannerChanges,
  reviewed: BannerReview | undefined,
  baseline: Baseline,
): string {
  const since = baseline === "review" ? reviewed?.since : undefined;
  if (since !== undefined) {
    if (since.diff.hunks.length === 0 && !since.diff.newlineAtEndChanged) {
      return "Unchanged since your review";
    }
    return `Changed since your review · ${stats(since.diff)}`;
  }
  const { review } = changes;
  if (review === undefined) {
    return "No uncommitted changes";
  }
  const where =
    changes.compare === "uncommitted"
      ? "since the last commit"
      : "in this branch";
  const from = review.oldPath === undefined ? "" : `, from ${review.oldPath}`;
  return `${statusName(review.status)} ${where}${from} · ${stats(review.diff)}`;
}

/**
 * The switch between the comparison's baseline and the reader's last review. Always there while
 * review marks are, so the line keeps its shape from one document to the next; on a document never
 * marked, "My last review" is drawn without its address and says why, as there is no version to
 * compare with. The page script gives it the address once the document is marked. `hrefOf` is this
 * page's address with a baseline in place of the current one, every other choice in it kept.
 */
function baselineSwitch(
  baseline: Baseline,
  reviewed: BannerReview,
  compare: DocumentCompare,
  hrefOf: (baseline: Baseline) => string,
): Element {
  const unmarked = reviewed.mark.status === "unreviewed";
  // A document never marked is compared with the baseline whatever the address asks, so that is the
  // choice the switch shows.
  const current = unmarked ? "base" : baseline;
  return h(
    "nav.changes-since.segmented.is-compact.is-even",
    { ariaLabel: "Compare with" },
    BASELINES.map(([value]) =>
      h(
        "a.segment",
        value === "review" && unmarked
          ? {
              ariaDisabled: "true",
              dataHref: hrefOf(value),
              title: NOTHING_REVIEWED,
            }
          : {
              href: hrefOf(value),
              // Kept beside the address, so the page script can take the choice away again when
              // the reader clears the document's only mark.
              dataHref: value === "review" ? hrefOf(value) : undefined,
              ariaCurrent: value === current ? "page" : undefined,
            },
        baselineLabel(value, compare),
      ),
    ),
  );
}

/**
 * The commits that last touched a document, asked of git only when the reader opens it: the page
 * itself never waits for a walk through history. Hidden until the script that loads it has run.
 * Placed below a changed document's banner, or alone above an unchanged one's text.
 */
export function historyDetails(relPath: string): Element {
  return h("details.changes-history", { hidden: true, dataPath: relPath }, [
    h("summary", "History"),
    h("ol.changes-history-list"),
  ]);
}

/**
 * One of the three choices a page keeps in its address: `diff` (the view), `since` (the baseline)
 * and `compare` (the comparison).
 *
 * The browser remembers the last of each and the server falls back to it where an address names
 * none, so the next document opens as the reader left the last. A choice at its default is left out
 * of an address, which then means "as remembered" - except in the switch that chooses it, which
 * names it whatever it is (`pinned`): a click on **Branch** has to mean the branch, not whatever
 * comparison is remembered, and so does a copy the browser fetched ahead of that click, before
 * anything remembered could change.
 */
export type ViewChoice = "diff" | "since" | "compare";

/** The three choices a document's page is shown with. */
export type ViewChoices = {
  view: DiffView;
  baseline: Baseline;
  compare: CompareMode;
};

export function documentViewHref(
  page: string,
  { view, baseline, compare }: ViewChoices,
  pinned?: ViewChoice,
): string {
  const params = new URLSearchParams();
  if (view !== "rendered" || pinned === "diff") {
    params.set("diff", view);
  }
  if (baseline === "review" || pinned === "since") {
    params.set("since", baseline);
  }
  if (compare !== "branch" || pinned === "compare") {
    params.set("compare", compare);
  }
  const query = params.toString();
  return query === "" ? page : `${page}?${query}`;
}

export function changesHref(
  mode: CompareMode,
  baseline: Baseline,
  pinned?: Exclude<ViewChoice, "diff">,
): string {
  const params = new URLSearchParams();
  if (mode !== "branch" || pinned === "compare") {
    params.set("compare", mode);
  }
  if (baseline === "review" || pinned === "since") {
    params.set("since", baseline);
  }
  const query = params.toString();
  return query === "" ? "/changes" : `/changes?${query}`;
}
