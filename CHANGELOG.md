# Changelog

All notable changes to this project are documented here. The packages - `@wastech-mdlint/core`, `@wastech-mdlint/cli`, `@wastech-mdlint/mcp-server` and, from 0.4.0, `@wastech-mdlint/viewer` - are published together at one version from a single `vX.Y.Z` tag, and the Agent Skills are tagged with them, so one entry below describes all of them.

This project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.8.0]

### Added

- `writeFileAtomic` in `@wastech-mdlint/core` takes an optional `commitIf`, asked once the temp file is written and right before the rename that commits it; when it answers `false` the temp is discarded, the target is left as it was, and the call returns `false`. It lets a caller whose right to write can lapse during a slow write - another process taking over its lock - make its last check after the slow part. Without it the call behaves as before and returns `true`.
- The viewer's `/api/dashboard` takes `compare` (`branch`, `commits` or `uncommitted`), the comparison its change column and changed filter describe. Without it the answer is about the whole branch, as before.

### Changed

- **Compare** in the viewer is one switch for every page. **Branch**, **Commits only** and **Uncommitted** sit above the document tree, and everything that shows changes follows the choice: the tree's letters, dots, filters and deleted rows, the header's **Changes** count and its link, the Changes page, the line above a changed document, the dashboard's change column and filter, and the graph's **Show the changes**. Picking one opens the same page on that comparison with the rest of its address kept, and the choice is remembered for the repository as before; an address that names `compare` still shows what it names. The Changes page and the line above a document no longer have a switch of their own. On **Commits only** a document's page says that it shows the whole branch, since it renders the file on disk.
- The folder the viewer's graph and dashboard narrow to is one choice, and so are the tree's **Only changed files**, the dashboard's changed filter and the graph's **Show the changes**. Both are remembered for the repository beside **Compare**, whatever port the viewer starts on. `/graph` and `/dashboard` opened from the header, or any address that names none of their filters, lead to the address that names the remembered ones (such as `/dashboard?folder=docs&changed=1`), so a reload, Back or a copied link keeps the selection; an address that names any filter or sort shows exactly that. The tree's switch was kept in the browser before and is off until it is turned on again.
- In the viewer's **Aa** panel, the text, layout, margin and code settings apply only on pages that show a document's text: a document, a linked file shown as text, and the Changes page. The graph, the dashboard, the config page, search and folder listings keep their own layout. The accent color and the interface fonts still apply to every page.
- After a fetch that moves only the base branch, viewer pages on **Uncommitted** no longer reload, as their comparison did not change. The dashboard redraws its rows when its comparison moves instead of reloading.

### Fixed

- A review mark is no longer lost when two viewers of one clone save marks while one of them is stalled. A viewer whose write outlived the 10-second stale age - suspended, its clock stepped, or one slow file - had its lock taken over by another, then went on to save an index read before the other's, dropping the other's mark, and removed the other's lock, letting a third viewer in. Each lock now holds a token of the write that made it, checked once the index is written and right before it replaces the old one: a write whose lock was taken over saves nothing and asks the reader to try again, and removes only a lock that is still its own. A lock that cannot be read back for a moment, as when a virus scanner holds it, is read again rather than taken for another viewer's. Two viewers taking over the same stale lock no longer remove each other's new lock. The lock is kept fresh on a timer through the whole write, a single slow file included, for at most a minute, so a write that hangs no longer blocks every other viewer's marks.
- An unsaved config change set aside because the file changed on disk is no longer replaced when the change made after it is set aside too. The config page keeps every change set aside, newest first, each in a row of its own that a screen reader names, with its own **Apply** and **Discard** - and **Copy** and **Download** where it has a whole text - until the reader applies or discards it. Discarding one keeps keyboard focus in the notice.
- On **Uncommitted** or **Commits only**, the viewer's tree and header no longer describe the whole branch: the header could count 25 changed documents while the Changes page it opened listed 2, and a document marked **M** in the tree could say it had no uncommitted changes.
- **Open in the full graph** in the viewer opens the graph with the changes its small graph marks.
- Blame in the viewer stays on through the switches above a changed document, and stays visible while the display settings hide source line numbers.

### Security

- The repository's lockfile moves `hono` to 4.13.28, past a low-severity advisory ([GHSA-fchq-xxfc-3c5m](https://github.com/advisories/GHSA-fchq-xxfc-3c5m)). It arrives through `@modelcontextprotocol/sdk` and is loaded only by its HTTP transport, which the stdio-only MCP server does not use, and a fresh install of the published packages already resolves the fixed version.

## [0.7.1]

### Added

- The viewer's document tree keeps a row for every document the branch deleted, at the path it had and in its folder even when the branch emptied it: its name struck through beside a **D**, leading to its card on the Changes page, with the review dot while it is left to review. Before, the tree showed only the documents on disk, so it listed fewer changes than the review counted, and a reviewer working down the tree never met a deletion. The rows show under **Only changed files** and **Only files left to review**, and **Only files with findings** hides them, as a deleted document has none. A renamed document still shows once, at its new path. An open page reloads when the branch's deletions change without the files on disk changing, as after a commit or a fetch moves the comparison, since the rows themselves are drawn by the server.

## [0.7.0]

### Added

- The viewer's Changes page has a **Mark all reviewed** button beside **Reset review**: one click, after a confirmation, marks every changed document the page lists reviewed, each at the version the page shows and its sections with it, so a branch that touches many files - a rename sweep, a generated-docs refresh, a formatting pass - no longer takes a click per card. A document already reviewed as it is keeps its marks as they were. If any listed document changed since the page was drawn, nothing is marked and the page asks for a reload, as a single mark does. It is one write and one update to every open page, sent as `POST /api/review/mark-all` with the same body as a reset, and the button is greyed out once nothing is left to review.

### Changed

- A review mark saved on one page or tab now shows on every other open Changes page and changed document's page without a reload: their **Viewed** boxes, the cards' statuses and the review count follow it, for each document still at the version that page shows. Before, only the header's count and the tree's dots followed a mark made elsewhere.

### Fixed

- **Reset review** works on a branch that changed thousands of documents. The request lists every document the page shows, and one naming more than about 2,000 was refused as too large; a request listing the page's documents - a reset or **Mark all reviewed** - may now carry up to 4 MiB, while a single mark keeps its smaller limit.

## [0.6.2]

### Added

- In `@wastech-mdlint/core`, `GitRepository.ignoredDirectories()` lists the directories under the host root that git ignores whole - a pattern in a `.gitignore`, `.git/info/exclude` or the user's excludes file names the directory or one above it, and it holds no tracked file - from one `git ls-files` checked by one `git check-ignore`, for a host that watches the work tree and can leave them out. `GitRepository.ignoresDirectories(paths)` answers whether a pattern names each of the given directories, including ones that are not there.

### Changed

- The viewer's watch spends no inotify watch on a directory that git ignores whole and the corpus never reaches - build output, IDE caches, worktrees checked out inside the repository such as Claude Code's under `.claude/worktrees/`. In one repository that took the watch from about 4,000 directories to about 700, enough to start beside an editor that had spent most of the limit. A directory holding a tracked file or the viewer's config is always watched. The set is worked out again after a directory is created or removed, a `.gitignore` or the config is edited, or git's index or `.git/info/exclude` changes; a directory you stop ignoring is read again as the watch reaches it, and one a clean build deletes stays skipped while git still ignores it. A watch lost to the limit is tried again when the set changes; otherwise the terminal now says the viewer needs a restart once the limit is raised.

### Fixed

- The viewer reads again, once its watch has started, every document and every file `git status` lists. An edit saved while the corpus was loading was never reported before, and its page showed the text read at startup until the next save.
- A viewer that fails to start after it has begun watching, such as on a `--port` already taken, now closes its watches. Before, the open recursive watch kept the process alive and held its inotify watches.

## [0.6.1]

### Added

- In `@wastech-mdlint/core`, `GitRepository.workTreeChanges()` lists what the work tree changed against `HEAD` - the entries `changedPaths(head, { worktree: true })` adds for the work tree, from one `git status` - for a host that asks git on a timer rather than watching the files.

### Fixed

- The viewer keeps its Changes current when it cannot watch the repository. On Linux a recursive watch takes one inotify watch per directory from a per-user limit (`fs.inotify.max_user_watches`) that editors watching the same files share. Once that ran out, the watch failed at startup with `ENOSPC` and the terminal said so in one line. Until a restart, the Changes page, the tree's change marks and a document's **Branch** and **Uncommitted** comparisons then kept showing the repository as it was when the viewer started, so a document edited afterwards never appeared. The viewer now spends no watch on the directories inside `node_modules` and `.git`, on a Node whose `fs.watch` takes the `ignore` option. When the watch still fails, at start or later, the viewer asks `git status` every two seconds instead, so pages and the Changes section keep up within that, except for files git ignores. The terminal says why the watch failed and, for `ENOSPC`, which limit to raise.

## [0.6.0]

### Added

- A changed document's page in the viewer can show only the uncommitted work. The line above its text gains a **Compare** switch, **Branch** or **Uncommitted** (`?compare=uncommitted`); the second marks on the text, in the source diff and in the outline only what is not committed yet (`Modified since the last commit · +1 −1`), and on a document whose changes are all committed says `No uncommitted changes` and marks nothing. A document opened from the Changes page's **Uncommitted** list now opens on that comparison; before, every document page showed the whole branch. **Commits only** stays on the Changes page: the page renders the file on disk, and a comparison ending at the last commit would mark lines that are no longer the ones shown, so a document opened from that list still shows the whole branch and keeps the list in its links.
- The viewer remembers the last choice made on each switch - **Compare**, **From** and **Show** above a document, **Compare** and **From** on the Changes page - so a document picked in the tree opens as the last one was left rather than back at the defaults, and the Changes page opens on the last comparison. They are kept in a cookie named after the repository, which the server reads wherever an address names none, so they follow the repository whatever port the viewer starts on. A choice is remembered when its switch is clicked; an address that names a choice, such as a shared link, still shows what it names without changing what is remembered.

### Changed

- The line above a changed document stands on two rows a step apart: what changed, with the **Viewed** box and the link to the Changes page, then the switches, each with a caption - **Compare**, **From** and **Show**. On one wrapping row the switches broke wherever the width ran out, a different place on every document, and nothing said which switch did what.
- Every link the Changes page and a changed document's page draw to themselves, to a document from their switches and back to the Changes page names all their choices, the defaults too (`?diff=rendered&since=base&compare=branch`), since an address without one now means the reader's last choice; once such a page has opened, its script writes the choices it shows into its own address, so a reload and `n` / `p` keep them when another tab changes the remembered ones.
- The viewer's baseline switch is called **From** on the Changes page too, where it was **Compare with**, and the switches' accessible names are their captions.
- The small graph beside a document shown on **Uncommitted** marks only the uncommitted work's changes, and `/api/neighbors` and `/api/graph` take `compare=uncommitted` beside `changes=1`. A section marked from a document's outline names the comparison its page made the marks from (`compare`), as a whole document's mark does, and a request without it is refused.
- `n` and `p` from a document the list leaves out - one with no uncommitted changes, opened on that comparison - open the list's first and last document left to review.
- **From** (**Base branch** or **Last commit** / **My last review**) is shown above every changed document while review marks are on, not only once the document has been reviewed, so the line keeps its shape from one document to the next. Until the document is marked, **My last review** is faded, says why and cannot be picked; checking **Viewed** makes it available at once.
- The viewer's comparison switches draw their choices as wide as each other, on the Changes page as above a document.

## [0.5.0]

Breaking for code that builds a `GitBase` itself: it gains a required `source` - see Changed.

### Added

- The config can name the branch changes are compared with: `"git": { "base": "origin/develop" }`. It applies wherever a run names none - the viewer's Changes page, and `lint --since` / `impact --since` given no ref. Without it the base is still guessed (the branch `origin/HEAD` names, then `main`, then `master`), which is wrong wherever work starts from another branch. A ref named for the run - the viewer's `--base`, `--since <ref>`, the MCP `since` - still wins. A `git.base` that names nothing, or shares no history with `HEAD`, is reported as the config's, never replaced by the guess; one starting with `-` is refused when the config loads.
- `lint --since` and `impact --since` take the ref as optional. Given alone, they compare with `git.base`, else the detected base branch.
- The viewer's Changes page can compare only the uncommitted work: its switch reads **Branch**, **Commits only** and **Uncommitted** (`?compare=uncommitted`), the last comparing the files on disk with the last commit - what `git status` lists, untracked files included - with the findings and budget changes those edits alone make, the same answer as `lint --since HEAD`. The header's count, the tree's letters and a document's page still show the whole branch, and a document opened from the Changes page keeps the comparison, so its link back and `n` / `p` follow the same list.
- A click on an image in a viewer document, or `Enter` on it, shows it enlarged over the page, fitted to the window. The wheel or a trackpad pinch zooms about the pointer, a click toggles between fitting and natural size, dragging or the arrow keys move a zoomed image, `+`, `-` and `0` zoom in, out and back to fit, and `Escape`, the close button or a click beside it closes it. An image inside a link still opens its link.

### Changed

- Every comparison says where its base came from. The `since` object `lint --since`, `impact --since` and the MCP `lint-files` and `impact-analysis` return gains `source` - `given`, `config` or `detected` - and the text report's first line names a configured or guessed base (`since develop (git.base, merge-base 1a2b3c4): …`). The viewer's Changes page says it in its summary line, and `/api/changes` carries it as `base.source`.
- In `@wastech-mdlint/core`, `GitRepository.resolveBase` takes its names as `{ given, configured }`, and the `GitBase` it returns has a required `source`. Every `GitBase` comes from `resolveBase`; code that built one by hand to pass to `mergeBase` or `revisionKey` has to add it.
- The viewer asks for the commits-only comparison as `?compare=commits`; `?worktree=0` still opens it, so older links keep working. `/api/changes` names its comparison as `compare`, `/api/changes/diff` takes the same parameter, and a review mark is sent with `compare` in place of the `worktree` boolean, which is refused. With review marks, **Base branch** reads **Last commit** on the uncommitted comparison.
- CLI messages, `init`'s prompts and summary, and the files `init` and `compile` write use an ASCII hyphen where they had an em dash, as does the documentation.

### Fixed

- Comparing with `HEAD` before the first commit says `HEAD has no commits yet.` rather than suggesting a fetch, and says so only when `HEAD`'s branch really has no commits, not when `HEAD` names a commit git cannot read.
- The viewer's tree keeps its switches together: the "No file has findings." line no longer lands between them and pushes **Only changed files** and **Only files left to review** down.

## [0.4.1]

### Fixed

- The viewer no longer leaves a page stale after a navigation that ends with the page still standing. A change on disk that arrives while a click is taking the reader to another page still does not reload the page they are leaving, but the reload is now kept instead of dropped: if the navigation is stopped with Esc, answered with a file to save, or the page is brought back with the back button, the page reloads then.
- The viewer's link graph, when a save changes its links, reloads through the same path as every other page: it no longer replaces a navigation the reader started, and it keeps the scroll position.

### Security

- The repository's lockfile moves `hono` to 4.13.16 and `@hono/node-server` to 2.1.6, past their moderate advisories. They arrive through `@modelcontextprotocol/sdk` and are loaded only by its HTTP transport, which the stdio-only MCP server does not use, and a fresh install of the published packages already resolved the fixed versions.

## [0.4.0]

Breaking for code calling `getContextSlice` with a depth or an ID convention, and for an MCP client generated from the `impact-analysis` `outputSchema`, in which `file` is now optional - see Added and Changed.

### Added

- `@wastech-mdlint/viewer` is published for the first time, as an experimental package at the same version as the others. `npx @wastech-mdlint/viewer [path]` serves the repository's linted Markdown on `127.0.0.1`: rendered pages with Mermaid diagrams, ECharts charts and highlighted code, backlinks and a link graph, search, the linter's findings with prompts to fix them, a dashboard, a review of what the current branch changed, and a config editor with a preview of its findings. Its README lists every option and its security boundary.
- `lint --since <ref>` reports only the findings the work tree adds since where it left a branch, tag or commit, so CI can fail on what a branch adds while old findings are paid down. The work tree - uncommitted and untracked files included - is compared with the merge-base of `HEAD` and `<ref>`, as a pull request is, so commits that landed on `<ref>` afterwards do not count. The base is linted as the merge-base held every changed corpus document, with the config the merge-base held, and a finding moved by an edit above it, or surviving an edit to its own line, is the same finding, not a new one. Added findings are reported on unchanged documents too, such as an anchor a renamed heading broke, and `--fail-on` gates on them alone. The text report opens with a line naming the comparison (`since main (merge-base 1a2b3c4): 3 changed documents, 1 finding removed`); `--format json` keeps its shape and adds a `since` object with `ref`, `base`, `mergeBase`, `head`, `changed` and `removed` (the findings the change removes). `--since` and `--fix` together exit `2`, since fixing rewrites the work tree the comparison reads.
- `impact --since <ref>` takes the place of `<file>`: the subject is every corpus document the work tree changed since that merge-base, and a document reached from several of them is listed once, at its shortest distance. The JSON record has `files` (the changed documents still in the corpus; a deleted one is left out, and the documents that linked to it show up as broken links in `lint --since`) where the one-file record has `file`, plus the same `since` object. Giving both a file and `--since`, or neither, exits `2`.
- The MCP `lint-files` and `impact-analysis` tools take the same `since` option and return the same payloads, built from the same core calls as the CLI. `impact-analysis` takes exactly one of `file` and `since`; its `outputSchema` makes `file` optional and adds `files` and `since`. The server still has six tools, all read-only.
- Comparing with a ref needs `git` 2.31 or later and a work tree with history back to the merge-base. Outside one, with a ref that names nothing, or in a shallow clone, the CLI exits `2` and the MCP tools answer `INVALID_INPUT`, each with git's remedy, rather than reporting a clean branch. Git runs only to read, from an argument list: it never writes under `.git`, and the repository's own fsmonitor hook, filter drivers, external diff and textconv programs are turned off, as is fetching a missing object in a partial clone, so a repository's config cannot make the linter start a program. Git is started by the absolute path found on `PATH`, never by a bare name, so a `git.exe` committed to a repository is not what runs on Windows.
- The `mdlint-impact` skill takes a whole change as its subject through `impact --since` or the tool's `since`, and the `mdlint-docs` skill checks that a split added no other finding with `lint --since <base> --format json --fail-on off`.
- Core exports what a long-running host needs to answer the same questions as the CLI without a second implementation:
  - **Linting a held corpus.** `lintContext` lints a corpus already loaded with `loadContext` and gives exactly what `lintFiles` gives for the same tree. `parseDocumentWithTree` returns the mdast tree of the same parse beside the `ParsedDocument`, which is why core now depends on `@types/mdast`.
  - **Measuring and resolving.** `measureDocument` returns a document's bytes, lines and tokens. `createScopeTester` tells whether a path is in the configured scope, and `resolveTargetCandidates` with `filePart`, `candidateEscapesRoot` and `parseLineFragment` resolves link targets as the rules do.
  - **Editing the config.** `parseConfiguration` validates config text without reading a file, and `editConfigText` applies edits to it, keeping comments and layout.
  - **Read-only git.** `openGitRepository` returns a `GitRepository` (base, merge-base, changed paths, blobs, file history, blame) or a typed `GitUnavailable` reason. `GitCommandError` and `MINIMUM_GIT_VERSION` are exported with it, and `findExecutable` finds a program on `PATH`'s rooted entries only, never in the working directory, for a host that starts one.
  - **The branch comparison.**
    - `reviewBranch`, `branchContext` and `analyzeSince` compare a branch with its base. `sinceLintResult`, `sinceImpact` and `renderSinceHeader` build the `--since` payloads, and `classifyChangeImpact` gives a whole change's blast radius.
    - `diffText` gives a line and word diff, with moved lines and `contextGaps`. `headChanges`, `changedSections`, `introductionChanged`, `baseLineMap` and `documentSections` place a diff on the current text.
    - `compareFindings`, `computeContextDelta`, `compareEdges` and `linksIntoChangedLines` compare findings, tokens and links. `rankByInfluence`, `eagerContextPaths`, `eagerContextBudgets` and `eagerContextTokens` order and size the eager agent context.
  - **Fix prompts.** `buildFindingPrompt` writes a prompt that asks an agent to answer a file's findings.

### Changed

- Breaking for code calling `@wastech-mdlint/core` directly: `getContextSlice(graph, documents, query, options)` takes the depth and the ID convention as one options object, `{ depth?, idRef? }`, instead of two trailing positional arguments, and the type is exported as `ContextSliceOptions`. `getContextSlice(graph, documents, "REQ-1", 3, idRef)` becomes `getContextSlice(graph, documents, "REQ-1", { depth: 3, idRef })`. The depth still defaults to `2`. The CLI `slice` command and the MCP `context-slice` tool are unchanged.

## [0.3.0]

Breaking for a config with a `custom` rule whose ID starts with `FM-` or spells a built-in rule's alias in uppercase, for one relying on `TBL-002` to report a row shorter than its header, for a file whose first line is a `---` horizontal rule, and for an inline directive naming an unknown rule category such as `REF_001`, which is now reported as an error - see Added and Fixed.

### Added

- Every built-in rule has a readable alias, such as `no-broken-anchors` for `REF-002`, accepted in any case wherever a rule ID is: a config entry's `rule`, the MCP `lint` tool's `rules`, and inline suppression directives, so `<!-- wastech-mdlint-disable-next-line no-broken-anchors -->` says what it silences. Findings, reports and written configs keep the canonical ID. Naming one rule by its ID in one entry and by its alias in another is a config error that names both entries; repeating one spelling stays valid. A `custom` rule ID can no longer be an alias in uppercase (`NO-BROKEN-ANCHORS`), since a directive resolves that token to the built-in rule in any case, leaving the custom rule ambiguous and unsuppressible by its own ID. `schema.json` accepts the alias as a rule's `rule` value, the README rule table and each rule page show the alias, and `init --on-existing merge` rewrites an existing alias entry to its ID.
- Inline suppression gains `disable-file`, `capture`/`restore` and rule categories. `wastech-mdlint-disable-file [IDs]` disables rules for the whole file wherever it is written - one at the end of a file covers every line above it - and is the only directive that reaches whole-file (line `0`) findings; a later `enable` still re-enables from its own line, and `restore` never undoes it. `wastech-mdlint-capture` saves the current state and `wastech-mdlint-restore` returns to it exactly, so an inserted block can change suppression without knowing its surroundings; pairs nest, and an unclosed `capture` is harmless. A built-in category such as `REF` can be written wherever a rule ID is accepted and means every rule in that family; custom rules are not a category. A directive that cannot mean what it says - an unknown category, a `restore` with no open `capture`, or IDs on `capture`/`restore` - is reported as an error finding with `ruleId` `DIRECTIVE` and a `helpUri` to the suppression guide, which no directive can suppress; it appears only when at least one rule runs, so a run with no rules stays clean. A dash-less token such as `REF_001`, which used to match nothing silently, is now reported as an unknown category. `InlineDirectiveKind` gains `disable-file`, `capture` and `restore`, and core exports `analyzeDirectives` and `DIRECTIVE_DIAGNOSTIC_RULE_ID`.
- `CTX-006` reports a fenced code block whose opening fence names no language, such as a bare ` ``` `: the language tells an agent whether a block is a command, a config or output. Both ` ``` ` and `~~~` fences are checked, inside blockquotes and list items too, and the finding sits at the opening fence; an info string made only of whitespace counts as no language, and indented code blocks are not reported because they cannot carry one. The optional `allowed` list also reports a fence whose language (the first word of the info string, not interpreted further) is not in it, compared ignoring letter case; a fence with no language is reported with the missing-language message either way, and an empty list or an entry with whitespace is rejected. Default severity `warning`; not fixable; `init` does not propose it. Parsed documents gain a `codeFences` field (language, opening-fence line and column) for fenced blocks only.
- `CTX-005` reports an image with no alt text, such as `![](diagram.png)` or `![ ](diagram.png)`: a model does not see the image, so its alt text is all of it that reaches the context. Alt text that is empty after trimming whitespace (Unicode spaces and line breaks included) is reported; punctuation-only or filename-like alt is not judged. Inline and reference images are judged alike, with a reference image's alt taken from its own brackets, and an image inside a link is judged too. Raw HTML `<img>` is not checked, and an undefined reference image is left to `REF-007`. Options are `files`/`exclude` only. Default severity `warning`; not fixable; `init` does not propose it. Parsed images gain an `alt` field holding the alt text as the parser decoded it (escapes and entities decoded, inline markup flattened to its text, whitespace kept); graph image edges are unchanged.
- `CTX-004` reports a link whose visible text does not describe its target, such as `[here](a.md)` or `[подробнее](a.md)`: an agent decides whether to follow a link from its text, and "here" carries nothing. Link text and phrases are compared after Unicode NFC normalisation, collapsing whitespace, trimming punctuation and symbols from both ends and lower-casing independently of the host locale, and the whole text must equal a phrase, so `[more about installation](a.md)` passes. The default list is English (`here`, `click here`, `click`, `link`, `this link`, `more`, `read more`, `learn more`, `this`, `this page`) and Russian (`здесь`, `тут`, `сюда`, `ссылка`, `по ссылке`, `эта ссылка`, `подробнее`, `читать далее`, `нажмите здесь`); `phrases` replaces it and `additionalPhrases` extends whichever list is in effect, and a phrase without a letter or digit is rejected. Only the link's own text is judged: autolinks and links whose text is the URL pass under the default list, since no default phrase is a URL, an image inside a link contributes no text (its alt text is not judged), inline code counts as text, and raw inline HTML is left out, so `[<em>here</em>](a.md)` is judged as `here` and `[click<br>here](a.md)` as `click here`. Default severity `warning`; not fixable. Parsed links gain a `visibleText` field, set when the label as a reader sees it (inline HTML left out, a hard line break or an inline `<br>` as whitespace) differs from `text`; `text` itself is unchanged.
- `REF-009` reports a link reference definition, such as `[old]: docs/legacy.md`, that no reference link or image in the same document uses. A definition renders nothing, so an unused one is invisible on the page and goes stale unnoticed. Labels match as CommonMark matches them (case-insensitive, whitespace collapsed); the `[//]: # (comment)` idiom is ignored through the `ignoredDefinitions` option (default `["//"]`). Default severity `warning`; `init` does not propose it. `--fix` deletes each unused definition with its lines and line ending, unless it sits inside a blockquote or list item or shares its line, in which case it is reported without `fixable`. Parsed documents gain a `referenceDefinitions` field (label, identifier, position, source offsets, whether it is top-level and whether it is referenced) a `textSpans` field (the source ranges of prose text, with the slug of the enclosing heading) and a `literalBrackets` field (the source offsets of `[` and `]` that render as plain text), and parsed inline links with a fragment carry a `fragmentRange` with the fragment's source offsets.
- `--fix` repairs two more rules. `REF-002` rewrites a fragment that differs from exactly one heading slug or HTML anchor of its target only by letter case to that anchor (`#Intro` → `#intro`); an ambiguous match, a reference-style link, or a fragment written with percent-encoding, escapes or entities is reported but not rewritten. `CTX-003` replaces a glossary alias with its canonical term in prose, and leaves it in code, link and definition targets, the label of a shortcut `[gql]` or collapsed `[gql][]` reference link, text between literal brackets, a word that could become an autolink, HTML, front matter, escaped text, and in headings of documents where a heading slug equals, ignoring case, the fragment of any link in the corpus; an alias or canonical term containing characters other than letters, digits, spaces and `.,'’-/+` (such as a `|` that would add a table column) is reported but not substituted, a run of text whose replacements together would contain an alias is left unchanged, and of overlapping aliases the one starting first wins, then the longer one at the same start. Each fixed finding is marked `fixable`, a fix touches only the bytes it replaces (CRLF files stay CRLF, and a byte order mark at the start of a file stays), and a second `--fix` run changes nothing. Project-scope rules can now contribute fixes: `--fix` hands each document to the rule's fix in turn, with the whole corpus beside it.
- `SEC-006` reports a paragraph made only of bold or italic text, such as `**Installation**`, standing in for a heading, which `section` options, `SEC-001`, `CTX-001` and `slice` cannot see. The semantics follow markdownlint MD036: only top-level paragraphs whose whole content is one bold or italic run of plain text on one line are reported, so emphasis inside a list item, blockquote or table cell, nested formatting, inline code or a link inside the run, and wrapped text are not. Text ending with a character from `punctuation` (default `.,;:!?` plus the full-width `。，；：！？`) is a sentence or lead-in and is not reported; `""` exempts nothing. Only trailing whitespace is ignored when finding the last character, so `**Note:&#32;**` still counts as a lead-in, while leading whitespace that a character reference such as `&#32;` decodes to is kept in the message and `data.text`, which report the text as the parser decoded it. A document opening with `**Title**` is also reported by `SEC-004`'s title check. Default severity `warning`; not fixable. Parsed documents gain an `emphasisParagraphs` field recording each such paragraph's text, kind and line.
- `SEC-005` reports a heading whose text repeats an earlier heading in the same document, at the repeat, naming the line of the first occurrence. Headings are compared by their rendered text exactly - inline formatting stripped, so `**Usage**` repeats `Usage`, but case-sensitive, matching what `section` options match - and empty headings are skipped. With `siblingsOnly` (default `false`) only headings with the same parent and the same depth are compared, so a changelog may repeat `### Added` under each release. Default severity `warning`; not fixable.
- `SEC-004` checks a document's outline: heading levels go deeper one at a time (`increment`), there is one top-level heading (`singleTitle`), and the document starts with a title (`title`) - the first block that renders is a heading at `level` (default `1`), or the front matter has the `titleKey` key (default `title`, any value, dot paths allowed). Each check can be turned off on its own. Front matter, HTML comments, inline-disable directives and link reference definitions are not counted as the first block; an HTML block with real markup is. A front matter title does not count toward `singleTitle`, and front matter that cannot be read is left to `FM-001` rather than reported again. Default severity `warning`; not fixable. Parsed documents gain a `firstBlock` field recording the type and line of the first block that renders.
- `FM-001` lets a repository pin the shape of its YAML front matter: `required` key paths, `allowed` value sets and `patterns`, each per document family through `files`/`exclude`. With no options it still reports front matter that is not valid YAML or not a mapping, since a broken block is invisible once rendered; such a block is always one finding, and its values are not checked. Values are read under YAML's failsafe schema, so every scalar stays a string - `1.10` is not the number `1.1` and `yes` is not a boolean - and checks compare against what YAML parsed rather than a coerced type. The parser never executes anything: tags, duplicate keys and multiple documents are invalid, `<<` is an ordinary key, and alias expansion is bounded. A document without front matter is reported only when `required` lists keys. The same checks are available to the `custom` rule as `frontmatterRequired`, `frontmatterInSet` and `frontmatterMatches` (target `frontmatter`), which report unreadable front matter instead of passing it. `FM` is now a reserved prefix, so a custom rule id starting `FM-` must be renamed. Parsed documents gain `frontmatter.parsed`, holding the parsed value or a structured error with its line. `@wastech-mdlint/core` now depends on `yaml`.
- `SEC-003` takes a `strict` option (default `false`) that checks a document's whole heading sequence against its template in one rule: every template heading present, in order, at the same depth, and no extra headings. Template headings whose text is exactly `?`, `*` or `+` are wildcards for one, zero-or-more and one-or-more headings at their depth or deeper, so a per-document `# ?` title or an open `## *` slot does not force every family member to share text. Each diverging document gets one finding at its first divergence, naming the expected and found headings, because once the outline breaks, which template heading later headings belong to is ambiguous. Without `strict` the rule's results are unchanged, and wildcards have no meaning there.
- `REF-002` takes two options. `ignoreCase` (default `false`) compares fragments with heading slugs and HTML anchors case-insensitively, so `#Demo` matches `# Demo`; the default stays case-sensitive because GitHub's fragment matching is. `ignoredPattern` is a regular expression, tested unanchored against the fragment without its `#`, whose matches are never reported; a pattern that does not compile is a config error naming `config.rules[i].options.ignoredPattern`.
- `TBL-007` reports a table row whose cell count differs from the header's, with both counts in the message and in `data` (`expected`, `actual`). Without it a malformed row went unreported: cells beyond the header vanish when the table renders, a short row renders blanks, and every other `TBL` rule checked the header-shaped table instead of what was written. Cells are counted the way GFM splits them, so `\|` never separates cells but an unescaped `|` inside backticks does - it splits the cell on GitHub too; escape it as `\|`. Default severity `error`; not fixable, because there is no safe way to choose which extra cell to drop. `init` proposes it wherever it proposes `TBL-002`.
- `REF-007` reports a reference-style link or image whose label has no definition, such as `[text][missing]` or `![alt][missing]` with no `[missing]: …` line. Without it such a reference went unreported: Markdown renders it as the literal brackets rather than a link, so no other rule ever saw it. Full (`[text][label]`) and collapsed (`[label][]`) references are reported; shortcut references (`[label]`) only with `includeShortcut: true`, because bracketed words in prose look the same. Labels match definitions case-insensitively, as CommonMark does; code, HTML, frontmatter, footnote calls (`[^1]`) and GitHub alert markers are never reported, while a full reference whose label merely starts with `^`, such as `[text][^missing]`, is not a footnote call and is reported. Default severity `error`; not fixable; `init` does not propose it. Parsed documents gain an `undefinedReferences` field recording each undefined label with its kind, form and position.
- `REF-008` reports a link or image with an empty target, such as `[text]()`, `[text](<>)` or `![alt]()`, a link whose target is a bare `#`, and reversed link syntax such as `(text)[https://example.com]` or `(text)[./a.md]`. Without it these went unreported: `REF-001`, `REF-002` and `REF-003` skip an empty target because there is nothing to resolve, and reversed syntax renders as literal text rather than a link. Reversed syntax is only reported when the bracket content looks like a link target (a URI scheme, a path, `www.` or a file extension), so `(see below)[1]` and `(see below) [1]` stay silent, and a parenthetical followed by a defined reference link is not reported. Code, HTML, frontmatter and escaped parentheses or brackets are never read. Default severity `error`; not fixable; `init` does not propose it. Parsed documents gain a `reversedLinks` field recording each reversed link with its text, target and position, and parsed images now carry a `column`.

### Changed

- The agent rule `init --with-agent-rule` writes and the `mdlint-docs` skill no longer forbid tightening a document that outgrows its `SIZE-001` or `LLM-001` budget. Compressing the wording now comes first and is allowed for as long as no meaning or quality is lost: repetition, restatement and filler go, while every fact, constraint, example, edge case and reason stays and the text stays as clear as it was. Only a document still over budget once compressing would start to cost meaning or quality is split - into finer-grained files when it covers several topics, or into a continuation file beside it when it is one topic that runs long. Content is still never cut to fit, and the table of who decides now covers compressing as well as splitting, so rewording an agent rule or a skill needs the user just as restructuring one does. `init` never overwrites an existing agent rule, so a page written by an earlier release keeps the old policy until it is edited, or deleted and written again.

### Fixed

- A regex `pattern` that is valid alone but does not compile with its `flags` (for example `\u{110000}` with `u`) is now a config error at `pattern` for `TBL-004` and the `columnMatches`, `contentNotMatch` and `frontmatterMatches` custom kinds. Before, the config loaded and the lint run then aborted.

- Skipping an existing config no longer ends `init`. The CI workflow and agent rule are still offered after a skip - prompted in an interactive run, and written under `--yes` when `--with-ci-workflow` or `--with-agent-rule` is passed, where both flags used to be ignored without a message. The config and its schema stay byte-unchanged and nothing is scanned. A requested workflow or agent rule that cannot be written after a skip exits `2`, as it does after a config write; a plain skip still prints the single skip line and exits `0`.

- `TBL-002` (and a custom `columnNotEmpty` assertion) no longer reports the cells missing from a row shorter than its header as empty cells, and `--fix` no longer writes `TODO` into them. The defect is the row, and reporting every padded cell as well raised several findings for one mistake while a `TODO` hid the short row instead of repairing it; `TBL-007` reports the row. A cell written empty is still reported. A config that enables `TBL-002` alone no longer flags short rows, so add `TBL-007` beside it.

- `REF-002` no longer reports anchors that GitHub renders correctly: a fragment naming an HTML anchor (`<a id="custom"></a>`, an `id` on any element, or `<a name="custom"></a>`), `#top`, and GitHub line fragments such as `#L5`, `#L10-L12` and `#L10C5-L12C3`. `#L`, `#Lx`, `#L0` and `#l5` are still reported. The context graph resolves fragments the same way, so a link to another file with one of these fragments now produces an `anchor` edge, which `graph`, `impact`, `slice`, `compile` and the graph rules (including cycle detection) can see where it was skipped before. `slice "#custom"` now also starts from the file declaring `<a id="custom">`. The rule's description is now "Link anchors match a heading or HTML anchor.", and its message reads `does not match any heading or HTML anchor`.

- A file that opens with YAML frontmatter - a `SKILL.md`, an agent file, a docs-site page - no longer gains a heading that does not exist. The block between the two `---` lines used to parse as a horizontal rule plus a heading made of the YAML text, so a file opening with `name: demo-skill` and `description: does a thing` had a heading whose slug was `name-demo-skilldescription-does-a-thing`, a link to that slug passed `REF-002`, and `SEC-*`, `CTX-001`, `slice`, `impact` and `compile` all treated it as real. Frontmatter is now recognised during parsing and kept out of the outline, so such a link is reported by `REF-002` as a broken anchor. Links, `@` imports and suppression directives written inside frontmatter are no longer picked up either. Size and token counts still include the frontmatter. A file whose first line is a `---` horizontal rule followed later by another `---` line is now read as frontmatter up to that line; use `***` or `___` for a horizontal rule on line 1.

## [0.2.2]

### Security

- `@wastech-mdlint/core` and `@wastech-mdlint/mcp-server` now require `zod` 4.6.6 or later. Earlier releases are affected by [GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5) (high severity: memory exhaustion while validating oversized constrained collections). The previous range, `^4`, already allowed the patched version, but a project whose lockfile resolved an older `zod` kept it through an upgrade of these packages and kept the `npm audit` finding.

### Fixed

- A malformed custom rule entry in the config is diagnosed again by what is actually wrong with it. Under `zod` 4.6, which a fresh install of `0.2.1` already resolves to, a typo inside an `assert` block - `"colums"` for `"columns"`, an array where an object belongs, an unknown `kind` - was reported as `Unrecognized key: "id"` plus a note that a `"custom"` entry requires `id` and `options.assert`, even though `id` was present and correct. The error now names the offending path inside `options.assert`, as it did with earlier `zod` releases. A custom entry missing `id` or `options` is now reported one missing key at a time, at its own path - `config.rules[0].options: …` - instead of the one summary line, which for `{ "rule": "custom", "id": "REQ-1" }` had also objected to `id`.
- A densely cross-linked set of documents no longer stalls every command that builds the context graph - `lint` (even with `"rules": []`), `graph`, `slice`, `impact`, `compile`, `init` and the MCP tools. To report a cycle, the graph extracts one concrete path through each group of mutually reachable documents, and that search retried every ordering of documents it had already ruled out, which grows factorially with the size of the group. A dozen pages that all link to one another, sorting ahead of the one page that links back, were enough to keep a ~170-document corpus at 100% CPU for hours. The search now visits each document once. The reported cycles are unchanged: it returns the same path as before, without re-exploring documents that cannot lead back.

## [0.2.1]

### Changed

- The default `exclude` gains `**/worktrees/**`, so every run - with or without a config - skips a directory named `worktrees` at any depth, and `init` no longer scans one for doc clusters. Agent tools such as Claude Code check out git worktrees inside the repository, under `.claude/worktrees/<name>/`, and each is a full second copy of every tracked document, so a lint reported every finding once more per worktree. Hand-written Markdown under a directory literally named `worktrees` is now skipped too; negate the default (`"!**/worktrees/**"`) in your own `exclude` to lint it.

## [0.2.0]

Breaking for anyone installing the Agent Skills by name, or relying on where `compile` writes by default - see Changed.

### Added

- `init` offers an agent rule: `.agents/rules/wastech-mdlint.md`, a page that tells coding agents how the repository's Markdown is linted, that an `error` is fixed rather than silenced, and that a `SIZE-001` or `LLM-001` budget is answered by splitting a document rather than by cutting its content - with a table of who decides on a split for each kind of file and the procedure for one. Interactive runs offer it with a default of no; `--with-agent-rule` writes it under `--yes`. Only the config's location and the CLI invocation are generated, so the page cannot go stale against the config; it is never overwritten once it exists, and it is not wired into `AGENTS.md` or `CLAUDE.md` for you - the write summary says where it went and how to reference it.
- A fourth Agent Skill, `mdlint-docs`, walks an agent through such a split: find the budget findings, decide who owns the split, plan it from the `impact` blast radius, split by meaning, and verify with `lint`.

### Changed

- The Agent Skills drop the `wastech-` prefix: `wastech-mdlint-init`, `wastech-mdlint-fix` and `wastech-mdlint-impact` are now `mdlint-init`, `mdlint-fix` and `mdlint-impact`, so a skill is shorter to install and to invoke. They keep the `mdlint-` part rather than becoming bare `init` or `fix`, which would collide with a host's own built-in commands and with other projects' skills. Install by the new name - `gh skill install VladimirMakarevich/wastech-mdlint mdlint-init --pin v0.2.0` - from this release on; tags up to `v0.1.3` still carry only the old names. The packages, the `wastech-mdlint` and `wastech-mdlint-mcp` binaries and the config file name are unchanged.
- `compile` writes to `.claude/skills/mdlint/` by default instead of `.claude/skills/wastech-mdlint/`, matching the shorter skill names. A config that sets `compile.outdir` is unaffected. One that relied on the default leaves the previous release's `SKILL.md` behind, and an agent host would load it as a second, stale copy of the same skill - so `compile` names that file in its output when it finds it, and leaves deleting it (or setting `compile.outdir` back to the old directory) to you.

## [0.1.3]

No functional changes: the published code is identical to `0.1.2`.

### Changed

- Every package now declares npm `keywords` and a description that names it as a Markdown linter. npm search matches a query against a package's name, description and keywords; the published manifests carried no keywords and descriptions without the words "lint" or "linter", so a search such as `markdown linter` or `md linter` did not return any of the three packages - only the literal `mdlint` did. Package metadata is read from the published manifest, so changing it takes a new version.

## [0.1.2]

### Security

- `@wastech-mdlint/core` now depends on `picomatch` directly instead of `micromatch`, which removes `braces` from every installation. `npm audit` reported `braces` as high severity ([GHSA-vfj7-8cjw-p6xm](https://github.com/advisories/GHSA-vfj7-8cjw-p6xm): stack exhaustion on deeply nested brace patterns, no patched release), so every repository that installed the linter inherited five high-severity findings. The vulnerable code was never reachable from wastech-mdlint - the matching call it made into `micromatch` already went straight to `picomatch`, which compiles `{a,b}` itself - but the finding could not be cleared without dropping the dependency.

### Changed

- Glob matching keeps the same ordered semantics: a `!` entry subtracts what the entries before it selected, a later entry adds it back, and a list of nothing but negations starts from everything. The pattern compiler moves from `picomatch` 2 to `picomatch` 4, which changes two rare extglob forms: a repeated extglob whose branches are themselves `*(…)` sequences, such as `+(*(a)|*(b))`, now honors every branch instead of only the first; and a trailing `/**` inside an extglob group, such as `test(/utils/**)`, now also matches the directory itself.

## [0.1.1]

No functional changes: the published code is byte-identical to `0.1.0`.

What differs is how it was published. `0.1.0` was published by hand, because npm cannot register a trusted publisher for a package that does not yet exist in the registry - the first release of each package necessarily precedes the trust relationship that would authenticate a workflow to publish it. `0.1.1` is the first release published from CI, and therefore the first carrying a provenance attestation linking the tarball to the commit and workflow run that produced it. Prefer it over `0.1.0` for that reason alone.

## [0.1.0]

First public release. Published manually and carries no provenance attestation; see `0.1.1`.

### Linting

- A registry-driven rule engine over a single Markdown parse pass, with 22 built-in rules across `TBL` (tables), `SEC` and `STR` (sections and structure), `REF` (references), `CTX` (content quality), and `GRP` (graph integrity), plus `SIZE-001` (byte, line, and token budgets) and `LLM-001` (eager-import budget).
- A declarative `custom` rule that composes a closed vocabulary of assertion primitives from configuration - no rebuild and no code execution.
- Per-rule severity, inline-disable directives, `--fix` for the deterministic fixes, text or JSON output, and CI-friendly exit codes.

### Context graph

- `graph`, `slice`, and `impact` commands over one shared `ContextGraph`: semantic edges, cycle detection, connected components, a topological reading order with the nodes a cycle excluded from it, and a coverage signal for Markdown files linked to but outside the corpus.

### Compile

- `compile` renders a project-specific `SKILL.md` from the repository's own documentation, deterministically, so the artifact can be diffed and cached by content.

### Configuration

- JSONC `wastech-mdlint.config.json` with a local `$schema` that resolves offline against the installed package, so an editor validates against the version actually present.
- `init` scans a repository, infers a configuration, and discloses what it excluded and why - including the counts for directories it pruned, so a corpus smaller than the tracked file list is explained rather than silent.
- With no configuration file at all, the CLI lints every Markdown file outside the always-excluded dependency and build trees with an empty ruleset, which is a clean pass.

### MCP server

- A stdio-only Model Context Protocol host over the same core pipeline, with six read-only tools: `lint`, `lint-files`, `context-graph`, `context-slice`, `impact-analysis`, and `compile-context`. No HTTP or SSE transport, and no code-plugin execution.

### Agent skills

- Three host-neutral skills - `wastech-mdlint-init`, `wastech-mdlint-fix`, and `wastech-mdlint-impact` - carrying no host-specific command-injection syntax, with each one's `compatibility` field pinned to this CLI version.

### Platform

- Node.js `>=24.17.0`, with no upper bound.
- Windows, macOS, and Linux are all supported: paths in public output are normalized to repository-relative POSIX form, ordering uses a code-point comparator rather than locale collation, and every product file is written through an atomic temp-and-rename path so a failed write cannot truncate an existing file.
- All analysis is local. No external HTTP link checking, no link cache, no remote schema resolution, and no install-time file writes.

[unreleased]: https://github.com/VladimirMakarevich/wastech-mdlint/compare/v0.8.0...HEAD
[0.8.0]: https://github.com/VladimirMakarevich/wastech-mdlint/compare/v0.7.1...v0.8.0
[0.7.1]: https://github.com/VladimirMakarevich/wastech-mdlint/compare/v0.7.0...v0.7.1
[0.7.0]: https://github.com/VladimirMakarevich/wastech-mdlint/compare/v0.6.2...v0.7.0
[0.6.2]: https://github.com/VladimirMakarevich/wastech-mdlint/compare/v0.6.1...v0.6.2
[0.6.1]: https://github.com/VladimirMakarevich/wastech-mdlint/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/VladimirMakarevich/wastech-mdlint/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/VladimirMakarevich/wastech-mdlint/compare/v0.4.1...v0.5.0
[0.4.1]: https://github.com/VladimirMakarevich/wastech-mdlint/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/VladimirMakarevich/wastech-mdlint/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/VladimirMakarevich/wastech-mdlint/compare/v0.2.2...v0.3.0
[0.2.2]: https://github.com/VladimirMakarevich/wastech-mdlint/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/VladimirMakarevich/wastech-mdlint/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/VladimirMakarevich/wastech-mdlint/compare/v0.1.3...v0.2.0
[0.1.3]: https://github.com/VladimirMakarevich/wastech-mdlint/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/VladimirMakarevich/wastech-mdlint/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/VladimirMakarevich/wastech-mdlint/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/VladimirMakarevich/wastech-mdlint/releases/tag/v0.1.0
