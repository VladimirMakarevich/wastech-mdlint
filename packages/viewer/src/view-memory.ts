import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";

// The reader's last choice of each switch above a changed document and on the Changes page - the
// comparison, its baseline and the view - so the next document opens as the reader left the last one
// rather than back at the defaults every time a file is picked in the tree.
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
