import { DashboardRequests } from "./dashboard-requests.js";
import { onComparisonMoved, onServerEvent } from "./live-reload.js";
import { initPromptButtons } from "./prompts.js";
import { onChangedChoice, rememberChoices } from "./view-memory.js";
import { madeChoices, scopeChoices } from "./view-memory-model.js";

// Filters and sorts the dashboard as the reader types, without reloading. It does not filter on its
// own: on every change it asks the server for the same page the form would open and swaps in that
// page's results, so the selection and its rows are computed and laid out in one place, and the
// address it leaves behind opens exactly what is on screen - with or without this script.

// Long enough to let a number be typed without a request per digit, short enough to feel immediate.
const DELAY_MS = 150;

export function initDashboard(): void {
  const form = document.querySelector<HTMLFormElement>(
    "form.dashboard-filters",
  );
  const results = document.querySelector<HTMLElement>(".dashboard-results");
  const summary = document.querySelector<HTMLElement>(".dashboard-summary");
  if (form === null || results === null || summary === null) {
    return;
  }
  initPromptButtons(results);
  // Every change applies itself, so the button the form needs without script would do nothing.
  const apply = form.querySelector<HTMLButtonElement>('button[type="submit"]');
  if (apply !== null) {
    apply.hidden = true;
  }

  let timer: number | undefined;
  // Only the newest request may change the page: an older answer arriving late would show filters
  // the reader has already moved past.
  let controller: AbortController | undefined;
  // Seeded with the form's address, which names the folder the server drew: a refresh after a save
  // keeps to it, whatever another page has remembered since.
  const requests = new DashboardRequests(dashboardAddress(form));
  const rememberScope = scopeMemory(form);

  async function show(address: string, chosen: boolean): Promise<void> {
    // Remembered before the rows are asked for, so the next graph or tree opens on it; not on a
    // refresh after a save, which the reader did not choose.
    if (chosen) {
      rememberScope(address);
    }
    requests.asked(address);
    controller?.abort();
    const current = new AbortController();
    controller = current;
    let html: string;
    try {
      html = await (await fetch(address, { signal: current.signal })).text();
    } catch {
      // Superseded by a newer request, or the server is restarting; live reload handles the latter.
      return;
    }
    if (swapResults(html, form!, results!, summary!)) {
      history.replaceState(null, "", address);
    }
  }

  const formAddress = (): string => dashboardAddress(form);

  function schedule(address: () => string, chosen = true): void {
    window.clearTimeout(timer);
    requests.delayed();
    timer = window.setTimeout(() => {
      void show(address(), chosen);
    }, DELAY_MS);
  }

  function showNow(address: string): void {
    window.clearTimeout(timer);
    void show(address, true);
  }

  form.addEventListener("input", () => {
    schedule(formAddress);
  });
  form.addEventListener("change", () => {
    schedule(formAddress);
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    showNow(formAddress());
  });
  results.addEventListener("click", (event) => {
    const link = (event.target as Element).closest<HTMLAnchorElement>(
      "a.dashboard-sort",
    );
    if (link === null || event.button !== 0 || event.ctrlKey || event.metaKey) {
      return;
    }
    event.preventDefault();
    showNow(link.getAttribute("href")!);
  });

  // Findings arrive after a save, and an edit changes sizes; either way the rows on screen are stale.
  // So are the change column and the Changed filter after a commit, a checkout or a fetch that moved
  // what the page compares, which changes nothing on disk. A change that adds or removes documents
  // reloads the whole page instead, through live reload.
  const refresh = () => {
    const address = requests.refreshAddress();
    if (address !== undefined) {
      schedule(() => address, false);
    }
  };
  onServerEvent("diagnostics", refresh);
  onServerEvent("change", refresh);
  onComparisonMoved(refresh);
  followChangedChoice(form);
}

// Remembers, for each address the reader asks for, the folder and the changed filter in it that
// differ from what the page was drawn with - only what the reader changed, since the form shows
// every field. The changed filter is drawn only where there are changes to keep to.
function scopeMemory(form: HTMLFormElement): (address: string) => void {
  const changed =
    form.querySelector('input[name="changed"]') === null
      ? undefined
      : "changed";
  const scopeOf = (address: string) =>
    scopeChoices(new URL(address, location.href).searchParams, changed);
  const drawn = new Map(scopeOf(dashboardAddress(form)));
  return (address) => {
    rememberChoices(...madeChoices(drawn, scopeOf(address)));
  };
}

// The tree's changed switch on this page is the same choice as the changed filter, so the filter
// follows it at once; the box's change event asks for the rows again, as a click on it would.
function followChangedChoice(form: HTMLFormElement): void {
  const box = form.querySelector<HTMLInputElement>('input[name="changed"]');
  onChangedChoice((on) => {
    if (box !== null && box.checked !== on) {
      box.checked = on;
      box.dispatchEvent(new Event("change", { bubbles: true }));
    }
  });
}

// Puts a dashboard page's results, summary and sort fields in place of the ones on screen; `false`
// when the answer is not a dashboard page.
function swapResults(
  html: string,
  form: HTMLFormElement,
  results: HTMLElement,
  summary: HTMLElement,
): boolean {
  const next = new DOMParser().parseFromString(html, "text/html");
  const nextResults = next.querySelector(".dashboard-results");
  const nextSummary = next.querySelector(".dashboard-summary");
  if (nextResults === null || nextSummary === null) {
    return false;
  }
  results.replaceChildren(...nextResults.childNodes);
  initPromptButtons(results);
  summary.textContent = nextSummary.textContent;
  // The sort travels in hidden fields, and the server is what decides them, as it does for a header
  // link it renders; taking them from its answer keeps the next filter change on that sort.
  for (const field of form.querySelectorAll('input[type="hidden"]')) {
    field.remove();
  }
  for (const field of next.querySelectorAll(
    'form.dashboard-filters input[type="hidden"]',
  )) {
    form.append(document.importNode(field, true));
  }
  // The comparison's switch above the tree leads to this page on another comparison, filters and
  // all; drawn for the address the page was opened with, it would drop every filter set since.
  const nextCompare = next.querySelector("nav.tree-compare");
  const compare = document.querySelector("nav.tree-compare");
  if (nextCompare !== null && compare !== null) {
    compare.replaceWith(document.importNode(nextCompare, true));
  }
  return true;
}

// The address the form itself would open when submitted, so a filtered dashboard can be bookmarked.
function dashboardAddress(form: HTMLFormElement): string {
  const params = new URLSearchParams();
  for (const [key, value] of new FormData(form)) {
    // An empty field is "not set"; leaving it out keeps the address as short as the server's own.
    // The folder is kept even empty: an address naming none of the filters is filled in with the
    // reader's remembered folder, and "All documents" has to stay every document.
    if (typeof value === "string" && (value !== "" || key === "folder")) {
      params.append(key, value);
    }
  }
  const search = params.toString();
  return search === "" ? "/dashboard" : `/dashboard?${search}`;
}
