// What the page script remembers of the switches: the comparison (`compare`), picked above the tree on
// every page, and its baseline (`since`) and the view (`diff`), picked above a changed document and on
// the Changes page. The server reads the same cookie where an address names none of them, so the next
// page opens as the reader left the last; the address always wins over it. Kept apart from the script
// that touches the page, so it is tested without one.

// Long enough to outlive any break between two sessions of work, which is the point of keeping it.
const ONE_YEAR_SECONDS = 365 * 24 * 60 * 60;

const CHOICES: Record<string, readonly string[]> = {
  compare: ["branch", "commits", "uncommitted"],
  since: ["base", "review"],
  diff: ["rendered", "source", "off"],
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
  return value !== null && CHOICES[key]!.includes(value)
    ? [key, value]
    : undefined;
}

/** The remembered choices with one just made in its place, in one stable order. */
export function rememberChoice(
  remembered: URLSearchParams,
  [key, value]: readonly [string, string],
): URLSearchParams {
  const merged = new URLSearchParams();
  for (const name of Object.keys(CHOICES)) {
    const kept = name === key ? value : remembered.get(name);
    if (kept !== null && CHOICES[name]!.includes(kept)) {
      merged.set(name, kept);
    }
  }
  return merged;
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
