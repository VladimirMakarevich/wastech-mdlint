import { mkdir, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { assertBuilt } from "../../core/test/support/assert-built.js";
import {
  type GitFixture,
  hasGit,
  makeRepo,
  tempDir,
} from "../../core/test/support/git-fixture.js";
import { startViewer, type RunningViewer } from "../src/server.js";

// The choices a reader makes on one page and expects on the next: the folder the graph and the
// dashboard narrow to, which was two separate choices that neither page carried to the other; the
// changed-only filter, which was three controls - the tree's switch, the dashboard's filter, the
// graph's rings - each keeping its own state; and the display settings for a document's text, which
// restyled the main column of every page. Read here through real requests, as a browser sends them
// with the repository's cookie, since what the server fills in from it is the whole behavior.

// The server loads from source here, but the page script it serves is only ever compiled output.
assertBuilt(
  fileURLToPath(new URL("../dist/client/viewer.js", import.meta.url)),
  fileURLToPath(new URL("../src/client/viewer.ts", import.meta.url)),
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

const cookieNameOf = (body: string) =>
  /<meta name="wastech-view-cookie" content="([^"]+)">/.exec(body)?.[1];

// The option a page's folder picker shows as chosen, read from its markup.
const chosenFolder = (body: string) => {
  const picker =
    /<select name="folder">([\s\S]*?)<\/select>/.exec(body)?.[1] ?? "";
  return /<option value="([^"]*)" selected>/.exec(picker)?.[1];
};

const isChecked = (body: string, name: string) =>
  new RegExp(`<input type="checkbox" name="${name}" value="1" checked>`).test(
    body,
  );

const mainOf = (body: string) => /<main [^>]*>/.exec(body)?.[0] ?? "";

describe.skipIf(!hasGit)(
  "the folder and the changed filter, shared by the graph and the dashboard (requires git on PATH)",
  () => {
    let fixture: GitFixture;
    let viewer: RunningViewer;
    let port: number;
    let cookie: (choices: string) => Record<string, string>;

    beforeAll(async () => {
      fixture = await makeRepo();
      await fixture.write("README.md", "# Fixture\n\n[Guide](docs/guide.md)\n");
      await fixture.write("docs/guide.md", "# Guide\n\n[API](api/index.md)\n");
      await fixture.write(
        "docs/api/index.md",
        "# API\n\n[Guide](../guide.md)\n",
      );
      await fixture.write("notes/todo.md", "# Todo\n");
      fixture.commit("base");
      fixture.git("checkout", "-q", "-b", "feature");
      await fixture.write("docs/guide.md", "# Guide\n\nEdited.\n");
      await fixture.write("notes/todo.md", "# Todo\n\nEdited.\n");
      fixture.commit("feature work");
      viewer = await startViewer({
        cwd: fixture.repo,
        host: "127.0.0.1",
        port: 0,
        portExplicit: true,
        watch: false,
        gitEnv: fixture.env,
      });
      port = portOf(viewer);
      // The review is computed on first use; asked for once here, every page below draws from it.
      await get(port, "/api/changes");
      const name = cookieNameOf((await get(port, "/search?q=x")).body) ?? "";
      expect(name).not.toBe("");
      cookie = (choices) => ({
        Cookie: `${name}=${encodeURIComponent(choices)}`,
      });
    }, 60_000);

    afterAll(async () => {
      await viewer?.close();
    });

    // A page whose address leaves the folder and the filter out shows the remembered ones, and shows
    // exactly what the address naming them would - the dashboard's rows, the graph's summary and its
    // list of documents - so the cookie is one way to state a selection, not a second selection
    // computed apart. Compared against a different formulation: the explicit address.
    it("opens both pages on the folder and the filter last chosen on either", async () => {
      const remembered = cookie("folder=docs&changed=1");

      const dashboard = (await get(port, "/dashboard", remembered)).body;
      expect(chosenFolder(dashboard)).toBe("docs");
      expect(isChecked(dashboard, "changed")).toBe(true);
      const results = (body: string) =>
        /<div class="dashboard-results"[\s\S]*?<\/table>/.exec(body)?.[0];
      const named = (
        await get(port, "/dashboard?folder=docs&changed=1&compare=branch")
      ).body;
      expect(results(dashboard)).toBeDefined();
      expect(results(dashboard)).toBe(results(named));
      expect(results(dashboard)).toContain("docs/guide.md");
      expect(results(dashboard)).not.toContain("docs/api/index.md");
      expect(results(dashboard)).not.toContain("notes/todo.md");

      const graph = (await get(port, "/graph", remembered)).body;
      expect(chosenFolder(graph)).toBe("docs");
      expect(isChecked(graph, "changes")).toBe(true);
      const view = (body: string) =>
        /<p class="graph-summary">[\s\S]*$/.exec(body)?.[0];
      expect(view(graph)).toBe(
        view(
          (await get(port, "/graph?folder=docs&changes=1&compare=branch")).body,
        ),
      );
    });

    // The address always wins: `folder=` is the reader asking for every document, and a filter the
    // reader turned off is remembered as off.
    it("shows what the address names over what is remembered", async () => {
      const remembered = cookie("folder=docs&changed=1");
      const all = (await get(port, "/dashboard?folder=", remembered)).body;
      expect(chosenFolder(all)).toBe("");
      expect(isChecked(all, "changed")).toBe(true);
      const off = (await get(port, "/graph", cookie("folder=notes&changed=0")))
        .body;
      expect(chosenFolder(off)).toBe("notes");
      expect(isChecked(off, "changes")).toBe(false);
    });

    // A remembered folder deleted since is no choice - not the 400 a mistyped address gets - and the
    // graph opened from a document outside the remembered folder shows every document, rather than
    // that document greyed out as outside the view.
    it("leaves out a remembered folder the page cannot show", async () => {
      const gone = await get(port, "/dashboard", cookie("folder=gone"));
      expect(gone.status).toBe(200);
      expect(chosenFolder(gone.body)).toBe("");
      const focused = (
        await get(port, "/graph?focus=README.md", cookie("folder=docs"))
      ).body;
      expect(chosenFolder(focused)).toBe("");
      expect(focused).not.toContain("is not in this folder");
      const inside = (
        await get(port, "/graph?focus=docs%2Fguide.md", cookie("folder=docs"))
      ).body;
      expect(chosenFolder(inside)).toBe("docs");
    });

    // The settings for a document's text apply where a document's text is shown; the stylesheet keys
    // that on this class, and resets them everywhere else.
    it("marks only the pages that show a document's text as reading pages", async () => {
      for (const address of ["/doc/README.md", "/changes"]) {
        expect(mainOf((await get(port, address)).body), address).toContain(
          "is-reading",
        );
      }
      for (const address of [
        "/graph",
        "/dashboard",
        "/config",
        "/search?q=x",
        "/folder/docs/",
      ]) {
        expect(mainOf((await get(port, address)).body), address).not.toContain(
          "is-reading",
        );
      }
    });
  },
);

// Outside a git work tree there is no comparison and no changed filter, but the folder is still one
// choice for both pages, so every page names the cookie it is kept in.
describe("the shared folder outside a git work tree", () => {
  let dir: string;
  let viewer: RunningViewer;
  let port: number;

  beforeAll(async () => {
    dir = await tempDir();
    await mkdir(path.join(dir, "docs"), { recursive: true });
    await writeFile(path.join(dir, "README.md"), "# Fixture\n");
    await writeFile(path.join(dir, "docs", "guide.md"), "# Guide\n");
    viewer = await startViewer({
      cwd: dir,
      host: "127.0.0.1",
      port: 0,
      portExplicit: true,
      watch: false,
    });
    port = portOf(viewer);
  }, 60_000);

  afterAll(async () => {
    await viewer?.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("names the cookie on every page and fills in the folder from it", async () => {
    const search = (await get(port, "/search?q=x")).body;
    expect(search).not.toContain('name="wastech-compare"');
    const name = cookieNameOf(search) ?? "";
    expect(name).not.toBe("");
    const remembered = {
      Cookie: `${name}=${encodeURIComponent("folder=docs&changed=1")}`,
    };
    const dashboard = await get(port, "/dashboard", remembered);
    expect(dashboard.status).toBe(200);
    expect(chosenFolder(dashboard.body)).toBe("docs");
    expect(chosenFolder((await get(port, "/graph", remembered)).body)).toBe(
      "docs",
    );
  });
});
