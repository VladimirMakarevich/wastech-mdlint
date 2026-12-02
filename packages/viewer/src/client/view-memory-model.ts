// What the page script remembers of the switches above a changed document and on the Changes page:
// the comparison (`compare`), its baseline (`since`) and the view (`diff`). The server reads the same
// cookie where an address names none of them, so the next document opens as the reader left the
// last; the address always wins over it. Kept apart from the script that touches the page, so it is
// tested without one.

/**
 * The cookie's name before the viewer's port. The server builds the same name; a test holds the
 * two prefixes equal. Named after the port because a cookie is shared by every port of a host, and
 * two repositories viewed side by side would otherwise overwrite each other's choices.
 */
export const VIEW_COOKIE_PREFIX = "wastech-view-";

// Long enough to outlive any break between two sessions of work, which is the point of keeping it.
const ONE_YEAR_SECONDS = 365 * 24 * 60 * 60;

const CHOICES: Record<string, readonly string[]> = {
  compare: ["branch", "commits", "uncommitted"],
  since: ["base", "review"],
  diff: ["rendered", "source", "off"],
};

/**
 * The choices an address names, with only their known values: what a page opened at that address
 * shows, and so what the reader chose last. Commits-only asked for as `worktree=0`, as it was before
 * there were three modes, names the comparison too.
 */
export function chosenInAddress(address: URLSearchParams): URLSearchParams {
  const chosen = new URLSearchParams();
  for (const [key, values] of Object.entries(CHOICES)) {
    const value = address.get(key);
    if (value !== null && values.includes(value)) {
      chosen.set(key, value);
    }
  }
  const worktree = address.get("worktree");
  if (!address.has("compare") && worktree !== null) {
    chosen.set("compare", worktree === "0" ? "commits" : "branch");
  }
  return chosen;
}

/** The remembered choices with those just made in their place, in one stable order. */
export function rememberChoices(
  remembered: URLSearchParams,
  chosen: URLSearchParams,
): URLSearchParams {
  const merged = new URLSearchParams();
  for (const key of Object.keys(CHOICES)) {
    const value = chosen.get(key) ?? remembered.get(key);
    if (value !== null && CHOICES[key]!.includes(value)) {
      merged.set(key, value);
    }
  }
  return merged;
}

export function cookieName(port: string): string {
  return `${VIEW_COOKIE_PREFIX}${port}`;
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
