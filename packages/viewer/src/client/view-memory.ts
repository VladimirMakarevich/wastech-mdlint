import {
  chosenInAddress,
  cookieName,
  cookieText,
  readRemembered,
  rememberChoices,
} from "./view-memory-model.js";

// Remembers the switches' choices a page was opened with, so the next document opens the same way.
// Recorded when a page opens rather than when a switch is clicked: every switch names its choice in
// the address it leads to, so opening that address is the choice, and a page opened from a list, a
// bookmark or a shared link is a choice too. Only the pages those switches are on: on any other the
// same words in an address mean something else, or nothing.

// The port the server sees the request on, which names its cookie; an address on the scheme's
// default port leaves it out.
function thisCookie(): string {
  if (location.port !== "") {
    return cookieName(location.port);
  }
  return cookieName(location.protocol === "https:" ? "443" : "80");
}

export function initViewMemory(): void {
  if (
    !location.pathname.startsWith("/doc/") &&
    location.pathname !== "/changes"
  ) {
    return;
  }
  const chosen = chosenInAddress(new URLSearchParams(location.search));
  if (chosen.toString() === "") {
    return;
  }
  const name = thisCookie();
  const remembered = readRemembered(document.cookie, name);
  const next = rememberChoices(remembered, chosen);
  if (next.toString() !== remembered.toString()) {
    document.cookie = cookieText(name, next);
  }
}

/** The remembered value of one choice, or `null` when none is remembered. */
export function rememberedChoice(
  key: "compare" | "since" | "diff",
): string | null {
  return readRemembered(document.cookie, thisCookie()).get(key);
}
