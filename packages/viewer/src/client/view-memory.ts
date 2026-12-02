import {
  choiceOfSwitch,
  cookieText,
  readRemembered,
  rememberChoice,
  withPageChoices,
} from "./view-memory-model.js";

// Remembers the switches' choices, so the next document opens as the reader left the last one. Only
// on the pages that have them - the Changes page and a changed document's - which name the cookie,
// as the server names it after the repository.
//
// A choice is remembered when the reader clicks a switch, and only that switch's choice: a page
// opened from a bookmark or a shared link shows what its address names without making it the
// reader's choice for every document after it.

export function initViewMemory(): void {
  const meta = (name: string) =>
    document.querySelector<HTMLMetaElement>(`meta[name="${name}"]`)?.content;
  const cookie = meta("wastech-view-cookie");
  const choices = meta("wastech-view");
  if (cookie === undefined || choices === undefined) {
    return;
  }
  const address = withPageChoices(
    new URLSearchParams(location.search),
    new URLSearchParams(choices),
  );
  if (address !== undefined) {
    const url = new URL(location.href);
    url.search = address.toString();
    history.replaceState(history.state, "", url);
  }
  // Written as the click is handled, before the browser leaves the page: the next page is asked for
  // with the cookie already holding the choice.
  document.addEventListener("click", (event) => {
    const segment = (
      event.target as Element | null
    )?.closest<HTMLAnchorElement>("nav a.segment[href]");
    const nav = segment?.closest("nav");
    if (
      segment === null ||
      segment === undefined ||
      nav === null ||
      nav === undefined
    ) {
      return;
    }
    const choice = choiceOfSwitch([...nav.classList], segment.href);
    if (choice !== undefined) {
      document.cookie = cookieText(
        cookie,
        rememberChoice(readRemembered(document.cookie, cookie), choice),
      );
    }
  });
}
