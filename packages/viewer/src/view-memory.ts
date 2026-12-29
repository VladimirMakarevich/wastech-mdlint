import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";

import type { CompareMode } from "./changes.js";
import { compareOf } from "./review-queries.js";

// The reader's last choice of each switch - the comparison, picked above the tree on every page; the
// baseline and the view, picked above a changed document and on the Changes page; the folder the
// graph and the dashboard narrow to, one choice for both; and whether the reader keeps to the changed
// documents, which the tree's switch, the dashboard's filter and the graph's rings all follow - so the
// next page opens as the reader left the last one rather than back at the defaults every time a file
// is picked in the tree.
//
// The page script remembers a choice in a cookie when the reader clicks a switch; the server reads
// that cookie where an address names none. A cookie rather than the browser's storage, which the
// server never sees: the page is rendered with its marks on the server, and a page drawn with the
// defaults and then redrawn by a script would flash the wrong marks first.
//
// Named after the repository rather than the port. A cookie is shared by every port of a host, so
// two repositories viewed side by side must not share a name; and the port the browser sees is not
// always the one the server listens on - a forwarded or proxied port differs - so a name built from
// either side's port would not match the other's. The server names it, from a hash of the
// repository's path that tells nothing of the path itself, and hands the name to the page script.
const VIEW_COOKIE_PREFIX = "wastech-view-";

export function viewCookieName(rootDir: string): string {
  const hash = createHash("sha256").update(rootDir).digest("hex");
  return `${VIEW_COOKIE_PREFIX}${hash.slice(0, 16)}`;
}

// The address parameters a cookie may stand in for. `worktree` is not one, but naming it is naming
// the comparison, in the form commits-only was asked for before there were three modes.
const REMEMBERED = ["compare", "since", "diff"] as const;

/**
 * The address's parameters with the remembered choices in place of any it leaves out. The address
 * always wins, so a shared link or a reload shows what it names. Only the choices are copied, and
 * each is read by the same parser as the address's own, which takes nothing but its known values.
 */
export function withRememberedView(
  request: IncomingMessage,
  params: URLSearchParams,
  cookieName: string,
): URLSearchParams {
  const remembered = rememberedView(request.headers.cookie, cookieName);
  if (remembered === undefined) {
    return params;
  }
  const merged = new URLSearchParams(params);
  for (const key of REMEMBERED) {
    const named =
      params.has(key) || (key === "compare" && params.has("worktree"));
    const value = remembered.get(key);
    if (!named && value !== null) {
      merged.set(key, value);
    }
  }
  return merged;
}

/**
 * The graph's or the dashboard's address completed with the remembered folder and changed-only
 * choice, or the address itself when nothing remembered applies. Picked on one page, the folder was
 * otherwise lost on the way to the other, and "changed" was three controls that each kept its own
 * state.
 *
 * Only an address that names none of the page's own selection (`selection`: every dashboard filter
 * and its sort, or the graph's folder and changes box) is completed. Any other address is a whole
 * statement of what to show, in which a folder left out is every document and a filter left out is
 * off: that is how a GET form leaves an unticked box and how a page's own sort links leave the
 * defaults, so reading the absence as "whatever is remembered" put back a filter the reader had just
 * turned off, or narrowed a shared link to a folder its sender never chose. The comparison and the
 * graph's focused document are not part of the selection - the header's links name them, and a page
 * opened from there should still open on the reader's folder.
 *
 * `changesParam` is the page's name for the changed-only choice - the graph's `changes`, the
 * dashboard's `changed` - or `undefined` where there are no changes to keep to. A remembered folder is
 * used only when `accepts` takes it, which the caller limits to the corpus's own folders - one deleted
 * since is no choice, rather than a page that answers "no such folder" for an address nobody typed -
 * and on the graph to a folder holding the document the address focuses, which would otherwise open
 * greyed out as outside the view. The caller redirects to a completed address, so what the page shows
 * is in its address: a reload, Back and a copied link keep showing it, whatever another tab has
 * remembered since.
 */
export function withRememberedScope(
  request: IncomingMessage,
  params: URLSearchParams,
  cookieName: string,
  page: {
    selection: readonly string[];
    changesParam: "changes" | "changed" | undefined;
    accepts: (folder: string) => boolean;
  },
): URLSearchParams {
  const remembered = rememberedView(request.headers.cookie, cookieName);
  if (
    remembered === undefined ||
    page.selection.some((key) => params.has(key))
  ) {
    return params;
  }
  const merged = new URLSearchParams(params);
  const folder = remembered.get("folder");
  // An empty folder is every document, which the address already shows by leaving it out.
  if (folder !== null && folder !== "" && page.accepts(folder)) {
    merged.set("folder", folder);
  }
  if (page.changesParam !== undefined && remembered.get("changed") === "1") {
    merged.set(page.changesParam, "1");
  }
  return merged;
}

/**
 * The comparison a page shows: the one its address names, else the reader's last choice, else the
 * whole branch. One answer for every page and every part of it - the tree's letters and dots, the
 * header's count, the Changes page, a document's line, the dashboard and the graph - so no part of a
 * page reports one comparison while another part reports a second: the count once said 25 documents
 * changed while the page it opened, on the uncommitted work, listed 2.
 */
export function shownCompare(
  request: IncomingMessage,
  params: URLSearchParams,
  cookieName: string,
): CompareMode {
  return compareOf(withRememberedView(request, params, cookieName));
}

// The remembered choices in a request's `Cookie` header, or `undefined` when it holds none under this
// viewer's name. A value that does not decode is ignored, as a missing one is.
export function rememberedView(
  header: string | undefined,
  cookieName: string,
): URLSearchParams | undefined {
  if (header === undefined) {
    return undefined;
  }
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator === -1 || part.slice(0, separator).trim() !== cookieName) {
      continue;
    }
    try {
      return new URLSearchParams(
        decodeURIComponent(part.slice(separator + 1).trim()),
      );
    } catch {
      return undefined;
    }
  }
  return undefined;
}
