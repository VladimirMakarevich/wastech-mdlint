import {
  choiceOfSwitch,
  cookieText,
  readRemembered,
  rememberChoice,
  withPageChoices,
} from "./view-memory-model.js";

// Remembers the reader's choices, so the next page opens as the reader left the last one. Every page
// names the cookie, as the server names it after the repository: the folder the graph and the
// dashboard narrow to is a choice outside a git work tree too.
//
// A choice is remembered when the reader clicks a switch, and only that switch's choice: a page
// opened from a bookmark or a shared link shows what its address names without making it the
// reader's choice for every document after it.

const meta = (name: string): string | undefined =>
  document.querySelector<HTMLMetaElement>(`meta[name="${name}"]`)?.content;

/**
 * Remember choices the reader just made somewhere other than a switch's segment: the graph's and the
 * dashboard's folder, and the changed-only filter wherever it is set. Written at once, so a page asked
 * for right after - the graph's form submitting, the dashboard fetching its rows - is asked for with
 * the cookie already holding them.
 */
export function rememberChoices(
  ...choices: (readonly [string, string])[]
): void {
  const cookie = meta("wastech-view-cookie");
  if (cookie === undefined || choices.length === 0) {
    return;
  }
  document.cookie = cookieText(
    cookie,
    rememberChoice(readRemembered(document.cookie, cookie), ...choices),
  );
  const changed = choices.find(([key]) => key === "changed");
  if (changed !== undefined) {
    document.dispatchEvent(
      new CustomEvent<boolean>(CHANGED_CHOICE, { detail: changed[1] === "1" }),
    );
  }
}

// Announced on the page whenever the changed-only choice is made, so the other controls for it on the
// same page - the tree's switch beside the dashboard's filter or the graph's box - follow at once
// rather than only on the next page, where the server reads the cookie.
const CHANGED_CHOICE = "wastech:changed-choice";

/**
 * Call `listener` with the changed-only choice each time a control on this page makes it, including
 * the listener's own; a listener therefore acts only when its control shows something else.
 */
export function onChangedChoice(listener: (on: boolean) => void): void {
  document.addEventListener(CHANGED_CHOICE, (event) => {
    listener((event as CustomEvent<boolean>).detail);
  });
}

/** The choices remembered for this repository; none on a page that names no cookie. */
export function rememberedChoices(): URLSearchParams {
  const cookie = meta("wastech-view-cookie");
  return cookie === undefined
    ? new URLSearchParams()
    : readRemembered(document.cookie, cookie);
}

export function initViewMemory(): void {
  const cookie = meta("wastech-view-cookie");
  if (cookie === undefined) {
    return;
  }
  // Only the pages whose own switches act on what they show - the Changes page and a changed
  // document's - name their choices, for their address to keep.
  const choices = meta("wastech-view");
  const address =
    choices === undefined
      ? undefined
      : withPageChoices(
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
