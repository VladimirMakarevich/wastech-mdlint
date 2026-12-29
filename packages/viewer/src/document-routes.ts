import { readFile, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";

import type { ElementContent } from "hast";
import { h } from "hastscript";

import {
  changedSections,
  documentSections,
  type GitRepository,
  headChanges,
  introductionChanged,
  type ParsedDocument,
} from "@wastech-mdlint/core";

import { blameAnnotator } from "./blame.js";
import {
  type BannerChanges,
  type BannerReview,
  type DiffView,
  type DocumentCompare,
  documentCompareOf,
  historyDetails,
  renderChangeBanner,
  shownBaseline,
} from "./change-banner.js";
import { renderDiff, renderHunkTemplate } from "./change-diff.js";
import type { CompareMode, DocumentReview } from "./changes.js";
import { documentNeighbors } from "./graph-view.js";
import { highlight, languageForPath, withCopyButton } from "./highlight.js";
import { sendHtml, sendJson } from "./http-send.js";
import { rawHtml } from "./page.js";
import { resolversFor } from "./render-cache.js";
import {
  documentHref,
  renderDocument,
  type LineAnnotator,
  type RenderedDocument,
} from "./render-document.js";
import { type Baseline, markOf, sectionMarksOf } from "./review-state.js";
import { pageHeaders, rawFileHeaders } from "./security.js";
import {
  NO_CHANGES,
  type PageBody,
  type ViewerContext,
} from "./viewer-context.js";

// A document's page in every view it has - rendered, its changes marked, its diff, blame - and the
// files it links to, which are served beside it.

// Enough of a document's history to see who has been changing it lately, without paging through it.
const HISTORY_COMMITS = 8;

// A source file larger than this is a generated or vendored file, not something a document links to
// for a reader; highlighting it would stall the page for nothing.
const MAX_SOURCE_BYTES = 1024 * 1024;

// Repository files served as-is. Everything else a document links to is shown as highlighted source,
// so no repository file is ever handed to the browser as HTML or script.
const IMAGE_TYPES: Record<string, string> = {
  avif: "image/avif",
  bmp: "image/bmp",
  gif: "image/gif",
  ico: "image/x-icon",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  png: "image/png",
  svg: "image/svg+xml",
  webp: "image/webp",
};

type MarkedDocument = {
  rendered: RenderedDocument;
  changedSections: Set<string>;
  introductionChanged: boolean;
};

/** A document page as its address asks for it: the path and the views it is shown in. */
export type DocumentRequest = {
  relPath: string | undefined;
  view: DiffView;
  baseline: Baseline;
  // The comparison asked for: named in the address, or the one the reader chose last. The page shows
  // the whole branch or the uncommitted work; commits only, which the Changes page can pass on, is
  // shown as the whole branch and kept in the page's links, so the way back returns to the same list.
  compare: CompareMode;
  blame: boolean;
};

// Everything a document page is built from, once the document is found and its review and blame are
// known.
type ShownDocument = DocumentRequest & {
  relPath: string;
  document: ParsedDocument;
  annotate: LineAnnotator | undefined;
  // What the page shows of the document's changes, when the branch or its uncommitted work changed
  // it; `undefined` leaves the page as an unchanged document's.
  changes: BannerChanges | undefined;
  reviewed: BannerReview | undefined;
};

export class DocumentRoutes {
  // A document rendered with its changes marked, kept for as long as the review it was marked from:
  // the tracker replaces every review after the watcher's next batch, which is also what brings a new
  // text or a change in which files the links reach, so an entry never outlives what it was made of.
  private readonly marked = new WeakMap<
    DocumentReview,
    { document: ParsedDocument; result: Promise<MarkedDocument> }
  >();

  constructor(private readonly ctx: ViewerContext) {}

  // With blame, nothing is kept: blame is asked for one page at a time, and the blame of a file moves
  // with every commit, which nothing here would notice.
  private renderMarked(
    document: ParsedDocument,
    review: DocumentReview,
    annotate?: LineAnnotator,
  ): Promise<MarkedDocument> {
    const entry = this.marked.get(review);
    if (annotate === undefined && entry?.document === document) {
      return entry.result;
    }
    const changes = headChanges(review.diff);
    const result = renderDocument(
      document,
      resolversFor(this.ctx.corpus, document),
      {
        changes,
        basePath: review.oldPath ?? review.path,
        baseText: review.baseText,
      },
      annotate,
    ).then((rendered) => ({
      rendered,
      changedSections: new Set(
        changedSections(document.headings, changes).map(
          (heading) => heading.slug,
        ),
      ),
      introductionChanged: introductionChanged(document, changes),
    }));
    if (annotate === undefined) {
      this.marked.set(review, { document, result });
      result.catch(() => this.marked.delete(review));
    }
    return result;
  }

  // The document rendered without its changes marked: from the shared cache, or afresh with blame,
  // which the cache does not keep.
  private renderPlain(
    document: ParsedDocument,
    annotate: LineAnnotator | undefined,
  ): Promise<RenderedDocument> {
    return annotate === undefined
      ? this.ctx.renders.render(document)
      : renderDocument(
          document,
          resolversFor(this.ctx.corpus, document),
          undefined,
          annotate,
        );
  }

  /**
   * One comparison's review of a document page's own changes: `entry` when it has changes to show,
   * `problem` - git's reason - when the comparison could not be made at all, which a page must not
   * report as a document with no changes. Both comparisons a page shows end at the work tree: the
   * page renders the file on disk, and only such a review's line numbers are its lines. Its head
   * text is compared with the text being rendered, so a page requested between a save reaching the
   * corpus and the review being rebuilt is never marked from the other text.
   */
  private async reviewOf(
    document: ParsedDocument,
    compare: DocumentCompare,
  ): Promise<{ entry?: DocumentReview; problem?: string }> {
    if (this.ctx.changes === undefined) {
      return {};
    }
    const review = await this.ctx.changes.review(compare);
    if ("available" in review) {
      return { problem: review.message };
    }
    const entry = review.documents.find(
      (candidate) =>
        candidate.path === document.path &&
        candidate.headText === document.content,
    );
    return entry === undefined ? {} : { entry };
  }

  /**
   * What the page shows of a document's changes on the comparison asked for, or `undefined` where
   * neither the branch nor its uncommitted work changed it. A document the branch changed only in
   * its commits still has its line on the uncommitted comparison - saying it has no uncommitted
   * changes - so the switch back to the branch stays where the reader is.
   */
  private async changesOf(
    document: ParsedDocument,
    asked: CompareMode,
  ): Promise<BannerChanges | undefined> {
    const compare = documentCompareOf(asked);
    const branch = (await this.reviewOf(document, "branch")).entry;
    const shown =
      compare === "branch"
        ? { entry: branch }
        : await this.reviewOf(document, "uncommitted");
    const review = shown.entry;
    const problem =
      shown.problem === undefined
        ? {}
        : {
            problem: `The uncommitted work cannot be compared: ${shown.problem}`,
          };
    if (branch !== undefined) {
      return {
        compare,
        review,
        ...problem,
        marked: { review: branch, compare: "branch" },
        ...(asked === "commits" && !(await this.inCommits(document))
          ? { outsideCommits: true as const }
          : {}),
      };
    }
    return review === undefined
      ? undefined
      : { compare, review, marked: { review, compare } };
  }

  // Whether the commits-only list has a card for the document. A page on that comparison shows the
  // whole branch, which also lists documents only the uncommitted work changed; their way back must
  // not lead to a list without them. Matched by path alone: that list ends at the last commit, so its
  // text is not the one on disk.
  private async inCommits(document: ParsedDocument): Promise<boolean> {
    const review = await this.ctx.changes?.review("commits");
    return (
      review !== undefined &&
      !("available" in review) &&
      review.documents.some((entry) => entry.path === document.path)
    );
  }

  /**
   * What the line above a changed document says about the reader's review of it, and the review
   * since their last one when the page compares with that; `undefined` where marks are off or
   * cannot be read, which the Changes page explains.
   */
  private async bannerReviewOf(
    review: DocumentReview | undefined,
    baseline: Baseline,
  ): Promise<BannerReview | undefined> {
    const { reviewStore } = this.ctx;
    if (review === undefined || reviewStore === undefined) {
      return undefined;
    }
    const read = await reviewStore.read();
    if (!read.ok) {
      return undefined;
    }
    const mark = markOf(review, read.marks);
    const sections = sectionMarksOf(review, read.marks);
    // A document reviewed as it is compares with its own text, which is kept under its hash
    // whichever path it was marked under: the page then shows that nothing changed since.
    const version = mark.status === "reviewed" ? mark.hash : mark.since;
    const since =
      baseline === "review" && version !== undefined
        ? await this.ctx.sinceReviews?.of(review, version)
        : undefined;
    return {
      mark,
      baseline,
      sections,
      ...(since === undefined ? {} : { since }),
    };
  }

  // The margin notes of one document, or `undefined` when git cannot blame it or the file on disk is
  // no longer the text being rendered.
  private async blameOf(
    repository: GitRepository,
    relPath: string,
    content: string,
  ): Promise<LineAnnotator | undefined> {
    const onDisk = await readFile(
      path.join(this.ctx.corpus.rootDir, ...relPath.split("/")),
      "utf8",
    ).catch(() => undefined);
    if (onDisk !== content) {
      return undefined;
    }
    const lines = await repository.blame(relPath).catch(() => []);
    return lines.length === 0
      ? undefined
      : blameAnnotator(lines, this.ctx.showAbsolutePaths);
  }

  async sendDocument(
    request: IncomingMessage,
    response: ServerResponse,
    asked: DocumentRequest,
  ): Promise<void> {
    const { corpus, git } = this.ctx;
    const { relPath } = asked;
    const document =
      relPath === undefined ? undefined : corpus.documents.get(relPath);
    if (relPath === undefined || document === undefined) {
      await this.ctx.sendNotFound(
        request,
        response,
        "This path is not a document in the corpus. The viewer shows the Markdown files the wastech-mdlint config includes.",
      );
      return;
    }
    // Blame is asked for in the address and drawn on the server, like the other views of a page. The
    // file on disk is what git blames, so it is used only while it is the text the corpus holds; a
    // page asked for between a save and the corpus catching up shows no blame rather than the
    // wrong lines'.
    const annotate =
      asked.blame && git !== undefined
        ? await this.blameOf(git, relPath, document.content)
        : undefined;
    const changes = await this.changesOf(document, asked.compare);
    const shown: ShownDocument = {
      ...asked,
      relPath,
      document,
      annotate,
      changes,
      reviewed: await this.bannerReviewOf(
        changes?.marked.review,
        asked.baseline,
      ),
    };
    const { params, introChanged } = await this.documentBody(shown);
    sendHtml(
      response,
      200,
      await this.ctx.page(
        {
          ...this.withReviewParts(params, shown, introChanged),
          reading: true,
          // Only where the page has the switches: elsewhere none of the choices changes what it shows.
          ...(changes === undefined
            ? {}
            : { viewChoices: viewQuery(asked).toString() }),
        },
        request,
      ),
      request.method === "HEAD",
    );
  }

  // The page parts every view of a document shares: its path, its links and the blame switch.
  private commonParams(
    shown: ShownDocument,
  ): Omit<PageBody, "title" | "article"> {
    const { corpus, git } = this.ctx;
    const { relPath } = shown;
    return {
      displayPath: relPath,
      absolutePath: this.ctx.absolutePathOf(relPath),
      documentPath: relPath,
      backlinks: corpus.backlinks(relPath),
      neighborCount: documentNeighbors(corpus.graph, relPath).length,
      ...(git === undefined
        ? {}
        : {
            blameToggle: {
              on: shown.annotate !== undefined,
              href: documentPageHref(relPath, {
                ...shown,
                baseline: shownBaseline(shown.reviewed),
                blame: !shown.blame,
              }),
            },
          }),
    };
  }

  // The page in the view asked for: the source diff in place of the text, the text with its changes
  // marked, or the plain text.
  private async documentBody(
    shown: ShownDocument,
  ): Promise<{ params: PageBody; introChanged: boolean }> {
    const { document, view, annotate, changes, reviewed } = shown;
    // What the page marks: the comparison's changes, or the changes since the reader's last review
    // when the page compares with that and the reviewed text is still kept.
    const review = reviewed?.since ?? changes?.review;
    const shared = {
      ...this.commonParams(shown),
      localGraphChanges:
        review !== undefined && view !== "off" ? changes?.compare : undefined,
      changeBanner:
        changes === undefined
          ? undefined
          : renderChangeBanner(
              changes,
              {
                view,
                compare: shown.compare,
                blame: annotate !== undefined,
              },
              reviewed,
            ),
    };
    if (review !== undefined && view === "source") {
      // The diff takes the article's place. The outline is left out with the rendered text, since
      // none of its headings is on this page to jump to.
      const { title } = await this.renderPlain(document, annotate);
      return {
        introChanged: false,
        params: {
          ...shared,
          title,
          article: [
            h("div.change-source", renderDiff(review.diff, review.headText)),
          ],
        },
      };
    }
    if (
      review !== undefined &&
      view === "rendered" &&
      // On a document the branch added, every block would carry the same mark the line above it
      // already gives the whole page.
      review.status !== "A" &&
      review.diff.hunks.length > 0
    ) {
      const result = await this.renderMarked(document, review, annotate);
      const { rendered } = result;
      return {
        introChanged: result.introductionChanged,
        params: {
          ...shared,
          title: rendered.title,
          article: [...rawHtml(rendered.html), renderHunkTemplate(review.diff)],
          headings: document.headings,
          changedSections: result.changedSections,
          frontmatter: document.frontmatter,
          frontmatterChange: rendered.frontmatterChange,
        },
      };
    }
    const { html, title } = await this.renderPlain(document, annotate);
    return {
      introChanged: false,
      params: {
        ...shared,
        title,
        article: rawHtml(html),
        headings: document.headings,
        frontmatter: document.frontmatter,
      },
    };
  }

  // The parts of a document page that follow the reader's review: the outline's introduction entry,
  // the history line on an unchanged document, and the section marks with the token that sends them.
  private withReviewParts(
    params: PageBody,
    shown: ShownDocument,
    introChanged: boolean,
  ): PageBody {
    const { changes, reviewed } = shown;
    const sectionMarks =
      reviewed === undefined || changes === undefined
        ? undefined
        : {
            path: changes.marked.review.path,
            marks: reviewed.sections,
            compare: changes.marked.compare,
          };
    const introduction =
      params.headings === undefined
        ? undefined
        : introductionEntry(
            shown.document,
            introChanged,
            sectionMarks !== undefined,
          );
    return {
      ...params,
      ...(introduction === undefined ? {} : { introduction }),
      ...(this.ctx.git === undefined
        ? {}
        : {
            historyLine: h(
              "div.document-history",
              historyDetails(shown.relPath),
            ),
          }),
      // The "Viewed" checkbox above a changed document sends its mark with it, and so does each
      // section's in the outline.
      ...(sectionMarks === undefined
        ? {}
        : { changeToken: this.ctx.changeToken, sectionMarks }),
    };
  }

  // The commits that last touched a document, for the line above its text: newest first, a few at
  // most, the author's name only on a loopback binding, as a person's name is kept to this machine.
  async sendHistory(
    response: ServerResponse,
    params: URLSearchParams,
  ): Promise<void> {
    const { corpus, git } = this.ctx;
    // Only ever compared against the corpus's own paths, like the graph's parameters.
    const relPath = params.get("path") ?? "";
    if (git === undefined || !corpus.documents.has(relPath)) {
      sendJson(
        response,
        {
          error:
            git === undefined
              ? NO_CHANGES
              : "This path is not a document in the corpus.",
        },
        404,
      );
      return;
    }
    const commits = await git
      .fileHistory(relPath, HISTORY_COMMITS)
      .catch(() => []);
    sendJson(response, {
      path: relPath,
      commits: commits.map((commit) => ({
        commit: commit.commit,
        short: commit.short,
        date: commit.date,
        subject: commit.subject,
        ...(this.ctx.showAbsolutePaths ? { author: commit.author } : {}),
      })),
    });
  }

  async sendLinkedFile(
    request: IncomingMessage,
    response: ServerResponse,
    relPath: string | undefined,
  ): Promise<void> {
    const { corpus } = this.ctx;
    const absolutePath =
      relPath !== undefined && corpus.isLinkedFile(relPath)
        ? await corpus.resolveFile(relPath)
        : undefined;
    if (relPath === undefined || absolutePath === undefined) {
      await this.ctx.sendNotFound(
        request,
        response,
        "The viewer serves only the repository files a document links to, and no document links here.",
      );
      return;
    }
    const extension = path.extname(relPath).slice(1).toLowerCase();
    const imageType = IMAGE_TYPES[extension];
    if (imageType !== undefined) {
      const bytes = await readFile(absolutePath);
      response.writeHead(200, {
        ...rawFileHeaders(),
        "Content-Type": imageType,
      });
      response.end(request.method === "HEAD" ? undefined : bytes);
      return;
    }
    sendHtml(
      response,
      200,
      await this.ctx.page(
        {
          title: relPath,
          article: await sourceArticle(relPath, absolutePath),
          reading: true,
          displayPath: relPath,
          absolutePath: this.ctx.absolutePathOf(relPath),
        },
        request,
      ),
      request.method === "HEAD",
    );
  }

  async redirectToIndex(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const { corpus } = this.ctx;
    const index = ["README.md", "readme.md", "index.md"].find((name) =>
      corpus.documents.has(name),
    );
    const first = index ?? corpus.documents.keys().next().value;
    if (first === undefined) {
      sendHtml(
        response,
        200,
        await this.ctx.page(
          {
            title: "No documents",
            article: [
              h("h1", "No documents"),
              h(
                "p",
                "The configured include patterns match no Markdown files in this directory.",
              ),
            ],
          },
          request,
        ),
      );
      return;
    }
    response
      .writeHead(302, { ...pageHeaders(), Location: documentHref(first) })
      .end();
  }
}

// A linked file that is not an image, as highlighted source - or a line saying why it is not shown.
async function sourceArticle(
  relPath: string,
  absolutePath: string,
): Promise<ElementContent[]> {
  const { size } = await stat(absolutePath);
  if (size > MAX_SOURCE_BYTES) {
    return [h("h1", relPath), h("p", "This file is too large to display.")];
  }
  const bytes = await readFile(absolutePath);
  // A NUL byte in the first block is the same heuristic git uses to call a file binary.
  if (bytes.subarray(0, 8000).includes(0)) {
    return [
      h("h1", relPath),
      h("p", "This is a binary file and cannot be displayed."),
    ];
  }
  const code = await highlight(
    bytes.toString("utf8"),
    languageForPath(relPath),
    {
      lineAnchors: true,
    },
  );
  return [
    h("h1.source-title", relPath),
    h("div.source-view", [withCopyButton(code)]),
  ];
}

// A document page's address with its views as asked: the changes view, the baseline, the Changes
// page's comparison the reader came from, and blame.
function documentPageHref(
  relPath: string,
  shown: Pick<DocumentRequest, "view" | "baseline" | "compare" | "blame"> & {
    changes: BannerChanges | undefined;
  },
): string {
  // On a changed document every choice is named, as the line above its text names them, so the
  // switch keeps this page's choices rather than picking up whatever another tab made the remembered
  // ones since; on an unchanged one none of them changes what the page shows.
  const params =
    shown.changes === undefined ? new URLSearchParams() : viewQuery(shown);
  if (shown.blame) {
    params.set("blame", "1");
  }
  const query = params.toString();
  return query === ""
    ? documentHref(relPath)
    : `${documentHref(relPath)}?${query}`;
}

// The three choices a document page was asked for, as an address query, in the order every link
// names them.
function viewQuery({
  view,
  baseline,
  compare,
}: Pick<DocumentRequest, "view" | "baseline" | "compare">): URLSearchParams {
  return new URLSearchParams({ diff: view, since: baseline, compare });
}

/**
 * The outline entry for the text before a document's first section, or `undefined` for none. That
 * text is a unit of review like any section, so where the page marks sections it needs an entry to be
 * marked from, and where the branch changed it the entry is where the outline says so. Elsewhere the
 * outline stays a list of headings: an entry for every title and opening paragraph would add a line
 * to every page and tell the reader nothing. A document with no section has no outline to add it to.
 */
function introductionEntry(
  document: ParsedDocument,
  changed: boolean,
  marked: boolean,
): { changed: boolean } | undefined {
  const [introduction, ...sections] = documentSections(document);
  if (
    introduction === undefined ||
    sections.length === 0 ||
    introduction.text.trim() === "" ||
    (!changed && !marked)
  ) {
    return undefined;
  }
  return { changed };
}
