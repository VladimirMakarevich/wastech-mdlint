import type { IncomingMessage } from "node:http";

// The reader's last choice of each switch above a changed document and on the Changes page - the
// comparison, its baseline and the view - so the next document opens as the reader left the last
// one rather than back at the defaults every time a file is picked in the tree.
//
// The page script remembers them in a cookie when a page opens with them in its address; the server
// reads that cookie where an address names none. A cookie rather than the browser's storage, which
// the server never sees: the page is rendered with its marks on the server, and a page drawn with the
// defaults and then redrawn by a script would flash the wrong marks first.
//
// Named after the port, as every other setting the browser keeps for the viewer is - the theme, the
// display settings, the column widths - since a cookie is shared by every port of a host and two
// repositories viewed side by side would otherwise overwrite each other's choices. The page script
// builds the same name from the same prefix; a test holds the two prefixes equal.
export const VIEW_COOKIE_PREFIX = "wastech-view-";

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
): URLSearchParams {
  const remembered = rememberedView(
    request.headers.cookie,
    request.socket.localPort,
  );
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

// The remembered choices in a request's `Cookie` header, or `undefined` when it holds none for this
// viewer's port. A value that does not decode is ignored, as a missing one is.
export function rememberedView(
  header: string | undefined,
  port: number | undefined,
): URLSearchParams | undefined {
  if (header === undefined || port === undefined) {
    return undefined;
  }
  const name = `${VIEW_COOKIE_PREFIX}${String(port)}`;
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator === -1 || part.slice(0, separator).trim() !== name) {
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
