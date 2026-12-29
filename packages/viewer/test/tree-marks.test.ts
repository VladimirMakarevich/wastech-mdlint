import type { Element } from "hast";
import { toHtml } from "hast-util-to-html";
import { h } from "hastscript";
import { describe, expect, it } from "vitest";

import type { LintResult } from "@wastech-mdlint/core";

import * as client from "../src/client/tree-marks.js";
import { COMPARE_MODES, type Review } from "../src/changes.js";
import { Diagnostics } from "../src/diagnostics.js";
import { renderTree } from "../src/page-tree.js";
import * as server from "../src/tree-marks.js";

// The server draws the tree's marks and the Changes count into every page, and the page script draws
// them again from JSON when an event says they changed. Two builders of one markup drift apart
// unseen - each looks right on its own - and a mark the script redrew would then look unlike the one
// the server drew, which is the very change on screen these marks are drawn server-side to avoid.
// So every mark is built both ways here and the markup compared.

// A client mark as markup, through the same serializer the server uses, so only what the two builders
// decide is compared and not how each happens to order its attributes.
function clientHtml(spec: client.MarkSpec | undefined): string {
  if (spec === undefined) {
    return "";
  }
  const element = h(
    "span",
    { className: spec.className.split(" ") },
    spec.text === "" ? [] : [spec.text],
  );
  for (const [name, value] of Object.entries(spec.attributes).sort(byName)) {
    element.properties[propertyOf(name)] = value;
  }
  return toHtml(element);
}

function serverHtml(element: Element | undefined): string {
  if (element === undefined) {
    return "";
  }
  const { className, ...rest } = element.properties;
  return toHtml({
    ...element,
    properties: {
      className,
      ...Object.fromEntries(
        Object.entries(rest)
          .map(([name, value]) => [attributeOf(name), value] as const)
          .sort(byName)
          .map(([name, value]) => [propertyOf(name), value]),
      ),
    },
  });
}

// Attributes in one order on both sides, by their HTML names in code-point order.
function byName(
  [left]: readonly [string, unknown],
  [right]: readonly [string, unknown],
): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

// hast names `aria-label` `ariaLabel`; the client sets attributes by their HTML names.
function propertyOf(attribute: string): string {
  return attribute.replace(/-([a-z])/g, (_, letter: string) =>
    letter.toUpperCase(),
  );
}

function attributeOf(property: string): string {
  return property.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
}

describe("tree marks", () => {
  it("are the same markup from the server and from the page script", () => {
    for (const counts of [
      { errors: 1, warnings: 0 },
      { errors: 0, warnings: 1 },
      { errors: 2, warnings: 3 },
    ]) {
      expect(clientHtml(client.findingsBadge(counts))).toBe(
        serverHtml(server.findingsBadge(counts)),
      );
    }
    for (const compare of COMPARE_MODES) {
      for (const file of [
        { status: "A" as const, review: null },
        { status: "M" as const, review: null },
        { status: "D" as const, review: null },
        { status: "R" as const, oldPath: "old/name.md", review: null },
      ]) {
        expect(clientHtml(client.changeLetter(file, compare))).toBe(
          serverHtml(server.changeLetter(file, compare)),
        );
      }
    }
    for (const status of ["unreviewed", "changed", "reviewed", null] as const) {
      expect(clientHtml(client.reviewDot(status)), String(status)).toBe(
        serverHtml(server.reviewDot(status)),
      );
    }
    for (const compare of COMPARE_MODES) {
      for (const [changed, review] of [
        [0, null],
        [3, null],
        [1, null],
        [3, { left: 2, total: 3 }],
        [1, { left: 0, total: 1 }],
      ] as const) {
        expect(clientHtml(client.changesCount(changed, review, compare))).toBe(
          serverHtml(
            server.changesCount({ compare, files: new Map(), changed, review }),
          ),
        );
      }
    }
    // Spot-checked as written, so the comparisons above cannot pass on two empty strings, and so a
    // tooltip names the comparison it counts.
    expect(serverHtml(server.findingsBadge({ errors: 1, warnings: 2 }))).toBe(
      '<span class="tree-badge tree-badge-error" title="1 error, 2 warnings">3</span>',
    );
    expect(
      serverHtml(
        server.changeLetter(
          { status: "R", oldPath: "old.md", review: null },
          "uncommitted",
        ),
      ),
    ).toBe(
      '<span class="tree-change tree-change-R" title="Renamed since the last commit, from old.md">R</span>',
    );
    expect(
      serverHtml(
        server.changesCount({
          compare: "commits",
          files: new Map(),
          changed: 3,
          review: { left: 2, total: 3 },
        }),
      ),
    ).toBe(
      '<span class="segment-count" title="2 of 3 documents changed in this branch&#x27;s commits left to review">2/3</span>',
    );
  });

  it("are current only where the page will be told when they change", async () => {
    const review = {
      mode: "branch",
      documents: [
        { path: "docs/a.md", status: "M" },
        { path: "b.md", status: "R", oldPath: "old.md" },
      ],
    } as unknown as Review;
    const pending = new Diagnostics();
    const early = await server.treeMarksOf({
      diagnostics: pending,
      review: undefined,
      branch: undefined,
      reviewStore: undefined,
      watch: true,
    });
    expect(early).toEqual({
      findings: undefined,
      changes: undefined,
      current: [],
    });

    const linted = new Diagnostics();
    linted.update({
      messages: [
        {
          ruleId: "REF-001",
          severity: "error",
          message: "broken",
          filePath: "docs/a.md",
          line: 3,
        },
      ],
    } as unknown as LintResult);
    const watched = await server.treeMarksOf({
      diagnostics: linted,
      review,
      branch: review,
      reviewStore: undefined,
      watch: true,
    });
    expect(watched.current).toEqual(["findings", "changes"]);
    expect(watched.findings).toEqual({
      "docs/a.md": { errors: 1, warnings: 0 },
    });
    expect(watched.changes).toStrictEqual({
      compare: "branch",
      files: new Map([
        ["docs/a.md", { status: "M", review: null }],
        ["b.md", { status: "R", oldPath: "old.md", review: null }],
      ]),
      changed: 2,
      review: null,
    });
    // Without a watcher nothing says when a commit moves the review, so the page asks once.
    const unwatched = await server.treeMarksOf({
      diagnostics: linted,
      review,
      branch: review,
      reviewStore: undefined,
      watch: false,
    });
    expect(unwatched.current).toEqual(["findings"]);
    expect(unwatched.changes).toEqual(watched.changes);
  });

  it("flag each marked file and every folder above it, and put the marks in the script's order", () => {
    const marks: server.TreeMarks = {
      findings: { "docs/deep/a.md": { errors: 0, warnings: 2 } },
      changes: {
        compare: "branch",
        files: new Map([
          ["docs/deep/a.md", { status: "M", review: "changed" }],
          ["docs/b.md", { status: "A", review: "reviewed" }],
        ]),
        changed: 2,
        review: { left: 1, total: 2 },
      },
      current: ["findings", "changes"],
    };
    const html = toHtml(
      renderTree(["docs/deep/a.md", "docs/b.md", "c.md"], "docs/b.md", marks),
    );
    expect(html).toContain(
      '<li data-findings="" data-changed="" data-unreviewed=""><details open data-folder="docs">',
    );
    expect(html).toContain(
      '<li data-findings="" data-changed="" data-unreviewed=""><details data-folder="docs/deep">',
    );
    expect(html).toContain(
      '<li data-findings="" data-changed="" data-unreviewed=""><a href="/doc/docs/deep/a.md" title="docs/deep/a.md"><span class="tree-name">a.md</span><span class="tree-change tree-change-M" title="Modified in this branch">M</span><span class="tree-review-dot tree-review-changed" role="img" aria-label="Changed since your review" title="Changed since your review"></span><span class="tree-badge" title="2 warnings">2</span></a></li>',
    );
    // Reviewed: changed, but nothing left to do.
    expect(html).toContain(
      '<li data-changed=""><a href="/doc/docs/b.md" title="docs/b.md" aria-current="page"><span class="tree-name">b.md</span><span class="tree-change tree-change-A" title="Added in this branch">A</span></a></li>',
    );
    expect(html).toContain(
      '<li><a href="/doc/c.md" title="c.md"><span class="tree-name">c.md</span></a></li>',
    );
  });

  // The review lists and counts the documents the branch deleted, and a tree drawn from the files on
  // disk alone had no row for them: a reviewer working down the tree never met a deletion, and the
  // changed-files switch opened a folder that seemed to hold nothing changed.
  it("keep a row for each document the branch deleted, where it was", () => {
    const marks: server.TreeMarks = {
      findings: { "docs/a.md": { errors: 1, warnings: 0 } },
      changes: {
        compare: "branch",
        files: new Map([
          ["docs/b.md", { status: "D", review: "unreviewed" }],
          ["gone/only.md", { status: "D", review: "reviewed" }],
          [
            "docs/new.md",
            { status: "R", oldPath: "docs/old.md", review: null },
          ],
        ]),
        changed: 3,
        review: { left: 1, total: 3 },
      },
      current: ["findings", "changes"],
    };
    const html = toHtml(
      renderTree(["docs/a.md", "docs/c.md", "docs/new.md"], "docs/a.md", marks),
    );

    // Among the files on disk in code-point order, struck through by the stylesheet, leading to its
    // card on the Changes page of the whole branch, with its path apart for the page script.
    const deleted =
      '<li data-changed="" data-unreviewed=""><a class="tree-deleted" href="/changes?compare=branch#change.docs%2Fb.md" title="docs/b.md" data-path="docs/b.md"><span class="tree-name">b.md</span><span class="tree-change tree-change-D" title="Deleted in this branch">D</span><span class="tree-review-dot tree-review-unreviewed" role="img" aria-label="Not reviewed yet" title="Not reviewed yet"></span></a></li>';
    expect(html).toContain(deleted);
    const order = ["/doc/docs/a.md", "docs%2Fb.md", "/doc/docs/c.md"].map(
      (href) => html.indexOf(href),
    );
    expect(order.every((at) => at >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));

    // A folder the branch emptied is drawn, after the folders on disk, with its flags; a deleted
    // document has no findings to count, so the findings switch hides it.
    expect(html).toContain(
      '<li data-changed=""><details data-folder="gone"><summary title="gone"><span class="tree-name">gone</span></summary><ul class="tree"><li data-changed=""><a class="tree-deleted" href="/changes?compare=branch#change.gone%2Fonly.md" title="gone/only.md" data-path="gone/only.md"><span class="tree-name">only.md</span><span class="tree-change tree-change-D" title="Deleted in this branch">D</span></a></li></ul></details></li>',
    );
    expect(html.indexOf('data-folder="docs"')).toBeLessThan(
      html.indexOf('data-folder="gone"'),
    );
    expect(html).not.toMatch(/data-findings=""[^>]*><a class="tree-deleted"/);

    // A renamed document is one change, shown at the path it has now; the path it had is named only
    // by its letter's tooltip.
    expect(html).not.toContain('title="docs/old.md"');
    expect(html).toContain('title="Renamed in this branch, from docs/old.md"');
    expect(html.match(/class="tree-deleted"/g)).toHaveLength(2);
  });

  // The tree marks the comparison the page shows. Its letters said "in this branch" whatever was
  // compared, and a deleted document's row opened the whole branch's list while the tree counted the
  // uncommitted work's - a list in which a deletion already committed has no card.
  it("name the comparison they mark, and lead a deleted row to that comparison's list", () => {
    const marks: server.TreeMarks = {
      findings: undefined,
      changes: {
        compare: "uncommitted",
        files: new Map([
          ["a.md", { status: "M", review: null }],
          ["gone.md", { status: "D", review: null }],
        ]),
        changed: 2,
        review: null,
      },
      current: ["changes"],
    };
    const html = toHtml(renderTree(["a.md"], undefined, marks));
    expect(html).toContain(
      '<span class="tree-change tree-change-M" title="Modified since the last commit">M</span>',
    );
    expect(html).toContain(
      '<a class="tree-deleted" href="/changes?compare=uncommitted#change.gone.md" title="gone.md" data-path="gone.md">',
    );
    expect(html).not.toContain("in this branch");
  });

  it("draw no deleted row for a path that is a document again", () => {
    const marks: server.TreeMarks = {
      findings: undefined,
      changes: {
        compare: "branch",
        files: new Map([["a.md", { status: "D", review: null }]]),
        changed: 1,
        review: null,
      },
      current: ["changes"],
    };
    const html = toHtml(renderTree(["a.md"], undefined, marks));
    expect(html).not.toContain("tree-deleted");
    expect(html.match(/<li/g)).toHaveLength(1);
  });

  // The page script cannot add a row the server did not draw, so it reloads when the deletions the
  // review lists are not the rows the tree shows - in either direction, and whatever the order.
  it("tell the page script when the tree's deleted rows are not the review's deletions", () => {
    const review = [
      { path: "a.md", status: "D" as const },
      { path: "b.md", status: "M" as const },
      { path: "c.md", status: "D" as const },
    ];
    expect(client.showsDeletions(["c.md", "a.md"], review)).toBe(true);
    expect(client.showsDeletions(["a.md"], review)).toBe(false);
    expect(client.showsDeletions(["a.md", "c.md", "b.md"], review)).toBe(false);
    expect(client.showsDeletions(["a.md", "d.md"], review)).toBe(false);
    expect(client.showsDeletions([], [])).toBe(true);
    expect(client.showsDeletions(["a.md"], [])).toBe(false);
  });
});
