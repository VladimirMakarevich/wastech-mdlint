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

type Response = { status: number; body: string; location?: string };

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
          resolve({
            status: incoming.statusCode ?? 0,
            body,
            ...(incoming.headers.location === undefined
              ? {}
              : { location: incoming.headers.location }),
          }),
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

    // A page opened with none of its filters named - the header's Graph and Dashboard links - is sent
    // on to the address naming the remembered folder and filter, so what it shows is in its address
    // and a reload, Back or a copied link keeps it. That page shows exactly what the address naming
    // them shows when typed: the dashboard's rows, the graph's summary and its list of documents.
    it("sends both pages on to the folder and the filter last chosen on either", async () => {
      const remembered = cookie("folder=docs&changed=1");

      const sent = await get(port, "/dashboard?compare=branch", remembered);
      expect(sent.status).toBe(302);
      expect(sent.location).toBe(
        "/dashboard?compare=branch&folder=docs&changed=1",
      );
      const dashboard = (await get(port, sent.location!, remembered)).body;
      expect(chosenFolder(dashboard)).toBe("docs");
      expect(isChecked(dashboard, "changed")).toBe(true);
      const results = (body: string) =>
        /<div class="dashboard-results"[\s\S]*?<\/table>/.exec(body)?.[0];
      expect(results(dashboard)).toContain("docs/guide.md");
      expect(results(dashboard)).not.toContain("docs/api/index.md");
      expect(results(dashboard)).not.toContain("notes/todo.md");

      const graph = await get(port, "/graph", remembered);
      expect(graph.status).toBe(302);
      expect(graph.location).toBe("/graph?folder=docs&changes=1");
      const view = (body: string) =>
        /<p class="graph-summary">[\s\S]*$/.exec(body)?.[0];
      const shown = (await get(port, graph.location!, remembered)).body;
      expect(chosenFolder(shown)).toBe("docs");
      expect(isChecked(shown, "changes")).toBe(true);
      expect(view(shown)).toBe(view((await get(port, graph.location!)).body));
    });

    // An address naming any filter states the whole selection: a folder it leaves out is every
    // document, and a filter it leaves out is off - which is how a GET form sends "All documents"
    // and an unticked box, and how a shared link names only what its sender chose.
    it("shows exactly what an address naming a filter names", async () => {
      const remembered = cookie("folder=docs&changed=1");
      for (const address of [
        "/dashboard?folder=",
        "/dashboard?severity=error",
        "/graph?folder=",
      ]) {
        const page = await get(port, address, remembered);
        expect(page.status, address).toBe(200);
        expect(chosenFolder(page.body), address).toBe("");
        expect(
          isChecked(
            page.body,
            address.startsWith("/graph") ? "changes" : "changed",
          ),
          address,
        ).toBe(false);
      }
      // Nothing remembered that shows anything but the bare page: no redirect.
      expect(
        (await get(port, "/dashboard", cookie("folder=&changed=0"))).status,
      ).toBe(200);
    });

    // A remembered folder deleted since is no choice - not the 400 a mistyped address gets - and the
    // graph opened from a document outside the remembered folder shows every document, rather than
    // that document greyed out as outside the view.
    it("leaves out a remembered folder the page cannot show", async () => {
      const gone = await get(port, "/dashboard", cookie("folder=gone"));
      expect(gone.status).toBe(200);
      expect(chosenFolder(gone.body)).toBe("");
      const focused = await get(
        port,
        "/graph?focus=README.md",
        cookie("folder=docs"),
      );
      expect(focused.status).toBe(200);
      expect(chosenFolder(focused.body)).toBe("");
      expect(focused.body).not.toContain("is not in this folder");
      expect(
        (await get(port, "/graph?focus=docs%2Fguide.md", cookie("folder=docs")))
          .location,
      ).toBe("/graph?focus=docs%2Fguide.md&folder=docs");
    });

    // Without the page script nothing is remembered, and a sort link drawn for every document stays
    // on every document: the one back to the default sort names the empty folder, since an address
    // naming nothing the dashboard selects by would be filled in from the cookie.
    it("draws a sort link back to the defaults that keeps every document", async () => {
      const page = (await get(port, "/dashboard?sort=bytes&dir=desc")).body;
      expect(page).toContain(
        'class="dashboard-sort" href="/dashboard?compare=branch&#x26;folder=">',
      );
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

  it("names the cookie on every page and sends both pages on to the folder", async () => {
    const search = (await get(port, "/search?q=x")).body;
    expect(search).not.toContain('name="wastech-compare"');
    const name = cookieNameOf(search) ?? "";
    expect(name).not.toBe("");
    const remembered = {
      Cookie: `${name}=${encodeURIComponent("folder=docs&changed=1")}`,
    };
    expect((await get(port, "/dashboard", remembered)).location).toBe(
      "/dashboard?folder=docs",
    );
    expect((await get(port, "/graph", remembered)).location).toBe(
      "/graph?folder=docs",
    );
  });
});
