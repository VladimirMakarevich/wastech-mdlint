import path from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";

import type { Element } from "hast";
import { h } from "hastscript";

import type { GitRepository } from "@wastech-mdlint/core";

import {
  type ChangeTracker,
  COMPARE_MODES,
  type CompareMode,
} from "./changes.js";
import type { Corpus } from "./corpus.js";
import type { Diagnostics } from "./diagnostics.js";
import type { EventHub } from "./event-hub.js";
import { renderFindingsPanel } from "./findings-panel.js";
import { sendHtml } from "./http-send.js";
import type { Launcher } from "./open-file.js";
import { renderPage, type PageParams } from "./page.js";
import type { RenderCache } from "./render-cache.js";
import type { SinceReview } from "./review-state.js";
import type { ReviewStore } from "./review-store.js";
import type { DocumentSearch } from "./search.js";
import { treeMarksOf } from "./tree-marks.js";
import { shownCompare, viewCookieName } from "./view-memory.js";

// What every route of one running viewer shares: the corpus and what is known about it, the git
// review, the switches the command line set, and the few actions that touch all of it. The server
// builds it once and hands the same object to each group of routes, so a route reads state it is
// given rather than state it can reach, and no route keeps a second copy of the corpus or the review.

export const NO_CHANGES =
  "Changes compares the documents with a base branch, and this directory is not in a git work tree, or git is not on PATH.";

/** A page as a route describes it; the parts every page shares are filled in by `page`. */
export type PageBody = Omit<
  PageParams,
  | "siteName"
  | "documentPaths"
  | "showChanges"
  | "marks"
  | "eventSequence"
  | "findingsPanel"
  | "viewCookie"
  | "compare"
>;

// A document page's findings panel, read with the tree's counts so the two never disagree. Nothing
// until the first lint is in: the page then says so by leaving findings out of the tree's current
// marks, and its script asks for both once the lint finishes.
function findingsPanelOf(
  state: { corpus: Corpus; diagnostics: Diagnostics },
  relPath: string | undefined,
): Element | undefined {
  const document =
    relPath === undefined ? undefined : state.corpus.documents.get(relPath);
  return document === undefined || !state.diagnostics.ready
    ? undefined
    : renderFindingsPanel(document.path, state.diagnostics.findings(document));
}

export type ViewerContext = {
  corpus: Corpus;
  // Undefined outside a git work tree, or without `git` on the path.
  changes: ChangeTracker | undefined;
  git: GitRepository | undefined;
  // Undefined where review marks are off: no git work tree, or a binding other machines reach.
  reviewStore: ReviewStore | undefined;
  sinceReviews: SinceReview | undefined;
  search: DocumentSearch;
  diagnostics: Diagnostics;
  renders: RenderCache;
  events: EventHub;
  allowConfigWrites: boolean;
  // Absolute paths and authors' names stay on this machine: shown only on a loopback binding.
  showAbsolutePaths: boolean;
  // Whether the repository is watched; without a watcher, a route that changes the corpus reloads it.
  watch: boolean;
  launch: Launcher;
  // Why opening the config is refused on this binding, or undefined where it is allowed.
  openRefused: string | undefined;
  // Random per process and written only into the pages that send a change, so a change request that
  // carries it came from a page this server rendered. Undefined on a binding other machines reach
  // (`changeTokenFor`), where every request with a body is refused and no page carries one.
  changeToken: string | undefined;
  // The cookie that remembers the reader's last choice of each switch, named after this repository
  // (`viewCookieName`): read by the server where an address names no choice, and written by the page
  // script, which learns the name from the page.
  viewCookie: string;
  // Every page, given the request it answers: its comparison is the one the request's address names,
  // else the reader's last choice, and the switch above its tree leads to this same address.
  page(params: PageBody, request: IncomingMessage): Promise<string>;
  sendNotFound(
    request: IncomingMessage,
    response: ServerResponse,
    message: string,
  ): Promise<void>;
  // A repository file's path on this machine, in the platform's own form, for the copy button - or
  // nothing when pages are read from other machines.
  absolutePathOf(relPath: string): string | undefined;
  relint(): void;
};

// The comparison a page shows and the switch's addresses to the others, or nothing outside a git work
// tree. Noted with the tracker, which keeps the comparison the reader's pages show ready after every
// save and every move of git, so the next page draws its tree from it without waiting.
function comparisonOf(
  changes: ChangeTracker | undefined,
  request: IncomingMessage,
  viewCookie: string,
  viewChoices: string | undefined,
): PageParams["compare"] {
  if (changes === undefined) {
    return undefined;
  }
  const address = addressOf(request);
  const shown = shownCompare(request, address.params, viewCookie);
  changes.show(shown);
  return { shown, hrefs: compareHrefs(address, viewChoices) };
}

// A request's address: its path and its query, split as the router splits them.
function addressOf(request: IncomingMessage): {
  path: string;
  params: URLSearchParams;
} {
  const [target = "", query = ""] = (request.url ?? "")
    .split("#", 1)[0]!
    .split("?", 2);
  return { path: target, params: new URLSearchParams(query) };
}

/**
 * This page's address on each comparison, for the switch above its tree: its own address with the
 * comparison in place of the one it names, so a filtered dashboard, a focused graph or a search
 * stays what it is. A page whose own switches act on what it shows - the Changes page, a changed
 * document's - also names the choices it shows them with, so the switch changes the comparison and
 * nothing else, whatever another tab has made the remembered ones since. `worktree=0`, the older way
 * of naming commits only, is dropped, as it would otherwise outrank the choice.
 */
function compareHrefs(
  address: { path: string; params: URLSearchParams },
  viewChoices: string | undefined,
): Record<CompareMode, string> {
  const shown = new URLSearchParams(address.params);
  shown.delete("worktree");
  for (const [key, value] of new URLSearchParams(viewChoices ?? "")) {
    if (!shown.has(key)) {
      shown.set(key, value);
    }
  }
  // The path as the request wrote it, but starting with exactly one `/`, so the link stays on this
  // site. Two of them, or a `\` that browsers read as one, would make it protocol-relative -
  // `//evil.example/x` is another site - and a request line in absolute form names a whole URL; the
  // not-found page answers any path, so a link from elsewhere could plant either there.
  const sitePath = `/${address.path.replace(/^[/\\]+/, "")}`;
  const hrefs = {} as Record<CompareMode, string>;
  for (const mode of COMPARE_MODES) {
    const query = new URLSearchParams(shown);
    query.set("compare", mode);
    hrefs[mode] = `${sitePath}?${query.toString()}`;
  }
  return hrefs;
}

export function viewerContext(
  state: Omit<
    ViewerContext,
    "page" | "sendNotFound" | "absolutePathOf" | "relint" | "viewCookie"
  >,
): ViewerContext {
  const siteName = path.basename(state.corpus.rootDir) || "repository";
  const viewCookie = viewCookieName(state.corpus.rootDir);
  const page = async (
    params: PageBody,
    request: IncomingMessage,
  ): Promise<string> => {
    // Read before the marks, so an event sent while they are read is one the page is sent again
    // rather than one it claims to include. The panel is read in the same turn as the tree's counts,
    // which `treeMarksOf` takes before it waits for anything, so no lint can land between the two.
    const eventSequence = state.events.sequence;
    const findingsPanel = findingsPanelOf(state, params.documentPath);
    const compare = comparisonOf(
      state.changes,
      request,
      viewCookie,
      params.viewChoices,
    );
    const marks = await treeMarksOf({
      diagnostics: state.diagnostics,
      review:
        compare === undefined
          ? undefined
          : state.changes?.cached(compare.shown),
      branch: state.changes?.cached("branch"),
      reviewStore: state.reviewStore,
      watch: state.watch,
    });
    return renderPage({
      ...params,
      siteName,
      documentPaths: [...state.corpus.documents.keys()],
      showChanges: state.changes !== undefined,
      showReview: state.reviewStore !== undefined,
      marks,
      eventSequence,
      findingsPanel,
      viewCookie,
      ...(compare === undefined ? {} : { compare }),
    });
  };
  return {
    ...state,
    viewCookie,
    page,
    async sendNotFound(request, response, message) {
      sendHtml(
        response,
        404,
        await page(
          {
            title: "Not found",
            article: [h("h1", "Not found"), h("p", message)],
          },
          request,
        ),
        request.method === "HEAD",
      );
    },
    absolutePathOf(relPath) {
      return state.showAbsolutePaths
        ? path.join(state.corpus.rootDir, ...relPath.split("/"))
        : undefined;
    },
    // Runs on the event loop: `lintContext` is synchronous and takes a few hundred milliseconds on a
    // corpus of hundreds of documents, which is cheaper than handing the corpus to a worker and short
    // enough that the requests it holds up do not notice.
    relint() {
      try {
        state.diagnostics.update(state.corpus.lint());
        state.events.broadcast("diagnostics", {});
      } catch (error) {
        // The previous results stay; the terminal says why they did not refresh.
        process.stderr.write(
          `wastech-mdlint-viewer: linting failed: ${(error as Error).message}\n`,
        );
      }
    },
  };
}
