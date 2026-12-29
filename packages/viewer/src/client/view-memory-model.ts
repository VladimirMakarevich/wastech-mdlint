// What the page script remembers of the reader's choices, in one cookie per repository: the
// comparison (`compare`), picked above the tree on every page; its baseline (`since`) and the view
// (`diff`), picked above a changed document and on the Changes page; the folder (`folder`) the graph
// and the dashboard both narrow to; and whether the reader keeps to the changed documents
// (`changed`), which the tree's switch, the dashboard's filter and the graph's rings all follow. The
// server reads the same cookie where an address names none of them, so the next page opens as the
// reader left the last; the address always wins over it. Kept apart from the script that touches the
// page, so it is tested without one.

// Long enough to outlive any break between two sessions of work, which is the point of keeping it.
const ONE_YEAR_SECONDS = 365 * 24 * 60 * 60;

const oneOf =
  (...values: readonly string[]) =>
  (value: string): boolean =>
    values.includes(value);

// Which values each choice may hold. A folder is any text: it is never joined onto a path, and the
// server keeps it only when it names a folder of the corpus, so one deleted since reads as no choice.
const CHOICES: Record<string, (value: string) => boolean> = {
  compare: oneOf("branch", "commits", "uncommitted"),
  since: oneOf("base", "review"),
  diff: oneOf("rendered", "source", "off"),
  folder: () => true,
  changed: oneOf("0", "1"),
};

// Which choice each switch makes, by its class: the comparison above the tree, the baseline on a
// document's page and on the Changes page, the view on a document's.
const SWITCHES: readonly (readonly [string, string])[] = [
  ["tree-compare", "compare"],
  ["changes-since", "since"],
  ["changes-view", "diff"],
];

/**
 * The choice a click on a switch's segment makes: the switch's own choice, read from the address the
 * segment leads to, which names it. Only that one: the segment's address names the page's other
 * choices too, as the page showed them, but the reader chose none of those here - a baseline the page
 * fell back to on a document never reviewed, say, is not a choice to carry to the next document.
 */
export function choiceOfSwitch(
  switchClasses: readonly string[],
  href: string,
): readonly [string, string] | undefined {
  const key = SWITCHES.find(([name]) => switchClasses.includes(name))?.[1];
  if (key === undefined) {
    return undefined;
  }
  const value = new URL(href, "http://viewer.invalid").searchParams.get(key);
  return value !== null && CHOICES[key]!(value) ? [key, value] : undefined;
}

/**
 * The remembered choices with the ones just made in their place, in one stable order. Several at
 * once, since one form can make several: the graph's folder picker and its changes box are sent
 * together.
 */
export function rememberChoice(
  remembered: URLSearchParams,
  ...made: (readonly [string, string])[]
): URLSearchParams {
  const merged = new URLSearchParams();
  for (const name of Object.keys(CHOICES)) {
    const kept =
      made.find(([key]) => key === name)?.[1] ?? remembered.get(name);
    if (kept !== null && CHOICES[name]!(kept)) {
      merged.set(name, kept);
    }
  }
  return merged;
}

/**
 * The folder and the changed-only choice an address of the graph or the dashboard states, as both
 * pages' scripts remember them when the reader changes either: the folder it names, or none for the
 * whole corpus, and whether `param` (the graph's `changes`, the dashboard's `changed`) is on. An
 * address those scripts build leaves an empty field out, so a folder it does not name is the reader
 * picking "All documents", not a choice left open. `param` is `undefined` where the page offers no
 * changes to keep to - outside a git work tree - and then only the folder is a choice.
 */
export function scopeChoices(
  search: URLSearchParams,
  param: "changes" | "changed" | undefined,
): (readonly [string, string])[] {
  const choices: (readonly [string, string])[] = [
    ["folder", search.get("folder") ?? ""],
  ];
  if (param !== undefined) {
    choices.push(["changed", search.get(param) === "1" ? "1" : "0"]);
  }
  return choices;
}

/** Whether the remembered choices keep to the changed documents. */
export function rememberedChanged(remembered: URLSearchParams): boolean {
  return remembered.get("changed") === "1";
}

/**
 * The page's address with the choices the page was asked for written into it where it left them out,
 * or `undefined` when it named them all already. A page opened from the tree shows the remembered
 * choices; written into its address, a reload or `n`/`p` keeps showing them, rather than whatever
 * another tab has made the remembered ones since. The older commits-only address, `worktree=0`, names
 * the comparison already.
 */
export function withPageChoices(
  address: URLSearchParams,
  page: URLSearchParams,
): URLSearchParams | undefined {
  const next = new URLSearchParams(address);
  for (const [key, value] of page) {
    const named =
      address.has(key) || (key === "compare" && address.has("worktree"));
    if (!named && key in CHOICES) {
      next.set(key, value);
    }
  }
  return next.toString() === address.toString() ? undefined : next;
}

/** The remembered choices in `document.cookie`; none when it holds no value for this name. */
export function readRemembered(cookie: string, name: string): URLSearchParams {
  for (const part of cookie.split(";")) {
    const separator = part.indexOf("=");
    if (separator !== -1 && part.slice(0, separator).trim() === name) {
      try {
        return new URLSearchParams(
          decodeURIComponent(part.slice(separator + 1).trim()),
        );
      } catch {
        return new URLSearchParams();
      }
    }
  }
  return new URLSearchParams();
}

/**
 * The text that stores the choices. `SameSite=Strict`, so no other site's page sends it, and for
 * the whole viewer, since every page reads it.
 */
export function cookieText(name: string, choices: URLSearchParams): string {
  return `${name}=${encodeURIComponent(choices.toString())}; Path=/; Max-Age=${String(ONE_YEAR_SECONDS)}; SameSite=Strict`;
}

/**
 * The choices among `now` that differ from `drawn` - what the page showed when the reader last made a
 * choice - with `drawn` brought up to date, so a form remembers only what the reader changed. A form
 * shows every field, and one showing a value the server did not take from the reader - "All
 * documents" where it set aside a remembered folder that leaves out the graph's focused document -
 * would otherwise be saved as the reader's choice when they changed something else.
 */
export function madeChoices(
  drawn: Map<string, string>,
  now: readonly (readonly [string, string])[],
): (readonly [string, string])[] {
  const made = now.filter(([key, value]) => drawn.get(key) !== value);
  for (const [key, value] of made) {
    drawn.set(key, value);
  }
  return made;
}
