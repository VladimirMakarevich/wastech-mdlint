import type { Element } from "hast";
import { h } from "hastscript";

import { compareStrings } from "@wastech-mdlint/core";

import { deletedDocumentHref } from "./change-banner.js";
import type { CompareMode } from "./changes.js";
import { documentHref } from "./render-document.js";
import {
  type ChangedFile,
  changeLetter,
  findingsBadge,
  reviewDot,
  type TreeMarks,
} from "./tree-marks.js";

// The document tree every page carries, with the marks beside its files.
//
// Besides the documents on disk it has a row for each document the page's comparison deleted, at the
// path it had, among the files that were its neighbours. The review lists and counts those documents like
// every other change, so a tree that showed only the files on disk listed fewer changes than the
// review it marks, and a reviewer working down the tree never met the deletions. Their folders are
// drawn even where nothing else is left in them, for the same reason.

type TreeFile = {
  path: string;
  // Set for a document the branch deleted: it has no page, and leads to its card on the Changes page.
  deleted?: ChangedFile;
};

type DirectoryNode = {
  name: string;
  path: string;
  directories: Map<string, DirectoryNode>;
  files: TreeFile[];
};

// What the tree is drawn with: the page's own document, which it opens the folders toward, and each
// file's marks. The flags name every file that has findings, changed, or is left to review, and every
// folder on the way to one: the tree's switches show only those rows, and open those folders.
type TreeContext = {
  currentPath: string | undefined;
  marks: TreeMarks | undefined;
  // The comparison the marks describe; a deleted document's row leads to its card in that list.
  compare: CompareMode;
  findings: ReadonlySet<string>;
  changed: ReadonlySet<string>;
  unreviewed: ReadonlySet<string>;
};

export function renderTree(
  paths: readonly string[],
  currentPath: string | undefined,
  marks: TreeMarks | undefined,
): Element {
  const root: DirectoryNode = {
    name: "",
    path: "",
    directories: new Map(),
    files: [],
  };
  for (const relPath of paths) {
    place(root, { path: relPath });
  }
  const changes = [...(marks?.changes?.files ?? [])];
  const onDisk = new Set(paths);
  for (const [relPath, file] of changes) {
    // A path that is a document again has its own row. The review is dropped as soon as the work
    // tree changes, but a page drawn between the corpus taking a restored file in and that moment
    // would otherwise list the file twice.
    if (file.status === "D" && !onDisk.has(relPath)) {
      place(root, { path: relPath, deleted: file });
    }
  }
  return renderDirectory(root, {
    currentPath,
    marks,
    compare: marks?.changes?.compare ?? "branch",
    findings: withFolders(Object.keys(marks?.findings ?? {})),
    changed: withFolders(changes.map(([relPath]) => relPath)),
    unreviewed: withFolders(
      changes.flatMap(([relPath, file]) =>
        file.review === "unreviewed" || file.review === "changed"
          ? [relPath]
          : [],
      ),
    ),
  });
}

function place(root: DirectoryNode, file: TreeFile): void {
  let directory = root;
  for (const segment of file.path.split("/").slice(0, -1)) {
    directory = childDirectory(directory, segment);
  }
  directory.files.push(file);
}

function childDirectory(directory: DirectoryNode, segment: string) {
  let child = directory.directories.get(segment);
  if (child === undefined) {
    child = {
      name: segment,
      path: directory.path === "" ? segment : `${directory.path}/${segment}`,
      directories: new Map(),
      files: [],
    };
    directory.directories.set(segment, child);
  }
  return child;
}

// The paths and every folder that holds one of them.
function withFolders(paths: readonly string[]): Set<string> {
  const all = new Set<string>();
  for (const relPath of paths) {
    all.add(relPath);
    const segments = relPath.split("/");
    for (let end = 1; end < segments.length; end += 1) {
      all.add(segments.slice(0, end).join("/"));
    }
  }
  return all;
}

// The same attributes the page script sets when it redraws the marks.
function flagsOf(relPath: string, tree: TreeContext) {
  return {
    dataFindings: tree.findings.has(relPath) ? "" : undefined,
    dataChanged: tree.changed.has(relPath) ? "" : undefined,
    dataUnreviewed: tree.unreviewed.has(relPath) ? "" : undefined,
  };
}

// Folders before files, each in code-point order, the way an editor's file tree reads; a deleted
// document sorts with the files on disk, so it shows where it was. Only the folders on the way to the
// current document start open: a few hundred documents fully expanded bury the one being read.
function renderDirectory(directory: DirectoryNode, tree: TreeContext): Element {
  const directories = [...directory.directories.values()].sort((a, b) =>
    compareStrings(a.name, b.name),
  );
  const files = [...directory.files].sort((a, b) =>
    compareStrings(a.path, b.path),
  );
  return h("ul.tree", [
    ...directories.map((child) =>
      h("li", flagsOf(child.path, tree), [
        h(
          "details",
          {
            open: tree.currentPath?.startsWith(`${child.path}/`) === true,
            // The name the tree-state script keeps an open folder under from page to page.
            dataFolder: child.path,
          },
          [
            // Names longer than the tree is wide end in an ellipsis; the full path is the tooltip.
            h("summary", { title: child.path }, [
              h("span.tree-name", child.name),
            ]),
            renderDirectory(child, tree),
          ],
        ),
      ]),
    ),
    ...files.map((file) =>
      h("li", flagsOf(file.path, tree), [
        file.deleted === undefined
          ? fileLink(file.path, tree)
          : deletedLink(file.path, file.deleted, tree.compare),
      ]),
    ),
  ]);
}

// A file's row: its name, then the comparison's letter and the review dot, then its findings, in the
// order the page script puts them in when it redraws them.
function fileLink(file: string, tree: TreeContext): Element {
  const changes = tree.marks?.changes;
  const changed = changes?.files.get(file);
  const findings = tree.marks?.findings;
  // Own keys only: the counts are a plain object keyed by path.
  const counts =
    findings !== undefined && Object.hasOwn(findings, file)
      ? findings[file]
      : undefined;
  return h(
    "a",
    {
      href: documentHref(file),
      title: file,
      ariaCurrent: file === tree.currentPath ? "page" : undefined,
    },
    [
      h("span.tree-name", file.split("/").pop() ?? file),
      changed === undefined || changes === undefined
        ? undefined
        : changeLetter(changed, changes.compare),
      changed === undefined ? undefined : reviewDot(changed.review),
      counts === undefined ? undefined : findingsBadge(counts),
    ],
  );
}

// A deleted document's row: its name, struck through by the stylesheet, its letter and its review
// dot, but never a findings count, as the linter no longer reads it. Its path is carried apart from
// the link, which names the Changes page rather than the document, so the page script can redraw its
// marks and tell which deletions the tree already shows.
function deletedLink(
  file: string,
  changed: ChangedFile,
  compare: CompareMode,
): Element {
  return h(
    "a.tree-deleted",
    { href: deletedDocumentHref(file, compare), title: file, dataPath: file },
    [
      h("span.tree-name", file.split("/").pop() ?? file),
      changeLetter(changed, compare),
      reviewDot(changed.review),
    ],
  );
}
