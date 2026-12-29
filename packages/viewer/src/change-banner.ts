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
 * The comparisons the switch above the tree offers, by their captions. The whole branch is the
 * default and comes first; each of the other two leaves part of it out - the work not committed yet,
 * or everything already committed. One list wherever a comparison is named by its caption - the
 * switch, the dashboard's column - so a comparison never reads as one word in one place and another
 * elsewhere.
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
 * comparison stays on the Changes page, where a card shows its diff on its own, and the line above
 * the document says that it shows the whole branch instead.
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
 * a document the branch's review does not list. The branch lists every path `git status` reports,
 * so that is not expected to happen; where it does, the page can still be marked.
 */
export type BannerChanges = {
  compare: DocumentCompare;
  // The comparison's review of the document; `undefined` for a document the branch changed only in
  // its commits, shown on the uncommitted comparison - or where that comparison could not be made.
  review: DocumentReview | undefined;
  // Why the comparison could not be made, when it could not: git's reason, which the line shows in
  // place of a claim that the document has no uncommitted changes.
  problem?: string;
  marked: { review: DocumentReview; compare: CompareMode };
  // On commits only, set where that list has no card for the document - one only the uncommitted
  // work changed - so the way back leads to the whole branch's list, which has it, rather than to a
  // list it is missing from.
  outsideCommits?: true;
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
 * holds the choices of how to show it, each under its own caption: from which baseline, in which
 * view. Captioned because rows of segments with nothing beside them read as one control, and which
 * choice did what had to be learned by clicking. Rows of their own because on one wrapping line the
 * controls broke wherever the width ran out, a different place on every document, and the switches
 * landed in a ragged second row.
 *
 * Which comparison is not among them: it is picked above the tree, for every page at once, since
 * the tree's letters, the header's count and the Changes page follow it too. Drawn here, it looked
 * like a choice about this one document while it changed what every other page showed.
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
 * `shown.compare` is the comparison the page was asked for - named in its address, or the one the
 * reader chose last - kept in every link the line draws, so the way back to the Changes page returns
 * to the list the reader was working through - also from commits only, which this page shows as the
 * whole branch. Every link names all three choices as the page shows them, so none of them picks up
 * a choice another tab has made the remembered one since, and keeps blame where the page shows it
 * (`shown.blame`), since a switch of view is no reason to take it away.
 */
export function renderChangeBanner(
  changes: BannerChanges,
  shown: { view: DiffView; compare: CompareMode; blame?: boolean },
  reviewed?: BannerReview,
): Element {
  const { view, compare, blame = false } = shown;
  const baseline = shownBaseline(reviewed);
  const { review } = changes;
  // The Changes page's list to go back to: the comparison's own, or - for a document it does not
  // list, one with no uncommitted changes - the list the document's mark was made from, which has its
  // card to land on.
  let listed = review === undefined ? changes.marked.compare : compare;
  if (listed === "commits" && changes.outsideCommits === true) {
    listed = "branch";
  }
  return h("div.changes-banner", [
    h("div.changes-banner-status", [
      review === undefined ? undefined : statusBadge(review.status),
      h("span.changes-banner-text", bannerText(changes, reviewed, baseline)),
      compare === "commits"
        ? h(
            "span.changes-banner-note",
            { title: COMMITS_ON_A_PAGE },
            "Whole branch shown",
          )
        : undefined,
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
            href: `${changesHref(listed, baseline)}#${changeCardId(changes.marked.review.path)}`,
          },
          "Changes page",
        ),
      ]),
    ]),
    bannerControls(changes, { view, baseline, compare }, reviewed, blame),
  ]);
}

// Why a document's page shows the whole branch on commits only, for the note that says so.
const COMMITS_ON_A_PAGE =
  "Commits only compares up to the last commit, and this page shows the file on disk with its uncommitted edits, so it marks the whole branch's changes. The Changes page shows the commits' own diff.";

// The second row: the switches, each leading to this page with its own choice changed and the
// others named as the page shows them.
function bannerControls(
  changes: BannerChanges,
  shown: ViewChoices,
  reviewed: BannerReview | undefined,
  blame: boolean,
): Element {
  const page = documentHref(changes.marked.review.path);
  const segment = (label: string, href: string, current: boolean) =>
    h("a.segment", { href, ariaCurrent: current ? "page" : undefined }, label);
  return h("div.changes-banner-controls", [
    reviewed === undefined
      ? undefined
      : switchGroup(
          "From",
          baselineSwitch(shown.baseline, reviewed, changes.compare, (value) =>
            documentViewHref(page, { ...shown, baseline: value }, blame),
          ),
        ),
    switchGroup(
      "Show",
      h(
        "nav.changes-view.segmented.is-compact.is-even",
        { ariaLabel: "Show" },
        DIFF_VIEWS.map(([value, label]) =>
          segment(
            label,
            documentViewHref(page, { ...shown, view: value }, blame),
            value === shown.view,
          ),
        ),
      ),
    ),
  ]);
}

/**
 * A switch with its caption before it, wherever a page draws one - above a document, on the Changes
 * page, above the tree - so every switch reads the same way. The switch's own label is the same word,
 * so the caption is hidden from assistive technology, which would otherwise read it twice.
 */
export function switchGroup(caption: string, control: Element): Element {
  return h("div.switch-group", [
    h("span.switch-caption", { ariaHidden: "true" }, caption),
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
    return changes.problem ?? "No uncommitted changes";
  }
  const where =
    changes.compare === "uncommitted"
      ? "since the last commit"
      : "in this branch";
  const from = review.oldPath === undefined ? "" : `, from ${review.oldPath}`;
  return `${statusName(review.status)} ${where}${from} · ${stats(review.diff)}`;
}

/**
 * The baseline a page shows: the reader's last review only once there is one - a document never
 * marked is compared with the comparison's own baseline whatever was asked for - and the
 * comparison's baseline where review marks are off. What the From switch shows chosen, and so what
 * every link on the line names: a link naming the review the page did not show would open a page
 * other than the one the switch promised, once the reader marks the document.
 */
export function shownBaseline(reviewed: BannerReview | undefined): Baseline {
  return reviewed === undefined || reviewed.mark.status === "unreviewed"
    ? "base"
    : reviewed.baseline;
}

/**
 * The From switch, between the comparison's baseline and the reader's last review. Always there
 * while review marks are, so the line keeps its shape from one document to the next; on a document
 * never marked, "My last review" is drawn without its address and says why, as there is no version
 * to compare with. The page script gives it the address once the document is marked. `baseline` is
 * the one the page shows (`shownBaseline`), and `hrefOf` this page's address with another baseline
 * in its place, every other choice in it kept.
 */
function baselineSwitch(
  baseline: Baseline,
  reviewed: BannerReview,
  compare: DocumentCompare,
  hrefOf: (baseline: Baseline) => string,
): Element {
  const unmarked = reviewed.mark.status === "unreviewed";
  return h(
    "nav.changes-since.segmented.is-compact.is-even",
    { ariaLabel: "From" },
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
              ariaCurrent: value === baseline ? "page" : undefined,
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

/** The three choices a document's page is shown with. */
export type ViewChoices = {
  view: DiffView;
  baseline: Baseline;
  compare: CompareMode;
};

/**
 * A document's address naming the choices given, and leaving the rest to the reader's last ones,
 * which the server reads where an address names none - with blame where `blame` is set.
 *
 * Every link a page draws to the same or another document from its switches names all three, as
 * the page shows them: left out, a choice would be whatever was remembered last - in another tab
 * since, say - and a click that only changed the view would change the comparison too. So would a
 * copy the browser fetched ahead of the click. Only links from outside leave choices out - the tree,
 * the header, and the view on the Changes page's cards, which that page has no switch for - since
 * those are where the next document should open as the reader left the last.
 */
export function documentViewHref(
  page: string,
  { view, baseline, compare }: Partial<ViewChoices>,
  blame = false,
): string {
  const params = new URLSearchParams();
  if (view !== undefined) {
    params.set("diff", view);
  }
  if (baseline !== undefined) {
    params.set("since", baseline);
  }
  if (compare !== undefined) {
    params.set("compare", compare);
  }
  if (blame) {
    params.set("blame", "1");
  }
  const query = params.toString();
  return query === "" ? page : `${page}?${query}`;
}

/** The Changes page's address, naming both of its choices for the same reason a document's does. */
export function changesHref(mode: CompareMode, baseline: Baseline): string {
  return `/changes?${new URLSearchParams({ compare: mode, since: baseline }).toString()}`;
}

/**
 * Where the tree's row for a deleted document leads: its card on the Changes page, since a deleted
 * document has no page of its own. The comparison is named as the one the tree's letters show, where
 * the deletion has its card: left to the reader's last choice - changed in another tab since - the
 * page could open on a list without it. The baseline is left to that choice, as every other link from
 * the tree leaves the document's choices; an address that names a choice does not change the
 * remembered one.
 */
export function deletedDocumentHref(
  relPath: string,
  compare: CompareMode,
): string {
  return `/changes?${new URLSearchParams({ compare }).toString()}#${changeCardId(relPath)}`;
}
