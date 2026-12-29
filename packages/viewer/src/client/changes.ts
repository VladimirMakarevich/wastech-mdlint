import {
  onComparisonMoved,
  onServerEvent,
  pageCompare,
  reloadKeepingScroll,
} from "./live-reload.js";
import {
  changeLetter,
  changesCount,
  drawnByServer,
  markElement,
  reviewDot,
  showsDeletions,
  type ChangeLetter,
  type ReviewStatus,
} from "./tree-marks.js";
import {
  onChangedChoice,
  rememberChoices,
  rememberedChoices,
} from "./view-memory.js";
import { rememberedChanged } from "./view-memory-model.js";

// The changes of the comparison the page shows - picked above the tree - wherever a reader is: a count
// on the header's Changes section, and a letter beside each changed file in the tree with a switch to
// show only those. With review marks, the count is what is left to review, a dot marks each changed
// file not yet reviewed, and a second switch shows only those. The server draws them into every page
// from the review it keeps, without asking git again, so no page but a document's own waits for git
// before it is drawn; they are asked for here when an event says they moved, and as the page opens
// when the server had none to draw or no watcher to say when they move. A document the comparison
// deleted has a row of its own, which the server draws: when the review's deletions are no longer the
// rows the tree shows, the page reloads.

type ChangedDocument = {
  path: string;
  oldPath?: string;
  status: ChangeLetter;
  review: { status: ReviewStatus } | null;
};

type Changes =
  | {
      status: "ready";
      compare: string;
      documents: ChangedDocument[];
      review:
        | { state: "ready"; left: number; total: number }
        | { state: "unavailable" }
        | null;
    }
  | { status: "unavailable"; message: string };

// Remembered for this address, like the findings switch. The changed switch is not: it is one choice
// with the dashboard's changed filter and the graph's rings, kept with the comparison in the
// repository's cookie, which the server reads for those two pages.
const UNREVIEWED_KEY = "wastech-mdlint-viewer:tree-unreviewed-only";
// Set, for this tab, by a page that reloads to show the review's deletions, and read once by the page
// that replaces it.
const DELETIONS_RELOAD_KEY = "wastech-mdlint-viewer:tree-deletions-reload";

// Whether this page is one a reload for the deletions brought and drew without a review, until its
// first answer is in. Such a page does not reload for them again: its server had no review to draw
// from - dropped by an edit and still being computed - and while files keep changing it may have none
// on the next reload either, so the tab would reload without end. The deletions then show with the
// next event or page.
let reloadedForDeletions = false;

export function initChanges(): void {
  // Drawn by the server only in a git work tree; without it there is nothing to review. Its address
  // names the comparison it opens on, which is the page's.
  const section = document.querySelector<HTMLAnchorElement>(
    '.section-nav a[href^="/changes"]',
  );
  const compare = pageCompare();
  if (section === null || compare === undefined) {
    return;
  }
  initFilter();
  reloadedForDeletions =
    takeFromSession(DELETIONS_RELOAD_KEY) && !drawnByServer("changes");
  const refresh = () => {
    void load(section, compare);
  };
  if (drawnByServer("changes")) {
    filterReady = true;
  } else {
    refresh();
  }
  onServerEvent("change", refresh);
  // A mark saved on any page changes what is left everywhere, and a commit, a checkout or a fetch
  // can change what the page's comparison lists.
  onServerEvent("review", refresh);
  onComparisonMoved(refresh);
}

// The changes of the page's comparison, which the server drew the page with: the JSON compares only
// what its address names.
async function load(
  section: HTMLAnchorElement,
  compare: string,
): Promise<void> {
  let data: Changes;
  try {
    const query = new URLSearchParams({ compare }).toString();
    data = (await (await fetch(`/api/changes?${query}`)).json()) as Changes;
  } catch {
    // The server is restarting; the next change event or page load tries again.
    return;
  }
  const changed =
    data.status === "ready"
      ? new Map(data.documents.map((entry) => [entry.path, entry]))
      : new Map<string, ChangedDocument>();
  markSection(section, data);
  const deletedRows = markTree(changed, compare);
  filterReady = true;
  applyFilter();
  // Only a review that could be made says which documents are deleted; without one the rows stay as
  // the server drew them, unmarked like every other row.
  if (data.status === "ready") {
    followDeletions(deletedRows, data.documents);
  }
}

function followDeletions(
  deletedRows: readonly string[],
  documents: readonly ChangedDocument[],
): void {
  const reloaded = reloadedForDeletions;
  reloadedForDeletions = false;
  if (showsDeletions(deletedRows, documents) || reloaded) {
    return;
  }
  try {
    sessionStorage.setItem(DELETIONS_RELOAD_KEY, "1");
  } catch {
    // Without storage the next page could not tell why it was loaded, and might reload in turn; the
    // deletions show with the next page instead.
    return;
  }
  reloadKeepingScroll();
}

function markSection(section: HTMLAnchorElement, data: Changes): void {
  section.querySelector(".segment-count")?.remove();
  if (data.status !== "ready") {
    return;
  }
  const review = data.review?.state === "ready" ? data.review : null;
  const count = changesCount(
    data.documents.length,
    review === null ? null : { left: review.left, total: review.total },
    data.compare,
  );
  if (count !== undefined) {
    section.append(markElement(count));
  }
}

// Redraws every row's marks, and answers which deleted documents the tree has a row for.
function markTree(
  changed: Map<string, ChangedDocument>,
  compare: string,
): string[] {
  for (const mark of document.querySelectorAll(
    ".tree-change, .tree-review-dot",
  )) {
    mark.remove();
  }
  for (const item of document.querySelectorAll(
    ".sidebar li[data-changed], .sidebar li[data-unreviewed]",
  )) {
    item.removeAttribute("data-changed");
    item.removeAttribute("data-unreviewed");
  }
  for (const link of document.querySelectorAll<HTMLAnchorElement>(
    '.sidebar a[href^="/doc/"]',
  )) {
    const relPath = decodeURIComponent(
      link.getAttribute("href")!.slice("/doc/".length),
    );
    const entry = changed.get(relPath);
    if (entry !== undefined) {
      markFile(link, entry, compare);
    }
  }
  // A deleted document's row links to its card on the Changes page, so it names its path apart.
  const deletedRows: string[] = [];
  for (const link of document.querySelectorAll<HTMLAnchorElement>(
    ".sidebar a.tree-deleted",
  )) {
    const relPath = link.dataset.path;
    if (relPath === undefined) {
      continue;
    }
    deletedRows.push(relPath);
    const entry = changed.get(relPath);
    if (entry !== undefined) {
      markFile(link, entry, compare);
    }
  }
  return deletedRows;
}

// The letter and the dot on one file's row, and the flags its row and every folder above it carry
// for the switches.
function markFile(
  link: HTMLAnchorElement,
  entry: ChangedDocument,
  compare: string,
): void {
  const mark = markElement(changeLetter(entry, compare));
  // Before a findings count, so the two read in the same place on every row that has both.
  const badge = link.querySelector(".tree-badge");
  if (badge === null) {
    link.append(mark);
  } else {
    badge.before(mark);
  }
  const dot = reviewDot(entry.review?.status ?? null);
  if (dot !== undefined) {
    mark.after(markElement(dot));
  }
  for (
    let item = link.closest("li");
    item !== null;
    item = item.parentElement?.closest(".sidebar li") ?? null
  ) {
    item.dataset.changed = "";
    if (dot !== undefined) {
      item.dataset.unreviewed = "";
    }
  }
}

// Set once the first answer is in: before that "not changed" only means "not asked yet", and the
// filter would hide the whole tree.
let filterReady = false;

function filterInput(): HTMLInputElement | null {
  return document.querySelector<HTMLInputElement>(".tree-filter-changes input");
}

// Drawn only where review marks are on.
function unreviewedInput(): HTMLInputElement | null {
  return document.querySelector<HTMLInputElement>(
    ".tree-filter-unreviewed input",
  );
}

function initFilter(): void {
  const switches: [
    HTMLInputElement | null,
    () => boolean,
    (on: boolean) => void,
  ][] = [
    [
      filterInput(),
      () => rememberedChanged(rememberedChoices()),
      (on) => {
        rememberChoices(["changed", on ? "1" : "0"]);
      },
    ],
    [
      unreviewedInput(),
      () => readStored(UNREVIEWED_KEY) === "1",
      (on) => {
        writeStored(UNREVIEWED_KEY, on ? "1" : "0");
      },
    ],
  ];
  // The dashboard's changed filter and the graph's box on this page are the same choice; when either
  // makes it, the tree follows at once.
  onChangedChoice((on) => {
    const input = filterInput();
    if (input !== null && input.checked !== on) {
      input.checked = on;
      applyFilter();
    }
  });
  for (const [input, read, write] of switches) {
    const label = input?.closest<HTMLElement>(".tree-filter");
    if (input === null || label === null || label === undefined) {
      continue;
    }
    label.hidden = false;
    input.checked = read();
    input.addEventListener("change", () => {
      write(input.checked);
      applyFilter();
    });
  }
}

/**
 * Show only the changed files - or only those left to review, which are among them - and open the
 * folders on the way to them. A folder this opened is marked as the changes filters' own - apart
 * from the findings filter's - so turning them off closes exactly what they opened, whatever the
 * other switch is doing.
 */
function applyFilter(): void {
  const sidebar = document.querySelector<HTMLElement>(".sidebar");
  const input = filterInput();
  if (sidebar === null || input === null) {
    return;
  }
  const unreviewed = unreviewedInput()?.checked === true && filterReady;
  const active = (input.checked || unreviewed) && filterReady;
  const attribute = unreviewed ? "data-unreviewed" : "data-changed";
  sidebar.classList.toggle("only-changed", active && !unreviewed);
  sidebar.classList.toggle("only-unreviewed", unreviewed);
  syncFilterFolders(sidebar, active, attribute);
  const empty = sidebar.querySelector<HTMLElement>(
    ".tree-filter-changes-empty",
  );
  if (empty !== null) {
    empty.textContent = unreviewed
      ? "Nothing left to review."
      : "No document changed.";
    empty.hidden =
      !active || sidebar.querySelector(`li[${attribute}]`) !== null;
  }
}

/**
 * Open the folders leading to a marked file while a filter is on, and close again only those the
 * filter itself opened once it is off, so a folder the reader opened by hand stays as they left it.
 */
function syncFilterFolders(
  sidebar: HTMLElement,
  active: boolean,
  attribute: string,
): void {
  for (const details of sidebar.querySelectorAll<HTMLDetailsElement>(
    "details",
  )) {
    const leadsToChange =
      details.parentElement?.hasAttribute(attribute) === true;
    if (active && leadsToChange && !details.open) {
      details.open = true;
      details.dataset.openedByChangesFilter = "";
    } else if (!active && details.dataset.openedByChangesFilter !== undefined) {
      details.open = false;
      delete details.dataset.openedByChangesFilter;
    }
  }
}

// Whether this tab's storage held the key, which it no longer does.
function takeFromSession(key: string): boolean {
  try {
    const held = sessionStorage.getItem(key) !== null;
    sessionStorage.removeItem(key);
    return held;
  } catch {
    return false;
  }
}

// Storage can be unavailable (private windows, blocked site data); the filter then starts off.
function readStored(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStored(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // The choice holds for this page only.
  }
}
