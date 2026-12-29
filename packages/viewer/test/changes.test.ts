import { spawn } from "node:child_process";
import { readFile, rm } from "node:fs/promises";
import { request } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { assertBuilt } from "../../core/test/support/assert-built.js";
import {
  type GitFixture,
  hasGit,
  makeRepo,
} from "../../core/test/support/git-fixture.js";
import { ChangeTracker } from "../src/changes.js";
import { parseCliArgs } from "../src/cli-args.js";
import { Corpus } from "../src/corpus.js";
import { startViewer, type RunningViewer } from "../src/server.js";

// The server loads from source here, but the page script it serves is only ever compiled output, and
// the bin test below spawns the compiled entrypoint.
assertBuilt(
  fileURLToPath(new URL("../dist/client/viewer.js", import.meta.url)),
  fileURLToPath(new URL("../src/client/viewer.ts", import.meta.url)),
);
const binPath = fileURLToPath(new URL("../dist/index.js", import.meta.url));
assertBuilt(
  binPath,
  fileURLToPath(new URL("../src/index.ts", import.meta.url)),
);

type Response = { status: number; body: string };

function get(
  port: number,
  rawPath: string,
  headers: Record<string, string> = {},
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const outgoing = request(
      { host: "127.0.0.1", port, path: rawPath, headers },
      (incoming) => {
        let body = "";
        incoming.setEncoding("utf8");
        incoming.on("data", (chunk: string) => (body += chunk));
        incoming.on("end", () =>
          resolve({ status: incoming.statusCode ?? 0, body }),
        );
      },
    );
    outgoing.on("error", reject);
    outgoing.end();
  });
}

const portOf = (viewer: RunningViewer) => Number(new URL(viewer.url).port);

// The Changes page's list, read back from its text rather than recomputed with the renderer's own
// helpers: letter, path and line counts of each row, in the page's order.
function listedRows(
  body: string,
): { status: string; path: string; added: number; removed: number }[] {
  const list =
    /<nav class="changes-files"[\s\S]*?<\/nav>/.exec(body)?.[0] ?? "";
  return [
    ...list.matchAll(
      /<li[^>]*><span class="change-status[^"]*"[^>]*>([AMDR])<\/span> <a href="[^"]*">([^<]+)<\/a> <span class="change-stats">\+(\d+) −(\d+)<\/span>/g,
    ),
  ].map((match) => ({
    status: match[1]!,
    path: match[2]!,
    added: Number(match[3]),
    removed: Number(match[4]),
  }));
}

type ChangedDocument = {
  path: string;
  oldPath?: string;
  status: string;
  eager: boolean;
  reach: number;
  added: number;
  removed: number;
  anchor: string;
};

type ChangesPayload = {
  status: string;
  base: { ref: string; commit: string; source: string };
  mergeBase: string;
  head: string;
  compare: string;
  worktree: boolean;
  added: number;
  removed: number;
  config: { path: string; status: string } | null;
  documents: ChangedDocument[];
  outsideCorpus: { status: string; path: string }[];
};

const CONFIG = (maxTokens: number) =>
  `${JSON.stringify(
    {
      include: ["**/*.md"],
      exclude: ["drafts/**"],
      rules: [
        {
          rule: "LLM-001",
          options: {
            entrypoints: ["CLAUDE.md"],
            maxTokensPerEntrypoint: maxTokens,
          },
        },
      ],
    },
    null,
    2,
  )}\n`;

// A repository on a feature branch. Committed: an edit to a style guide CLAUDE.md eagerly imports, an
// edit to a hub two guides link to, a deleted document. Uncommitted: a new document, an edited draft
// the config excludes, and a config change.
async function featureBranch(): Promise<GitFixture> {
  const fixture = await makeRepo();
  await fixture.write("wastech-mdlint.config.json", CONFIG(100000));
  await fixture.write("README.md", "# Fixture\n\n[Guide](docs/guide.md)\n");
  await fixture.write("CLAUDE.md", "# Agent rules\n\n@rules/style.md\n");
  await fixture.write(
    "rules/style.md",
    "# Style\n\nWrite short sentences in the present tense.\n",
  );
  await fixture.write("docs/guide.md", "# Guide\n\nSee [the hub](hub.md).\n");
  await fixture.write("docs/other.md", "# Other\n\nSee [the hub](hub.md).\n");
  await fixture.write(
    "docs/hub.md",
    "# Hub\n\n| Name | Value |\n| ---- | ----- |\n| a    | 1     |\n",
  );
  await fixture.write("docs/old.md", "# Old\n\nGoing away.\n");
  await fixture.write("drafts/idea.md", "# Idea\n");
  fixture.commit("base");

  fixture.git("checkout", "-q", "-b", "feature");
  await fixture.write(
    "rules/style.md",
    "# Style\n\nWrite short sentences in the past tense.\n",
  );
  await fixture.write(
    "docs/hub.md",
    "# Hub\n\n| Name | Value  |\n| ---- | ------ |\n| a    | 200000 |\n",
  );
  fixture.git("rm", "-q", "docs/old.md");
  fixture.commit("feature work");

  await fixture.write("docs/new.md", "# New\n\nFresh <text> & more.\n");
  await fixture.write("drafts/idea.md", "# Idea, edited\n");
  await fixture.write("wastech-mdlint.config.json", CONFIG(200000));
  return fixture;
}

describe("parseCliArgs", () => {
  it("takes the base to compare with", () => {
    expect(parseCliArgs(["--base", "develop"])).toMatchObject({
      kind: "run",
      base: "develop",
    });
  });
});

describe.skipIf(!hasGit)("the Changes section (requires git on PATH)", () => {
  let fixture: GitFixture;
  let viewer: RunningViewer;
  let port: number;

  beforeAll(async () => {
    fixture = await featureBranch();
    viewer = await startViewer({
      cwd: fixture.repo,
      host: "127.0.0.1",
      port: 0,
      portExplicit: true,
      watch: false,
      gitEnv: fixture.env,
    });
    port = portOf(viewer);
  }, 60_000);

  afterAll(async () => {
    await viewer?.close();
  });

  it("adds Changes to the header, between Dashboard and Config, on every page alike", async () => {
    const headers = new Set<string>();
    // Every page counts the changes from the review the server keeps; asking for it first makes
    // that review, so every page below draws the same count.
    await get(port, "/api/changes");
    for (const address of [
      "/graph",
      "/dashboard",
      "/changes",
      "/config",
      "/doc/README.md",
    ]) {
      // The one permitted difference between pages: which link is marked current, and the graph
      // link, which focuses the document a document page shows.
      const header = (
        /<header[\s\S]*?<\/header>/.exec(
          (await get(port, address)).body,
        )?.[0] ?? ""
      )
        .replace(' aria-current="page"', "")
        .replace(/<a class="segment" href="\/graph[^"]*"/, "");
      expect(header, address).toMatch(
        /<a class="segment" href="\/dashboard">Dashboard<\/a><a class="segment" href="\/changes\?compare=branch">Changes<span class="segment-count" title="\d+ of \d+ documents changed in this branch left to review">\d+\/\d+<\/span><\/a><a class="segment" href="\/config">Config<\/a>/,
      );
      // A document page also names its file in the bar; the section pages share one header.
      if (!address.startsWith("/doc/")) {
        headers.add(header);
      }
    }
    expect(headers.size).toBe(1);
    expect(viewer.notices).toEqual([]);
  });

  // @boundary-guard host-parity
  // The header's count and the tree's letters are drawn into every page from the review the server
  // keeps, and the Changes page and `/api/changes` list the same changes - from one comparison, the
  // one the page shows. They once came from the branch alone whatever was compared: a page on the
  // uncommitted work counted 25 changed documents in its header while the Changes page it opened
  // said 2. So for each comparison a page with nothing of its own to compare - a search - is read
  // back as a reader sees it, the count and every letter parsed from its markup, and compared with
  // the JSON of that comparison and with the Changes page its header opens.
  it("counts and marks, on every page, the changes of the comparison it shows", async () => {
    const name =
      /<meta name="wastech-view-cookie" content="([^"]+)">/.exec(
        (await get(port, "/search?q=x")).body,
      )?.[1] ?? "";
    expect(name).not.toBe("");
    const letters = new Set<string>();
    for (const compare of ["branch", "commits", "uncommitted"] as const) {
      const json = JSON.parse(
        (await get(port, `/api/changes?compare=${compare}`)).body,
      ) as ChangesPayload & { review: { left: number; total: number } };
      const cookie = {
        Cookie: `${name}=${encodeURIComponent(`compare=${compare}`)}`,
      };
      const page = (await get(port, "/search?q=x", cookie)).body;
      expect(page).toContain(
        `<meta name="wastech-compare" content="${compare}">`,
      );

      const count =
        /<a class="segment" href="\/changes\?compare=([a-z]+)">Changes<span class="segment-count[^"]*" title="[^"]*">(\d+)\/(\d+)<\/span>/.exec(
          page,
        );
      expect(count?.slice(1), compare).toEqual([
        compare,
        String(json.review.left),
        String(json.review.total),
      ]);
      expect(json.review.total, compare).toBe(json.documents.length);

      const tree = /<nav class="sidebar"[\s\S]*?<script/.exec(page)?.[0] ?? "";
      const marked = [
        ...tree.matchAll(
          /<a (?:class="tree-deleted" )?href="([^"]+)" title="([^"]+)"[^>]*><span class="tree-name">[^<]*<\/span><span class="tree-change tree-change-([ADMR])"/g,
        ),
      ].map((match) => `${match[3]} ${match[2]}`);
      expect(marked.sort(), compare).toEqual(
        json.documents.map((entry) => `${entry.status} ${entry.path}`).sort(),
      );
      letters.add(marked.join(","));

      const changes = (await get(port, `/changes?compare=${count?.[1]}`)).body;
      expect(
        /<p class="changes-summary">(\d+) documents? changed/.exec(
          changes,
        )?.[1],
        compare,
      ).toBe(String(json.documents.length));
    }
    // The three comparisons differ on this branch, so agreeing with each is not agreeing with one.
    expect(letters.size).toBe(3);
  });

  // A commit-only deletion has a card in the branch's list and the commits', not in the uncommitted
  // work's; the tree, on the uncommitted comparison, neither shows it nor leads anywhere it is not.
  it("draws a deleted document's row only where its comparison deleted it", async () => {
    const name =
      /<meta name="wastech-view-cookie" content="([^"]+)">/.exec(
        (await get(port, "/search?q=x")).body,
      )?.[1] ?? "";
    const pageOn = async (compare: string) => {
      await get(port, `/api/changes?compare=${compare}`);
      return (
        await get(port, "/search?q=x", {
          Cookie: `${name}=${encodeURIComponent(`compare=${compare}`)}`,
        })
      ).body;
    };
    expect(await pageOn("commits")).toContain(
      '<a class="tree-deleted" href="/changes?compare=commits#change.docs%2Fold.md"',
    );
    expect(await pageOn("uncommitted")).not.toContain("tree-deleted");
  });

  // The dashboard's change column and its Changed filter showed the whole branch whatever the reader
  // compared. They follow the page's comparison now - named in every address the page draws, so a
  // download or a sort is the selection on screen - while the JSON compares what its own address
  // names, the branch when it names nothing.
  it("shows the dashboard's changes from the comparison the page shows", async () => {
    type Dashboard = {
      query: { compare?: string };
      rows: { path: string; change: { status?: string } | null }[];
    };
    const changed = async (query: string) =>
      (
        JSON.parse(
          (await get(port, `/api/dashboard?changed=1${query}`)).body,
        ) as Dashboard
      ).rows.map((row) => `${row.change?.status} ${row.path}`);
    expect(await changed("&compare=uncommitted")).toEqual(["A docs/new.md"]);
    expect(await changed("&compare=commits")).toEqual([
      "M docs/hub.md",
      "M rules/style.md",
    ]);
    expect(await changed("")).toEqual([
      "M docs/hub.md",
      "A docs/new.md",
      "M rules/style.md",
    ]);
    const bad = await get(port, "/api/dashboard?compare=yesterday");
    expect(bad.status).toBe(400);
    expect(bad.body).toContain('Unknown comparison \\"yesterday\\"');

    const name =
      /<meta name="wastech-view-cookie" content="([^"]+)">/.exec(
        (await get(port, "/dashboard")).body,
      )?.[1] ?? "";
    const page = (
      await get(port, "/dashboard?path=docs", {
        Cookie: `${name}=${encodeURIComponent("compare=uncommitted")}`,
      })
    ).body;
    expect(page).toContain(
      '<th scope="col" title="What changed in the document since the last commit">Uncommitted</th>',
    );
    expect(page).toContain(
      '<input type="checkbox" name="changed" value="1"> Changed since the last commit',
    );
    expect(page).toContain(
      '<input type="hidden" name="compare" value="uncommitted">',
    );
    expect(page).toContain(
      'href="/api/dashboard?path=docs&#x26;compare=uncommitted&#x26;format=csv"',
    );
  });

  it("marks the graph's changes from the comparison the page shows", async () => {
    type View = { nodes: { path: string; change?: string }[] };
    const changeOf = async (query: string, path: string) =>
      (
        JSON.parse(
          (await get(port, `/api/graph?changes=1${query}`)).body,
        ) as View
      ).nodes.find((node) => node.path === path)?.change;
    expect(await changeOf("", "docs/hub.md")).toBe("M");
    expect(await changeOf("&compare=uncommitted", "docs/hub.md")).toBe(
      undefined,
    );
    expect(await changeOf("&compare=uncommitted", "docs/new.md")).toBe("A");

    const name =
      /<meta name="wastech-view-cookie" content="([^"]+)">/.exec(
        (await get(port, "/graph")).body,
      )?.[1] ?? "";
    const page = (
      await get(port, "/graph?changes=1", {
        Cookie: `${name}=${encodeURIComponent("compare=uncommitted")}`,
      })
    ).body;
    expect(page).toContain(" Show the changes since the last commit</label>");
    expect(page).toContain(
      '<input type="hidden" name="compare" value="uncommitted">',
    );
    expect(page).toMatch(
      /<div class="graph-canvas"[^>]* data-changes="1" data-compare="uncommitted">/,
    );
    expect(page).toContain("Changed since the last commit: 1 document here");
  });

  // Opened from a document whose small graph marks its changes, the full graph marks the same ones;
  // it once opened without them.
  it("opens the full graph with the changes the small one marks", async () => {
    expect((await get(port, "/doc/docs/hub.md")).body).toContain(
      '<a class="local-graph-open" href="/graph?focus=docs%2Fhub.md&#x26;changes=1&#x26;compare=branch">',
    );
    expect(
      (await get(port, "/doc/docs/hub.md?compare=uncommitted")).body,
    ).toContain(
      '<a class="local-graph-open" href="/graph?focus=docs%2Fhub.md">',
    );
    expect((await get(port, "/doc/docs/hub.md?diff=off")).body).toContain(
      '<a class="local-graph-open" href="/graph?focus=docs%2Fhub.md">',
    );
  });

  // Blame is a way of reading the page the reader asked for; a switch of view on the line above the
  // document kept every other choice and dropped it.
  it("keeps blame through the switches above a document", async () => {
    const page = (await get(port, "/doc/rules/style.md?blame=1")).body;
    expect(page).toContain('aria-pressed="true"');
    expect(page).toContain(
      '<a class="segment" href="/doc/rules/style.md?diff=source&#x26;since=base&#x26;compare=branch&#x26;blame=1">Source</a>',
    );
    const plain = (await get(port, "/doc/rules/style.md")).body;
    expect(plain).toContain(
      '<a class="segment" href="/doc/rules/style.md?diff=source&#x26;since=base&#x26;compare=branch">Source</a>',
    );
  });

  // The switch's links repeat the page's own address, and the not-found page answers any address: a
  // path starting with two slashes, a backslash or a whole URL must not turn them into links to
  // another site.
  it("keeps the comparison's links on this site whatever the address", async () => {
    for (const address of [
      "//evil.example/x",
      "/\\evil.example/x",
      "http://evil.example/x",
    ]) {
      const { status, body } = await get(port, address);
      expect(status, address).toBe(404);
      const links = [
        ...(
          /<nav class="tree-compare[\s\S]*?<\/nav>/.exec(body)?.[0] ?? ""
        ).matchAll(/href="([^"]+)"/g),
      ].map((match) => match[1]!);
      expect(links, address).toHaveLength(3);
      for (const link of links) {
        expect(link, address).toMatch(/^\/[^/\\]/);
      }
    }
  });

  it("puts a hidden changed-files switch above the tree", async () => {
    const { body } = await get(port, "/doc/README.md");
    expect(body).toContain(
      '<label class="tree-filter tree-filter-changes switch-row" hidden><span>Only changed files</span>',
    );
  });

  // The review lists and counts the document the branch deleted, so the tree keeps a row for it - on
  // every page, not only a document's - leading to its card on the Changes page. The card is found by
  // the anchor `/api/changes` gives it and the page itself carries, not by building the id again
  // here, so the row cannot lead to an id no card has.
  it("keeps a row in the tree for a deleted document, leading to its card", async () => {
    const data = JSON.parse((await get(port, "/api/changes")).body) as {
      documents: { path: string; status: string; anchor: string }[];
    };
    const deleted = data.documents.find(
      (entry) => entry.path === "docs/old.md",
    );
    expect(deleted).toMatchObject({ status: "D" });

    const { body } = await get(port, "/dashboard");
    const row =
      /<a class="tree-deleted" href="([^"]*)" title="docs\/old.md" data-path="docs\/old.md"><span class="tree-name">old.md<\/span><span class="tree-change tree-change-D"/.exec(
        body,
      );
    expect(row).not.toBeNull();
    const target = new URL(row![1]!, "http://viewer.test");
    expect(target.pathname).toBe("/changes");
    expect(target.searchParams.get("compare")).toBe("branch");
    expect(target.hash).toBe(`#${deleted!.anchor}`);

    const page = await get(port, `${target.pathname}${target.search}`);
    expect(page.body).toContain(
      `<section class="change-card" id="${deleted!.anchor}"`,
    );
  });

  // An empty-state line placed right after its own switch split the switch group: with the findings
  // switch on and nothing to show, "No file has findings." pushed the changed-files switch down.
  it("keeps every tree switch above every empty-state line", async () => {
    const { body } = await get(port, "/doc/README.md");
    const filters =
      /<\/summary>([\s\S]*?)<ul class="tree">/.exec(body)?.[1] ?? "";
    const kinds = [
      ...filters.matchAll(/<(label|p) class="tree-filter[- ]/g),
    ].map((match) => match[1]);
    expect(kinds).toContain("label");
    expect(kinds.filter((kind) => kind === "p")).toHaveLength(2);
    expect(kinds.lastIndexOf("label")).toBeLessThan(kinds.indexOf("p"));
  });

  // @boundary-guard host-parity
  // Most of the Changes page is the diffs of its cards, far below the first screen. The page is drawn
  // once the overview and the first card are read, and the rest follows out of sight.
  it("is drawn once the overview and its first card are read", async () => {
    const { body } = await get(port, "/changes");
    expect(body).toContain(
      '<link rel="expect" href="#viewer.first-screen" blocking="render"></head>',
    );
    const marker = body.indexOf('<div id="viewer.first-screen" hidden></div>');
    expect(marker).toBeGreaterThan(0);
    const cards = [...body.matchAll(/<section class="change-card/g)].map(
      (match) => match.index,
    );
    expect(cards.filter((index) => index < marker)).toHaveLength(1);
    expect(cards.filter((index) => index > marker).length).toBeGreaterThan(0);
  });

  // The page and `/api/changes` describe one review: the page's list is read back from its text and
  // compared with the JSON, so a count or an order computed twice cannot drift apart unseen.
  it("lists the changed documents most influential first, and the API lists the same", async () => {
    const { status, body } = await get(port, "/changes");
    expect(status).toBe(200);
    const api = JSON.parse(
      (await get(port, "/api/changes")).body,
    ) as ChangesPayload;
    expect(api.status).toBe("ready");
    expect(api.base).toMatchObject({ ref: "main", source: "detected" });
    expect(api.compare).toBe("branch");
    expect(api.worktree).toBe(true);
    // A guessed base says it is one, and how to name another.
    expect(body).toContain(
      "Compared with <code>main</code> (found by default; set <code>git.base</code> in the config to choose another) at its tip",
    );

    const rows = listedRows(body);
    expect(rows).toEqual(
      api.documents.map(({ status, path, added, removed }) => ({
        status,
        path,
        added,
        removed,
      })),
    );
    expect(rows.map((row) => `${row.status} ${row.path}`)).toEqual([
      "M rules/style.md",
      "M docs/hub.md",
      "A docs/new.md",
      "D docs/old.md",
    ]);
    expect(api.documents[0]).toMatchObject({ eager: true });
    expect(api.documents[1]).toMatchObject({ eager: false, reach: 3 });
  });

  it("shows the config change first and counts Markdown the corpus leaves out", async () => {
    const { body } = await get(port, "/changes");
    const api = JSON.parse(
      (await get(port, "/api/changes")).body,
    ) as ChangesPayload;
    expect(api.config).toMatchObject({
      path: "wastech-mdlint.config.json",
      status: "M",
    });
    expect(api.outsideCorpus).toEqual([
      { status: "M", path: "drafts/idea.md" },
    ]);
    expect(body).toContain(
      "<summary>1 Markdown file changed outside the corpus</summary>",
    );
    const firstCard = body.indexOf('<section class="change-card"');
    expect(body.slice(firstCard, firstCard + 200)).toContain(
      'id="change.wastech-mdlint.config.json"',
    );
  });

  it("highlights the changed word and the changed table cell, escaping the text", async () => {
    const { body } = await get(port, "/changes");
    expect(body).toContain("<del>present</del>");
    expect(body).toContain("<ins>past</ins>");
    // The hub's table was realigned around one new value: only that cell is marked.
    expect(body).toContain("<del> 1     </del>");
    expect(body).toContain("<ins> 200000 </ins>");
    expect(body).not.toMatch(/<(del|ins)> Value/);
    expect(body).toContain("Fresh &#x3C;text> &#x26; more.");
  });

  it("links each changed document to its page, but not a deleted one", async () => {
    const { body } = await get(port, "/changes");
    expect(body).toContain(
      '<a class="change-path" href="/doc/docs/hub.md?since=base&#x26;compare=branch">docs/hub.md</a>',
    );
    expect(body).toContain('<span class="change-path">docs/old.md</span>');
  });

  it("answers one document's diff, and nothing for a path outside the review", async () => {
    const answer = JSON.parse(
      (await get(port, "/api/changes/diff?path=rules%2Fstyle.md")).body,
    ) as { status: string; diff: { added: number; removed: number } };
    expect(answer).toMatchObject({
      status: "M",
      diff: { added: 1, removed: 1 },
    });
    for (const path of ["README.md", "../etc/passwd", "drafts/idea.md", ""]) {
      expect(
        (await get(port, `/api/changes/diff?path=${encodeURIComponent(path)}`))
          .status,
        path,
      ).toBe(404);
    }
  });

  it("leaves uncommitted work out when asked for commits only", async () => {
    const api = JSON.parse(
      (await get(port, "/api/changes?compare=commits")).body,
    ) as ChangesPayload;
    expect(api.compare).toBe("commits");
    expect(api.worktree).toBe(false);
    expect(api.config).toBeNull();
    expect(api.outsideCorpus).toEqual([]);
    expect(api.documents.map((entry) => entry.path)).toEqual([
      "rules/style.md",
      "docs/hub.md",
      "docs/old.md",
    ]);
    const { body } = await get(port, "/changes?compare=commits");
    expect(body).toContain(
      '<a class="segment" href="/changes?compare=commits&#x26;since=base" aria-current="page">Commits only</a>',
    );
    expect(body).toContain(", up to the last commit.");
  });

  // Commits-only was asked for as `worktree=0` before there were three modes; a bookmark made then
  // must still open that comparison, not quietly the whole branch.
  it("still reads the commits-only address from before there were three modes", async () => {
    const api = JSON.parse(
      (await get(port, "/api/changes?worktree=0")).body,
    ) as ChangesPayload;
    expect(api.compare).toBe("commits");
    const { body } = await get(port, "/changes?worktree=0");
    expect(body).toContain(
      '<a class="segment" href="/changes?compare=commits&#x26;since=base" aria-current="page">Commits only</a>',
    );
  });

  // The page's list is read back from its text and compared with the JSON of the same mode, as for
  // the whole branch, so the uncommitted review cannot be listed one way and served another.
  it("shows only what is not committed yet when asked for uncommitted work", async () => {
    const api = JSON.parse(
      (await get(port, "/api/changes?compare=uncommitted")).body,
    ) as ChangesPayload;
    expect(api.status).toBe("ready");
    expect(api.compare).toBe("uncommitted");
    expect(api.worktree).toBe(true);
    // Compared with the last commit: the merge-base is HEAD itself.
    expect(api.base.ref).toBe("HEAD");
    expect(api.mergeBase).toBe(api.head);
    // The branch's committed edits are gone; the new document, the config edit and the excluded
    // draft are what the work tree holds beyond the last commit.
    expect(
      api.documents.map((entry) => `${entry.status} ${entry.path}`),
    ).toEqual(["A docs/new.md"]);
    expect(api.config).toMatchObject({
      path: "wastech-mdlint.config.json",
      status: "M",
    });
    expect(api.outsideCorpus).toEqual([
      { status: "M", path: "drafts/idea.md" },
    ]);

    const { body } = await get(port, "/changes?compare=uncommitted");
    expect(listedRows(body)).toEqual(
      api.documents.map(({ status, path, added, removed }) => ({
        status,
        path,
        added,
        removed,
      })),
    );
    expect(body).toContain(
      '<a class="segment" href="/changes?compare=uncommitted&#x26;since=base" aria-current="page">Uncommitted</a>',
    );
    expect(body).toContain(
      `Compared with the last commit, <code>${api.head.slice(0, 7)}</code>: only what is not committed yet, untracked files included.`,
    );
    expect(body).not.toContain('id="change.rules%2Fstyle.md"');

    const diff = JSON.parse(
      (
        await get(
          port,
          "/api/changes/diff?compare=uncommitted&path=docs%2Fnew.md",
        )
      ).body,
    ) as { status: string };
    expect(diff.status).toBe("A");
    expect(
      (
        await get(
          port,
          "/api/changes/diff?compare=uncommitted&path=rules%2Fstyle.md",
        )
      ).status,
    ).toBe(404);
  });

  // The comparison is one switch for the whole viewer, above the tree, on every page: the tree's
  // letters, the header's count and the Changes page all follow it, so it sits over what it changes
  // rather than on one page. Each segment leads to the same page on its comparison, naming the branch
  // too - an address without one means the comparison the reader chose last, which a click on Branch
  // must not keep - and keeps what else the address names, so a filtered dashboard stays filtered.
  it("offers the three comparisons above the tree on every page, the current one marked", async () => {
    const switchOf = (body: string) => {
      const nav =
        /<nav class="tree-compare segmented is-compact"[\s\S]*?<\/nav>/.exec(
          body,
        )?.[0] ?? "";
      return {
        nav,
        links: [
          ...nav.matchAll(/<a class="segment" href="([^"]+)"[^>]*>([^<]+)</g),
        ].map((match) => `${match[2]} ${match[1]}`),
      };
    };
    for (const [query, current] of [
      ["", "Branch"],
      ["?compare=commits", "Commits only"],
      ["?compare=uncommitted", "Uncommitted"],
    ] as const) {
      const { nav, links } = switchOf(
        (await get(port, `/changes${query}`)).body,
      );
      expect(links, query).toEqual([
        "Branch /changes?compare=branch&#x26;since=base",
        "Commits only /changes?compare=commits&#x26;since=base",
        "Uncommitted /changes?compare=uncommitted&#x26;since=base",
      ]);
      expect(nav, query).toContain(`aria-current="page">${current}</a>`);
    }
    const dashboard = switchOf(
      (await get(port, "/dashboard?path=docs&compare=uncommitted")).body,
    );
    expect(dashboard.links).toEqual([
      "Branch /dashboard?path=docs&#x26;compare=branch",
      "Commits only /dashboard?path=docs&#x26;compare=commits",
      "Uncommitted /dashboard?path=docs&#x26;compare=uncommitted",
    ]);
    expect(dashboard.nav).toContain('aria-current="page">Uncommitted</a>');
    // The Changes page has no switch of its own for it: two controls for one choice on one page.
    expect(
      (await get(port, "/changes")).body.match(/aria-label="Compare"/g),
    ).toHaveLength(1);
  });

  // A document opened from the uncommitted comparison keeps it in its address and every link it
  // draws, so the way back is to the same list.
  it("keeps the comparison in a document page's links, and leads back to it", async () => {
    const changes = (await get(port, "/changes?compare=uncommitted")).body;
    expect(changes).toContain(
      '<a class="change-path" href="/doc/docs/new.md?since=base&#x26;compare=uncommitted">docs/new.md</a>',
    );
    const page = (await get(port, "/doc/docs/new.md?compare=uncommitted")).body;
    expect(page).toContain(
      '<a class="changes-banner-link" href="/changes?compare=uncommitted&#x26;since=base#change.docs%2Fnew.md">Changes page</a>',
    );
    expect(page).toContain(
      '<a class="segment" href="/doc/docs/new.md?diff=source&#x26;since=base&#x26;compare=uncommitted">Source</a>',
    );
    // Opened from the whole branch, every link the page draws to itself or the Changes page names
    // the branch - read from the links themselves, the Blame switch's too - so none of them picks
    // up a comparison another tab has made the remembered one since. The tree and the header are
    // not the page's own: their links leave the other choices to the reader's last ones, the
    // comparison's switch above the tree leads to the others, and the row of a document the branch
    // deleted names only the comparison its card is in.
    const plain = (await get(port, "/doc/docs/new.md")).body;
    expect(plain).toContain(
      '<a class="changes-banner-link" href="/changes?compare=branch&#x26;since=base#change.docs%2Fnew.md">Changes page</a>',
    );
    const withoutTree = plain
      .replace(/<header[\s\S]*?<\/header>/, "")
      .replace(/<div class="sidebar-frame">[\s\S]*?(?=<main )/, "");
    expect(withoutTree).not.toContain("tree-compare");
    expect(withoutTree).not.toContain('class="tree"');
    const ownLinks = [
      ...withoutTree.matchAll(
        / href="(\/(?:doc\/docs\/new\.md|changes)\?[^"]*)"/g,
      ),
    ].map((match) => match[1]!.replaceAll("&#x26;", "&"));
    expect(ownLinks.length).toBeGreaterThanOrEqual(5);
    for (const link of ownLinks) {
      const params = new URL(link, "http://viewer.invalid").searchParams;
      expect(params.get("since"), link).toBe("base");
      expect(["branch", "uncommitted"], link).toContain(params.get("compare"));
    }
    // None of them leads to another comparison: that is the switch above the tree.
    expect(ownLinks.filter((link) => !link.includes("compare=branch"))).toEqual(
      [],
    );
  });

  // On a document's page the comparison's switch is the one above the tree, as on every page: its
  // three comparisons, the current one marked, each keeping the rest of the address - a reader
  // comparing with the uncommitted work in the source view stays in the source view on the way to the
  // whole branch. The line above the document has no switch of its own for it.
  it("switches a document's page between the comparisons from above the tree", async () => {
    const compareNav = (body: string) => {
      const nav =
        /<nav class="tree-compare segmented is-compact" aria-label="Compare">[\s\S]*?<\/nav>/.exec(
          body,
        )?.[0] ?? "";
      return [
        ...nav.matchAll(
          /<a class="segment" href="([^"]+)"( aria-current="page")?>([^<]+)</g,
        ),
      ].map(
        (match) =>
          `${match[3]} ${match[1]}${match[2] === undefined ? "" : " *"}`,
      );
    };
    const uncommitted = (
      await get(port, "/doc/docs/new.md?diff=source&compare=uncommitted")
    ).body;
    expect(compareNav(uncommitted)).toEqual([
      "Branch /doc/docs/new.md?diff=source&#x26;compare=branch&#x26;since=base",
      "Commits only /doc/docs/new.md?diff=source&#x26;compare=commits&#x26;since=base",
      "Uncommitted /doc/docs/new.md?diff=source&#x26;compare=uncommitted&#x26;since=base *",
    ]);
    expect(articleOf(uncommitted)).not.toContain('aria-label="Compare"');
    expect(compareNav((await get(port, "/doc/docs/new.md")).body)).toEqual([
      "Branch /doc/docs/new.md?diff=rendered&#x26;since=base&#x26;compare=branch *",
      "Commits only /doc/docs/new.md?diff=rendered&#x26;since=base&#x26;compare=commits",
      "Uncommitted /doc/docs/new.md?diff=rendered&#x26;since=base&#x26;compare=uncommitted",
    ]);
    // An unchanged document has the switch too, every page does; its address names no choice of
    // the page's own to keep.
    expect(compareNav((await get(port, "/doc/README.md")).body)).toEqual([
      "Branch /doc/README.md?compare=branch *",
      "Commits only /doc/README.md?compare=commits",
      "Uncommitted /doc/README.md?compare=uncommitted",
    ]);
  });

  // The new document is all the uncommitted work there is, so it reads the same on both sides of
  // the switch but for where the change started: the branch, or the last commit.
  it("says what the uncommitted work did to a document it changed", async () => {
    const article = articleOf(
      (await get(port, "/doc/docs/new.md?compare=uncommitted")).body,
    );
    expect(article).toContain(
      '<span class="changes-banner-text">Added since the last commit · +3 −0</span>',
    );
    expect(article).toContain(
      '<a class="segment" href="/doc/docs/new.md?diff=rendered&#x26;since=base&#x26;compare=uncommitted" aria-current="page">Last commit</a>',
    );
  });

  // The style guide changed only in the branch's commits. On the uncommitted comparison its page
  // still has the line above its text - saying there is nothing uncommitted - so the way back to the
  // branch is where the reader is, and none of the branch's edits is marked as uncommitted.
  it("marks nothing on a document whose changes are all committed, and says so", async () => {
    const uncommitted = articleOf(
      (await get(port, "/doc/rules/style.md?compare=uncommitted")).body,
    );
    expect(uncommitted).toContain(
      '<span class="changes-banner-text">No uncommitted changes</span>',
    );
    expect(uncommitted).not.toContain('class="change-status');
    expect(uncommitted).not.toContain("data-change");
    expect(
      (await get(port, "/doc/rules/style.md?compare=uncommitted")).body,
    ).toContain(
      '<a class="segment" href="/doc/rules/style.md?compare=branch&#x26;diff=rendered&#x26;since=base">Branch</a>',
    );
    const branch = articleOf((await get(port, "/doc/rules/style.md")).body);
    expect(branch).toContain(
      '<span class="changes-banner-text">Modified in this branch · +1 −1</span>',
    );
    expect(branch).toContain("data-change");
  });

  // The reader's last choices, as the page script stores them: a page opened from the tree, with
  // nothing in its address, shows the document as the reader left the last one, and says in its
  // head which choices it showed so the script can write them into its address. The address still
  // wins, another repository's cookie is not this one's, and the JSON a script asks for is what it
  // names - the cookie stands in for a reader's choice, never for a script's.
  it("opens a page with the reader's last choices where its address names none", async () => {
    const meta = (body: string, name: string) =>
      new RegExp(`<meta name="${name}" content="([^"]*)">`).exec(body)?.[1];
    const fresh = (await get(port, "/doc/docs/new.md")).body;
    const name = meta(fresh, "wastech-view-cookie") ?? "";
    expect(name).toMatch(/^wastech-view-[0-9a-f]{16}$/);
    expect(meta(fresh, "wastech-view")).toBe(
      "diff=rendered&#x26;since=base&#x26;compare=branch",
    );
    // An unchanged document has no switches of its own, so nothing to write into its address - but
    // the comparison's switch above its tree remembers a click, as on every page.
    const unchanged = (await get(port, "/doc/README.md")).body;
    expect(meta(unchanged, "wastech-view")).toBe(undefined);
    expect(meta(unchanged, "wastech-view-cookie")).toBe(name);
    const cookieFor = (cookieName: string, choices: string) =>
      `${cookieName}=${encodeURIComponent(choices)}`;
    const cookie = {
      Cookie: `other=1; ${cookieFor(name, "compare=uncommitted&diff=source")}`,
    };
    const current = (body: string, nav: string) =>
      new RegExp(
        `<nav class="${nav}[^"]*"[\\s\\S]*?aria-current="page">([^<]+)</a>`,
      ).exec(body)?.[1];

    const remembered = (await get(port, "/doc/docs/new.md", cookie)).body;
    expect(current(remembered, "tree-compare")).toBe("Uncommitted");
    expect(current(remembered, "changes-view")).toBe("Source");
    expect(articleOf(remembered)).toContain('<div class="change-source">');
    expect(meta(remembered, "wastech-view")).toBe(
      "diff=source&#x26;since=base&#x26;compare=uncommitted",
    );

    const named = (
      await get(port, "/doc/docs/new.md?compare=branch&diff=off", cookie)
    ).body;
    expect(current(named, "tree-compare")).toBe("Branch");
    expect(current(named, "changes-view")).toBe("Off");
    // Commits-only in its older form names the comparison too.
    expect(
      current(
        (await get(port, "/changes?worktree=0", cookie)).body,
        "tree-compare",
      ),
    ).toBe("Commits only");

    const elsewhere = (
      await get(port, "/doc/docs/new.md", {
        Cookie: cookieFor(
          "wastech-view-0123456789abcdef",
          "compare=uncommitted&diff=source",
        ),
      })
    ).body;
    expect(current(elsewhere, "tree-compare")).toBe("Branch");
    expect(current(elsewhere, "changes-view")).toBe("Rendered");

    expect(
      current((await get(port, "/changes", cookie)).body, "tree-compare"),
    ).toBe("Uncommitted");
    const api = JSON.parse(
      (await get(port, "/api/changes", cookie)).body,
    ) as ChangesPayload;
    expect(api.compare).toBe("branch");
  });

  // The small graph beside a document marks what its page marks: on the uncommitted comparison only
  // the uncommitted work's changes. The hub the guide links to changed in the branch's commits alone.
  it("marks a document's neighbors from the comparison its page shows", async () => {
    const hubChange = async (query: string) =>
      (
        JSON.parse(
          (await get(port, `/api/neighbors?path=docs%2Fguide.md&${query}`))
            .body,
        ) as { nodes: { path: string; change?: string }[] }
      ).nodes.find((node) => node.path === "docs/hub.md")?.change;
    expect(await hubChange("changes=1")).toBe("M");
    expect(await hubChange("changes=1&compare=uncommitted")).toBeUndefined();
  });

  // Commits only ends at the last commit, whose lines are not the ones a page renders once the file
  // has uncommitted edits, so a document opened from that list shows the whole branch - and says
  // Branch - while every other link keeps the list it came from.
  it("shows a document opened from commits only as the branch, keeping the list", async () => {
    const page = articleOf(
      (await get(port, "/doc/rules/style.md?compare=commits")).body,
    );
    expect(page).toContain(
      '<span class="changes-banner-text">Modified in this branch · +1 −1</span>',
    );
    // Said, rather than drawn as the branch without a word, while the switch above the tree and the
    // tree's letters stay on commits only.
    expect(page).toContain(
      '<span class="changes-banner-note" title="Commits only compares up to the last commit, and this page shows the file on disk with its uncommitted edits, so it marks the whole branch&#x27;s changes. The Changes page shows the commits&#x27; own diff.">Whole branch shown</span>',
    );
    expect(
      articleOf((await get(port, "/doc/rules/style.md")).body),
    ).not.toContain("changes-banner-note");
    expect(
      (await get(port, "/doc/rules/style.md?compare=commits")).body,
    ).toContain(
      '<a class="segment" href="/doc/rules/style.md?compare=commits&#x26;diff=rendered&#x26;since=base" aria-current="page">Commits only</a>',
    );
    expect(page).toContain(
      '<a class="changes-banner-link" href="/changes?compare=commits&#x26;since=base#change.rules%2Fstyle.md">Changes page</a>',
    );
    // A document only the uncommitted work changed has no card in that list: its way back is to the
    // whole branch's, which has one.
    expect(
      articleOf((await get(port, "/doc/docs/new.md?compare=commits")).body),
    ).toContain(
      '<a class="changes-banner-link" href="/changes?compare=branch&#x26;since=base#change.docs%2Fnew.md">Changes page</a>',
    );
    expect(page).toContain(
      '<a class="segment" href="/doc/rules/style.md?diff=off&#x26;since=base&#x26;compare=commits">Off</a>',
    );
  });

  it("notices a new commit without the work tree changing", async () => {
    fixture.git("add", "docs/new.md");
    fixture.git("commit", "-q", "-m", "add new");
    const api = JSON.parse(
      (await get(port, "/api/changes?compare=commits")).body,
    ) as ChangesPayload;
    expect(api.documents.map((entry) => entry.path)).toContain("docs/new.md");
  });
});

// A branch that edits a paragraph in one section of a document, removes a list item from another and
// leaves a third alone, and adds a document of its own.
async function documentBranch(): Promise<GitFixture> {
  const fixture = await makeRepo();
  const page = [
    "---",
    "title: Page",
    "---",
    "",
    "# Page",
    "",
    "## Intro",
    "",
    "Write in the present tense.",
    "",
    "## Steps",
    "",
    "- one",
    "- two",
    "- three",
    "",
    "## Unchanged",
    "",
    "Nothing here moves.",
    "",
  ].join("\n");
  await fixture.write("README.md", "# Fixture\n\nUnchanged.\n");
  await fixture.write("docs/page.md", page);
  fixture.commit("base");
  fixture.git("checkout", "-q", "-b", "feature");
  await fixture.write(
    "docs/page.md",
    page.replace("present tense", "past tense").replace("- two\n", ""),
  );
  await fixture.write("docs/added.md", "# Added\n\nAll new.\n");
  fixture.commit("feature work");
  return fixture;
}

const articleOf = (body: string) =>
  /<article class="markdown-body">[\s\S]*<\/article>/.exec(body)?.[0] ?? "";

describe.skipIf(!hasGit)(
  "a changed document's page (requires git on PATH)",
  () => {
    let fixture: GitFixture;
    let viewer: RunningViewer;
    let port: number;

    beforeAll(async () => {
      fixture = await documentBranch();
      viewer = await startViewer({
        cwd: fixture.repo,
        host: "127.0.0.1",
        port: 0,
        portExplicit: true,
        watch: false,
        gitEnv: fixture.env,
      });
      port = portOf(viewer);
    }, 60_000);

    afterAll(async () => {
      await viewer?.close();
    });

    // What the server sends is what a reader without script sees, and what is on screen before any
    // script has run, so nothing moves once the page has loaded.
    it("marks the changed blocks and puts back the removed one in the HTML it serves", async () => {
      const { status, body } = await get(port, "/doc/docs/page.md");
      expect(status).toBe(200);
      const article = articleOf(body);
      expect(article).toMatch(
        /<p data-line="9" data-line-end="9" data-change="changed" data-change-hunks="0">Write in the past tense\.<\/p>/,
      );
      expect(article).toMatch(
        /<li data-line="13" data-line-end="13">one<\/li>\s*<li class="change-removed-item"><details class="change-removed"><summary>1 list item removed<\/summary><div class="change-removed-body"><ul><li>two<\/li><\/ul><\/div><\/details><\/li><li data-line="14"/,
      );
      // The paragraph and the list item sit in one hunk, which the template holds for the bar.
      expect(article).toMatch(
        /<template class="change-hunks"><div class="change-hunk" data-hunk="0">/,
      );
      expect(article).not.toContain('data-hunk="1"');
    });

    it("says above the text what changed, with the views one click apart", async () => {
      const { body } = await get(port, "/doc/docs/page.md");
      const article = articleOf(body);
      expect(article.indexOf('<div class="changes-banner">')).toBeLessThan(
        article.indexOf('<section class="frontmatter"'),
      );
      expect(article).toContain(
        '<span class="changes-banner-text">Modified in this branch · +1 −2</span>',
      );
      expect(article).toContain(
        '<a class="segment" href="/doc/docs/page.md?diff=rendered&#x26;since=base&#x26;compare=branch" aria-current="page">Rendered</a><a class="segment" href="/doc/docs/page.md?diff=source&#x26;since=base&#x26;compare=branch">Source</a><a class="segment" href="/doc/docs/page.md?diff=off&#x26;since=base&#x26;compare=branch">Off</a>',
      );
      expect(article).toContain(
        '<a class="changes-banner-link" href="/changes?compare=branch&#x26;since=base#change.docs%2Fpage.md">Changes page</a>',
      );
    });

    it("marks the changed sections in the outline, and only those", async () => {
      const { body } = await get(port, "/doc/docs/page.md");
      const outline =
        /<nav class="outline"[\s\S]*?<\/nav>/.exec(body)?.[0] ?? "";
      const changed = [
        ...outline.matchAll(
          /<a href="#([^"]+)">[^<]*(<span class="outline-change")?/g,
        ),
      ].map((match) => `${match[1]}${match[2] === undefined ? "" : " *"}`);
      // The first entry stands for the text before the first section, there to be marked viewed;
      // the branch left that text alone, so it carries no change mark.
      expect(changed).toEqual([
        "viewer.content",
        "intro *",
        "steps *",
        "unchanged",
      ]);
    });

    it("shows the source diff in place of the text with ?diff=source", async () => {
      const { body } = await get(port, "/doc/docs/page.md?diff=source");
      const article = articleOf(body);
      expect(article).toContain(
        '<a class="segment" href="/doc/docs/page.md?diff=source&#x26;since=base&#x26;compare=branch" aria-current="page">Source</a>',
      );
      expect(article).toMatch(
        /<div class="change-source"><div class="diff-wrap"><table class="diff">/,
      );
      expect(article).toContain("<del>present</del>");
      expect(article).not.toContain("data-change");
      expect(article).not.toContain('class="frontmatter"');
      expect(body).not.toContain('<nav class="outline"');
    });

    it("leaves the text unmarked with ?diff=off, the switch still there", async () => {
      const { body } = await get(port, "/doc/docs/page.md?diff=off");
      const article = articleOf(body);
      expect(article).toContain(
        '<a class="segment" href="/doc/docs/page.md?diff=off&#x26;since=base&#x26;compare=branch" aria-current="page">Off</a>',
      );
      expect(article).toContain("Write in the past tense.");
      expect(article).not.toContain("data-change");
      expect(article).not.toContain("change-removed");
      expect(article).not.toContain("change-hunks");
      expect(body).not.toContain("outline-change");
    });

    it("leaves an unchanged document's page as it was", async () => {
      const { body } = await get(port, "/doc/README.md");
      expect(body).not.toContain("changes-banner");
      // In the article: the tree beside it flags the changed files with `data-changed`.
      expect(articleOf(body)).not.toContain("data-change");
      expect(body).not.toContain("change-hunks");
    });

    // After a save the reloading page, every open page's script and every other tab ask at once; they
    // must share one review, and one that was running when the files changed must not be kept.
    it("shares a running review between requests, and drops one the work tree overtook", async () => {
      const corpus = await Corpus.load({ cwd: fixture.repo });
      const tracker = (await ChangeTracker.open(corpus, {
        env: fixture.env,
      }))!;
      const [first, second] = await Promise.all([
        tracker.review("branch"),
        tracker.review("branch"),
      ]);
      expect(second).toBe(first);

      tracker.invalidate();
      const overtaken = tracker.review("branch");
      tracker.invalidate();
      const fresh = tracker.review("branch");
      expect(await fresh).not.toBe(await overtaken);
      expect(await tracker.review("branch")).toBe(await fresh);
    });

    // Pages draw the branch's marks from the review alone, so the context the Changes page and a
    // changed document's small graph wait for is computed ahead of them; closing the viewer waits for
    // it, as git still running in the repository would keep its directory busy.
    it("computes the review and its context ahead of the pages, and says when it is done", async () => {
      const corpus = await Corpus.load({ cwd: fixture.repo });
      const tracker = (await ChangeTracker.open(corpus, {
        env: fixture.env,
      }))!;
      expect(tracker.cached("branch")).toBeUndefined();
      tracker.warm();
      await tracker.idle();
      const review = tracker.cached("branch");
      expect(review).toBeDefined();
      expect(await tracker.context(review!)).toBeDefined();
    });

    // Every block of a document the branch added is new; the line above the text says so once.
    it("marks no blocks on a document the branch added", async () => {
      const { body } = await get(port, "/doc/docs/added.md");
      expect(articleOf(body)).toContain(
        '<span class="changes-banner-text">Added in this branch · +3 −0</span>',
      );
      expect(articleOf(body)).not.toContain("data-change");
    });
  },
);

// The marked document of the branch above, edited once more without a commit, in a section the
// branch left alone: the branch then changes three blocks of it and the uncommitted work one.
describe.skipIf(!hasGit)(
  "a document's page on the uncommitted comparison (requires git on PATH)",
  () => {
    let viewer: RunningViewer;
    let port: number;

    beforeAll(async () => {
      const fixture = await documentBranch();
      const page = await readFile(
        path.join(fixture.repo, "docs", "page.md"),
        "utf8",
      );
      await fixture.write(
        "docs/page.md",
        page.replace("Nothing here moves.", "Nothing here moves, until now."),
      );
      viewer = await startViewer({
        cwd: fixture.repo,
        host: "127.0.0.1",
        port: 0,
        portExplicit: true,
        watch: false,
        gitEnv: fixture.env,
      });
      port = portOf(viewer);
    }, 60_000);

    afterAll(async () => {
      await viewer?.close();
    });

    const changedBlocks = (article: string) =>
      [
        ...article.matchAll(/<(p|li)[^>]*data-change="[a-z]+"[^>]*>([^<]+)</g),
      ].map((match) => match[2]);

    const outlineMarks = (body: string) => {
      const outline =
        /<nav class="outline"[\s\S]*?<\/nav>/.exec(body)?.[0] ?? "";
      return [
        ...outline.matchAll(
          /<a href="#([^"]+)">[^<]*(<span class="outline-change")?/g,
        ),
      ]
        .filter((match) => match[2] !== undefined)
        .map((match) => match[1]);
    };

    // The text on screen is the same file on both sides of the switch; only what is marked on it
    // moves, so a reader about to commit sees the one edit the commit would record.
    it("marks only the uncommitted edit on the text and in the outline", async () => {
      const uncommitted = (
        await get(port, "/doc/docs/page.md?compare=uncommitted")
      ).body;
      expect(articleOf(uncommitted)).toContain(
        '<span class="changes-banner-text">Modified since the last commit · +1 −1</span>',
      );
      expect(changedBlocks(articleOf(uncommitted))).toEqual([
        "Nothing here moves, until now.",
      ]);
      expect(outlineMarks(uncommitted)).toEqual(["unchanged"]);

      const branch = (await get(port, "/doc/docs/page.md")).body;
      expect(changedBlocks(articleOf(branch))).toEqual([
        "Write in the past tense.",
        "Nothing here moves, until now.",
      ]);
      expect(outlineMarks(branch)).toEqual(["intro", "steps", "unchanged"]);
    });

    it("shows the uncommitted diff alone in the source view", async () => {
      const article = articleOf(
        (await get(port, "/doc/docs/page.md?diff=source&compare=uncommitted"))
          .body,
      );
      expect(article).toContain("<ins>, until now</ins>");
      expect(article).not.toContain("<del>present</del>");
    });
  },
);

// A branch whose change reaches past the files it touched. Committed: a heading renamed in a hub a
// reader links into, a line inserted in code a notes page links to below and above the insertion, a
// paragraph inserted above a broken link, and a style guide CLAUDE.md eagerly imports grown. Not
// committed: a new broken link in the guide and a larger context budget in the config.
const CONTEXT_CONFIG = (maxTokens: number) =>
  `${JSON.stringify(
    {
      include: ["**/*.md"],
      rules: [
        { rule: "REF-001" },
        { rule: "REF-002" },
        {
          rule: "LLM-001",
          options: {
            entrypoints: ["CLAUDE.md"],
            maxTokensPerEntrypoint: maxTokens,
          },
        },
      ],
    },
    null,
    2,
  )}\n`;

const APP = `${Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n")}\n`;

async function contextBranch(): Promise<GitFixture> {
  const fixture = await makeRepo();
  await fixture.write("wastech-mdlint.config.json", CONTEXT_CONFIG(40));
  await fixture.write("CLAUDE.md", "# Rules\n\n@rules/style.md\n");
  await fixture.write("rules/style.md", "# Style\n\nShort.\n");
  await fixture.write("docs/hub.md", "# Hub\n\n## Setup\n\nText.\n");
  await fixture.write(
    "docs/reader.md",
    "# Reader\n\nSee [setup](hub.md#setup).\n",
  );
  await fixture.write(
    "docs/code.md",
    "# Code\n\nSee [start](../src/app.ts#L3-L4), [later](../src/app.ts#L10) and [top](../src/app.ts#L1).\n",
  );
  await fixture.write(
    "docs/guide.md",
    "# Guide\n\nSee [missing](nowhere.md).\n",
  );
  await fixture.write("src/app.ts", APP);
  fixture.commit("base");

  fixture.git("checkout", "-q", "-b", "feature");
  await fixture.write("docs/hub.md", "# Hub\n\n## Installation\n\nText.\n");
  await fixture.write(
    "src/app.ts",
    APP.replace("line 5\n", "line 5\ninserted\n"),
  );
  await fixture.write(
    "docs/guide.md",
    "# Guide\n\nA paragraph above.\n\nSee [missing](nowhere.md).\n",
  );
  await fixture.write(
    "rules/style.md",
    `# Style\n\n${"Write short sentences in the present tense. ".repeat(4)}\n`,
  );
  fixture.commit("feature work");

  await fixture.write(
    "docs/guide.md",
    "# Guide\n\nA paragraph above.\n\nSee [missing](nowhere.md).\n\nAnd [another](gone.md).\n",
  );
  await fixture.write("wastech-mdlint.config.json", CONTEXT_CONFIG(45));
  return fixture;
}

type Finding = { filePath: string; line: number; ruleId: string };

type ContextPayload = ChangesPayload & {
  config: (ChangesPayload["config"] & { findings: unknown }) | null;
  documents: (ChangedDocument & {
    context: {
      findings: { added: Finding[]; removed: Finding[] };
      size: {
        base: { tokens: number } | null;
        head: { tokens: number } | null;
      };
    } | null;
  })[];
  context: {
    findings: {
      added: { errors: number; warnings: number };
      removed: { errors: number; warnings: number };
    };
    eagerContext: {
      entrypoint: string;
      base?: number;
      head?: number;
      maxTokens: number;
    }[];
    affected: {
      findings: { path: string; added: Finding[] }[];
      codeLinks: {
        from: string;
        line: number;
        target: string;
        start: number;
        end: number;
      }[];
      linking: { path: string; targets: string[] }[];
    };
    notes: string[];
  } | null;
};

describe.skipIf(!hasGit)(
  "the context of a change (requires git on PATH)",
  () => {
    let fixture: GitFixture;
    let viewer: RunningViewer;
    let port: number;
    let api: ContextPayload;

    beforeAll(async () => {
      fixture = await contextBranch();
      viewer = await startViewer({
        cwd: fixture.repo,
        host: "127.0.0.1",
        port: 0,
        portExplicit: true,
        watch: false,
        gitEnv: fixture.env,
      });
      port = portOf(viewer);
      api = JSON.parse(
        (await get(port, "/api/changes")).body,
      ) as ContextPayload;
    }, 60_000);

    afterAll(async () => {
      await viewer?.close();
    });

    const document = (path: string) =>
      api.documents.find((entry) => entry.path === path);

    // The guide's old broken link moved down two lines under the new paragraph; mapped through the
    // diff it is the same finding, and only the uncommitted new link is new.
    it("follows a finding a change moved, and reports only what is new", () => {
      expect(
        document("docs/guide.md")?.context?.findings.added.map(
          (finding) => `${finding.ruleId} ${finding.line}`,
        ),
      ).toEqual(["REF-001 7"]);
      expect(document("docs/guide.md")?.context?.findings.removed).toEqual([]);
    });

    it("lists the unchanged documents the change reaches", () => {
      const affected = api.context!.affected;
      // CLAUDE.md did not change, but what it loads did: its budget finding names a new total. The
      // reader's link lost the heading it pointed at.
      expect(
        affected.findings.map(
          (entry) =>
            `${entry.path} ${entry.added.map((finding) => finding.ruleId).join(" ")}`,
        ),
      ).toEqual(["CLAUDE.md LLM-001", "docs/reader.md REF-002"]);
      // The insertion after line 5 moved line 10 and left lines 1 to 4 where they were.
      expect(affected.codeLinks).toEqual([
        {
          from: "docs/code.md",
          line: 3,
          target: "src/app.ts",
          start: 10,
          end: 10,
        },
      ]);
      expect(affected.linking).toContainEqual({
        path: "docs/reader.md",
        targets: ["docs/hub.md"],
      });
    });

    it("moves a document given a new error up, after every session's context", () => {
      expect(api.documents.map((entry) => entry.path)).toEqual([
        "rules/style.md",
        "docs/guide.md",
        "docs/hub.md",
      ]);
    });

    it("says what every session loads now against its budget", () => {
      const [eager] = api.context!.eagerContext;
      expect(eager).toMatchObject({ entrypoint: "CLAUDE.md", maxTokens: 45 });
      expect(eager!.head).toBeGreaterThan(eager!.base!);
    });

    // @boundary-guard host-parity
    // The page and `/api/changes` describe one context delta: the page's numbers are read back from
    // its words - the findings beside each row, every session's budget line, the affected documents
    // - and compared with the JSON, so a count worded on the page cannot drift from the data.
    it("shows on the page the same delta the API lists", async () => {
      const { body } = await get(port, "/changes");
      const list =
        /<nav class="changes-files"[\s\S]*?<\/nav>/.exec(body)?.[0] ?? "";
      const rows = [
        ...list.matchAll(
          /<a href="#[^"]*">([^<]+)<\/a>[\s\S]*?(?:<span class="change-findings"[^>]*>([^<]+)<\/span>)?<\/li>/g,
        ),
      ].map((match) => {
        const words = match[2] ?? "";
        const count = (pattern: RegExp) =>
          Number(pattern.exec(words)?.[1] ?? 0);
        return {
          path: match[1],
          errors: count(/\+(\d+) errors?/),
          warnings: count(/\+(\d+) warnings?/),
          removed: count(/−(\d+) findings?/),
        };
      });
      expect(rows).toEqual(
        api.documents.map((entry) => {
          const added = entry.context?.findings.added ?? [];
          const errors = added.filter(
            (finding) =>
              (finding as Finding & { severity: string }).severity === "error",
          ).length;
          return {
            path: entry.path,
            errors,
            warnings: added.length - errors,
            removed: entry.context?.findings.removed.length ?? 0,
          };
        }),
      );

      const eagerLines = [
        ...body.matchAll(
          /<p class="changes-eager[^"]*">([^ ]+) eager context (\d+) → (\d+) tokens \([^,]+, budget (\d+)\)<\/p>/g,
        ),
      ].map((match) => ({
        entrypoint: match[1],
        base: Number(match[2]),
        head: Number(match[3]),
        maxTokens: Number(match[4]),
      }));
      expect(eagerLines).toEqual(api.context!.eagerContext);

      const affected =
        /<section class="changes-affected"[\s\S]*?<\/section>/.exec(
          body,
        )?.[0] ?? "";
      const codeLinks = [
        ...affected.matchAll(
          /<a href="\/doc\/[^"]*">([^<]+)<\/a> line (\d+) → <a href="[^"]*">([^#<]+)#L(\d+)(?:-L(\d+))?<\/a>/g,
        ),
      ].map((match) => ({
        from: match[1],
        line: Number(match[2]),
        target: match[3],
        start: Number(match[4]),
        end: Number(match[5] ?? match[4]),
      }));
      expect(codeLinks).toEqual(api.context!.affected.codeLinks);
    });

    it("shows what the config change alone does on the config's card", async () => {
      const { body } = await get(port, "/changes");
      const card =
        /<section class="change-card" id="change\.wastech-mdlint\.config\.json">[\s\S]*?<\/section>/.exec(
          body,
        )?.[0];
      expect(card).toContain(
        "The config change alone, over the current documents: +1 warning, −1 finding",
      );
      expect(api.config?.findings).toMatchObject({
        added: [{ ruleId: "LLM-001", filePath: "CLAUDE.md" }],
        removed: [{ ruleId: "LLM-001", filePath: "CLAUDE.md" }],
      });
    });

    it("leaves uncommitted work out of the delta with commits only", async () => {
      const commits = JSON.parse(
        (await get(port, "/api/changes?compare=commits")).body,
      ) as ContextPayload;
      const guide = commits.documents.find(
        (entry) => entry.path === "docs/guide.md",
      );
      expect(guide?.context?.findings).toEqual({ added: [], removed: [] });
      // The budget the commits were linted with is the committed config's.
      expect(commits.context!.eagerContext[0]).toMatchObject({
        maxTokens: 40,
      });
      expect(commits.config).toBeNull();
    });

    // Compared with the last commit, the delta is what the uncommitted edits alone do: the guide's
    // new broken link, and none of what the branch's commits did - the heading the reader links to
    // and the code lines a document points at both changed in a commit.
    it("counts only the uncommitted edits in the delta with uncommitted work", async () => {
      const uncommitted = JSON.parse(
        (await get(port, "/api/changes?compare=uncommitted")).body,
      ) as ContextPayload;
      expect(uncommitted.documents.map((entry) => entry.path)).toEqual([
        "docs/guide.md",
      ]);
      expect(
        uncommitted.documents[0]?.context?.findings.added.map(
          (finding) => `${finding.ruleId} ${finding.line}`,
        ),
      ).toEqual(["REF-001 7"]);
      expect(
        uncommitted.context!.affected.findings.map((entry) => entry.path),
      ).not.toContain("docs/reader.md");
      expect(uncommitted.context!.affected.codeLinks).toEqual([]);
      expect(uncommitted.config).toMatchObject({
        path: "wastech-mdlint.config.json",
        status: "M",
      });
    });

    it("marks the change on the graph when asked, and only then", async () => {
      type View = {
        nodes: { path: string; change?: string }[];
        edges: { from: string; to: string; change?: string }[];
      };
      const marked = JSON.parse(
        (await get(port, "/api/graph?changes=1")).body,
      ) as View;
      const changeOf = (path: string) =>
        marked.nodes.find((node) => node.path === path)?.change;
      expect(changeOf("docs/hub.md")).toBe("M");
      expect(changeOf("docs/reader.md")).toBe("affected");
      expect(changeOf("docs/code.md")).toBe("affected");
      // The broken anchor is no link any more, and is drawn as one the branch removed.
      expect(marked.edges).toContainEqual({
        from: "docs/reader.md",
        to: "docs/hub.md",
        change: "removed",
      });
      const plain = JSON.parse((await get(port, "/api/graph")).body) as View;
      expect(plain.nodes.some((node) => node.change !== undefined)).toBe(false);
      expect((await get(port, "/graph?changes=1")).body).toContain(
        '<input type="checkbox" name="changes" value="1" checked>',
      );
    });

    it("filters the dashboard to changed documents and counts their findings", async () => {
      const result = JSON.parse(
        (await get(port, "/api/dashboard?changed=1")).body,
      ) as {
        query: { changed?: boolean };
        rows: {
          path: string;
          change: { status?: string; findingsAdded: number } | null;
        }[];
      };
      expect(result.query.changed).toBe(true);
      expect(
        result.rows.map((row) => `${row.change?.status} ${row.path}`),
      ).toEqual(["M docs/guide.md", "M docs/hub.md", "M rules/style.md"]);
      expect(
        result.rows.find((row) => row.path === "docs/guide.md")?.change,
      ).toMatchObject({ findingsAdded: 1 });
      const csv = (await get(port, "/api/dashboard?format=csv&changed=1")).body;
      expect(csv.split("\r\n")[0]).toMatch(
        /,change,findingsAdded,findingsRemoved$/,
      );
      const page = (await get(port, "/dashboard")).body;
      expect(page).toContain(
        '<input type="checkbox" name="changed" value="1"> Changed in this branch',
      );
    });
  },
);

describe.skipIf(!hasGit)(
  "Changes without a base (requires git on PATH)",
  () => {
    it("says why at startup and on the page, and serves everything else", async () => {
      const fixture = await featureBranch();
      const viewer = await startViewer({
        cwd: fixture.repo,
        host: "127.0.0.1",
        port: 0,
        portExplicit: true,
        watch: false,
        base: "no-such-branch",
        gitEnv: fixture.env,
      });
      try {
        const port = portOf(viewer);
        expect(viewer.notices).toEqual([
          'changes: "no-such-branch" does not name a commit in this repository. Check the name, or fetch the branch first.',
        ]);
        const page = await get(port, "/changes");
        expect(page.status).toBe(200);
        expect(page.body).toContain(
          '<p class="changes-unavailable">"no-such-branch" does not name a commit in this repository.</p>',
        );
        expect(
          JSON.parse((await get(port, "/api/changes")).body),
        ).toMatchObject({
          status: "unavailable",
          compare: "branch",
          reason: "base-not-found",
        });
        // The uncommitted comparison starts at the last commit, not at `--base`, so it still works,
        // and each answer names the comparison it is about.
        expect(
          JSON.parse(
            (await get(port, "/api/changes?compare=uncommitted")).body,
          ),
        ).toMatchObject({ status: "ready", compare: "uncommitted" });
        expect((await get(port, "/doc/README.md")).status).toBe(200);
        // A filter that cannot apply says so rather than showing every document, or none.
        const dashboard = await get(port, "/api/dashboard?changed=1");
        expect(dashboard.status).toBe(400);
        expect(JSON.parse(dashboard.body)).toEqual({
          error:
            "There is no branch to compare: the Changed filter needs a git work tree and a base branch.",
        });
        const plain = JSON.parse((await get(port, "/api/dashboard")).body) as {
          rows: object[];
        };
        expect(plain.rows[0]).not.toHaveProperty("change");
      } finally {
        await viewer.close();
      }
    }, 60_000);
  },
);

// Work that starts from `develop`: `develop` adds a document of its own, and the feature branch made
// from it edits another. The config names `develop` as the base, so the review holds the feature's
// edit alone, where the guess - `main` - would also count everything `develop` added.
async function developBranch(): Promise<GitFixture> {
  const fixture = await makeRepo();
  await fixture.write(
    "wastech-mdlint.config.json",
    `${JSON.stringify({ git: { base: "develop" }, rules: [] })}\n`,
  );
  await fixture.write("docs/guide.md", "# Guide\n\nOld text.\n");
  fixture.commit("base");
  fixture.git("checkout", "-q", "-b", "develop");
  await fixture.write("docs/dev.md", "# Dev\n\nFrom develop.\n");
  fixture.commit("develop work");
  fixture.git("checkout", "-q", "-b", "feature");
  await fixture.write("docs/guide.md", "# Guide\n\nNew text.\n");
  return fixture;
}

describe.skipIf(!hasGit)(
  "a base the config names (requires git on PATH)",
  () => {
    it("compares with git.base, says so, and lets --base name another for the run", async () => {
      const fixture = await developBranch();
      const configured = await startViewer({
        cwd: fixture.repo,
        host: "127.0.0.1",
        port: 0,
        portExplicit: true,
        watch: false,
        gitEnv: fixture.env,
      });
      try {
        const port = portOf(configured);
        const api = JSON.parse(
          (await get(port, "/api/changes")).body,
        ) as ChangesPayload;
        expect(api.base).toMatchObject({ ref: "develop", source: "config" });
        expect(api.documents.map((entry) => entry.path)).toEqual([
          "docs/guide.md",
        ]);
        expect((await get(port, "/changes")).body).toContain(
          "Compared with <code>develop</code>, the config's <code>git.base</code>, at its tip",
        );
      } finally {
        await configured.close();
      }

      const given = await startViewer({
        cwd: fixture.repo,
        host: "127.0.0.1",
        port: 0,
        portExplicit: true,
        watch: false,
        base: "main",
        gitEnv: fixture.env,
      });
      try {
        const port = portOf(given);
        const api = JSON.parse(
          (await get(port, "/api/changes")).body,
        ) as ChangesPayload;
        expect(api.base).toMatchObject({ ref: "main", source: "given" });
        expect(api.documents.map((entry) => entry.path)).toEqual([
          "docs/dev.md",
          "docs/guide.md",
        ]);
        // Named on the command line, and said to be: the config's base is not the one in use.
        expect((await get(port, "/changes")).body).toContain(
          "Compared with <code>main</code>, named with <code>--base</code>, at its tip",
        );
      } finally {
        await given.close();
      }
    }, 60_000);
  },
);

describe.skipIf(!hasGit)("a watched repository (requires git on PATH)", () => {
  // Every document page asked git whether `HEAD` or the base had moved - one process each, most of
  // the time the page took - although almost always nothing had. Where git's `HEAD` and refs are
  // watched, the kept review answers without asking, the watcher's report drops it once git really
  // moved, and a watch that is lost puts the check on every request back.
  it("keeps the review without asking git until the watcher says git moved", async () => {
    const fixture = await featureBranch();
    const corpus = await Corpus.load({ cwd: fixture.repo });
    const tracker = (await ChangeTracker.open(corpus, {
      env: fixture.env,
      watched: true,
    }))!;
    const first = await tracker.review("branch");
    fixture.git("commit", "-q", "--allow-empty", "-m", "nothing changed");
    expect(await tracker.review("branch")).toBe(first);

    expect(await tracker.gitMoved()).toEqual([
      "branch",
      "commits",
      "uncommitted",
    ]);
    const second = await tracker.review("branch");
    expect(second).not.toBe(first);
    // Nothing moved since: a report from the watcher, such as another branch's ref, changes nothing.
    expect(await tracker.gitMoved()).toEqual([]);
    expect(await tracker.review("branch")).toBe(second);

    tracker.watchLost();
    fixture.git("commit", "-q", "--allow-empty", "-m", "unwatched");
    expect(await tracker.review("branch")).not.toBe(second);
  }, 60_000);

  // The open pages are told which comparisons moved, so a page reloads only when its own did, and the
  // one the reader's pages show is computed again at once, so the next page draws its tree from it
  // without waiting for git. Every comparison ends at or starts from HEAD, so a commit moves all of
  // them; the base branch moving - a fetch - moves the branch's and the commits' and leaves the
  // uncommitted work's. Each is named whether or not this server keeps it ready: another tab may
  // show one it keeps nothing of - commits only here - and must still hear that its list moved.
  it("tells which comparisons a move of git changed, and has the shown one ready", async () => {
    const fixture = await featureBranch();
    const corpus = await Corpus.load({ cwd: fixture.repo });
    const tracker = (await ChangeTracker.open(corpus, {
      env: fixture.env,
      watched: true,
    }))!;
    tracker.show("uncommitted");
    const branch = await tracker.review("branch");
    const uncommitted = await tracker.review("uncommitted");

    fixture.git("branch", "-f", "main", "HEAD");
    expect(await tracker.gitMoved()).toEqual(["branch", "commits"]);
    expect(tracker.cached("branch")).not.toBe(branch);
    expect(tracker.cached("uncommitted")).toBe(uncommitted);

    fixture.commit("commit the work");
    expect(await tracker.gitMoved()).toEqual([
      "branch",
      "commits",
      "uncommitted",
    ]);
    expect(tracker.cached("uncommitted")).toMatchObject({ documents: [] });
  }, 60_000);

  // A review running when a commit lands may have read the base before it and the head after it.
  // Once the watcher has reported the move it must be neither kept nor joined: kept, it would be
  // answered without asking git again, and the uncommitted comparison - whose base is `HEAD` - would
  // go on listing the edits just committed as not committed yet.
  it("keeps no review that was running when git moved", async () => {
    const fixture = await featureBranch();
    const corpus = await Corpus.load({ cwd: fixture.repo });
    const tracker = (await ChangeTracker.open(corpus, {
      env: fixture.env,
      watched: true,
    }))!;
    const overtaken = tracker.review("uncommitted");
    fixture.commit("commit the work");
    await tracker.gitMoved();
    const fresh = await tracker.review("uncommitted");
    expect(fresh).not.toBe(await overtaken);
    expect(fresh).toMatchObject({ documents: [] });
    if ("set" in fresh) {
      expect(fresh.set.head).toBe(fresh.set.base.commit);
      expect(fresh.config).toBeUndefined();
    }
  }, 60_000);
});

describe.skipIf(!hasGit)("the bin with --base (requires git on PATH)", () => {
  // @boundary-guard installed-bin-spawn
  // A `--base` that names nothing must reach the user as a line on stderr from the process they
  // started, and must not stop the viewer: an in-process call cannot show either.
  it("prints a base that names nothing and still serves", async () => {
    const fixture = await featureBranch();
    const child = spawn(
      process.execPath,
      [
        binPath,
        fixture.repo,
        "--port",
        "0",
        "--no-watch",
        "--base",
        "no-such-branch",
      ],
      { windowsHide: true, env: fixture.env },
    );
    try {
      let stderr = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => (stderr += chunk));
      const url = await new Promise<string>((resolve, reject) => {
        let output = "";
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (chunk: string) => {
          output += chunk;
          const match = /at (http:\/\/127\.0\.0\.1:\d+\/)/.exec(output);
          if (match !== null) {
            resolve(match[1]!);
          }
        });
        child.on("exit", (code) =>
          reject(new Error(`exited ${String(code)} before serving`)),
        );
      });
      const response = await fetch(new URL("changes", url));
      expect(response.status).toBe(200);
      expect(stderr).toContain(
        'wastech-mdlint-viewer: changes: "no-such-branch" does not name a commit in this repository.',
      );
    } finally {
      child.kill();
      await rm(fixture.dir, { recursive: true, force: true }).catch(
        () => undefined,
      );
    }
  }, 60_000);
});
