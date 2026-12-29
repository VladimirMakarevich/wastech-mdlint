import type { IncomingMessage } from "node:http";

import { toHtml } from "hast-util-to-html";
import { describe, expect, it } from "vitest";

import { renderChangeBanner } from "../src/change-banner.js";
import type { DocumentReview } from "../src/changes.js";
import {
  choiceOfSwitch,
  cookieText,
  readRemembered,
  madeChoices,
  rememberChoice,
  rememberedChanged,
  scopeChoices,
  withPageChoices,
} from "../src/client/view-memory-model.js";
import {
  rememberedView,
  shownCompare,
  viewCookieName,
  withRememberedScope,
  withRememberedView,
} from "../src/view-memory.js";

// The page script writes the cookie and the server reads it, from two builds that cannot share a
// module; these hold the two halves to one format, and pin what each half decides on its own.

const params = (query: string) => new URLSearchParams(query);

describe("the remembered switch choices", () => {
  // One name per repository, whichever port it is served on, and a different one for another
  // repository: a cookie is shared by every port of a host, and the port a browser sees is not
  // always the one the server listens on.
  it("names the cookie after the repository, without telling its path", () => {
    const name = viewCookieName("/home/someone/projects/docs");
    expect(name).toMatch(/^wastech-view-[0-9a-f]{16}$/);
    expect(name).not.toContain("someone");
    expect(viewCookieName("/home/someone/projects/docs")).toBe(name);
    expect(viewCookieName("/home/someone/projects/other")).not.toBe(name);
  });

  // A click remembers the clicked switch's choice alone: the address it leads to names the page's
  // other choices too, such as a baseline the page fell back to, which the reader did not choose.
  it("takes from a click only the choice of the switch clicked", () => {
    const href = "/doc/a.md?diff=source&since=base&compare=uncommitted";
    expect(choiceOfSwitch(["changes-view", "segmented"], href)).toEqual([
      "diff",
      "source",
    ]);
    // The comparison's switch above the tree, on a document's page and on any other: a dashboard's
    // address names its filters too, which are no choice to carry.
    expect(choiceOfSwitch(["tree-compare"], href)).toEqual([
      "compare",
      "uncommitted",
    ]);
    expect(
      choiceOfSwitch(
        ["tree-compare"],
        "/dashboard?folder=docs&compare=commits",
      ),
    ).toEqual(["compare", "commits"]);
    expect(choiceOfSwitch(["changes-since"], href)).toEqual(["since", "base"]);
    // The header's sections, and a value nothing reads, are no choice.
    expect(choiceOfSwitch(["section-nav"], "/changes")).toBeUndefined();
    expect(
      choiceOfSwitch(["changes-view"], "/doc/a.md?diff=raw"),
    ).toBeUndefined();
  });

  it("puts a choice just made in place of the remembered one, in one order", () => {
    expect(
      rememberChoice(params("diff=source&compare=uncommitted&since=junk"), [
        "compare",
        "branch",
      ]).toString(),
    ).toBe("compare=branch&diff=source");
  });

  // Written into the address of a page opened without them, so a reload and n/p keep showing that
  // page's choices; nothing to write where the address named them, or named the comparison in its
  // older form.
  it("writes into an address only the choices it left out", () => {
    const page = params("diff=source&since=review&compare=uncommitted");
    expect(withPageChoices(params("blame=1"), page)?.toString()).toBe(
      "blame=1&diff=source&since=review&compare=uncommitted",
    );
    expect(
      withPageChoices(params("diff=off&worktree=0"), page)?.toString(),
    ).toBe("diff=off&worktree=0&since=review");
    expect(withPageChoices(page, page)).toBeUndefined();
  });

  // Written by the page script, read back by the server: the same choices on both sides, and none
  // from another repository's cookie.
  it("reads back on the server what the page script wrote", () => {
    const name = viewCookieName("/repo");
    const choices = params("compare=uncommitted&diff=off");
    const written = cookieText(name, choices);
    expect(written).toMatch(/; Path=\/; Max-Age=\d+; SameSite=Strict$/);
    const header = `theme=dark; ${written.split(";")[0]!}`;
    expect(rememberedView(header, name)?.toString()).toBe(choices.toString());
    expect(readRemembered(header, name).toString()).toBe(choices.toString());
    const other = viewCookieName("/other");
    expect(rememberedView(header, other)).toBeUndefined();
    expect(readRemembered(header, other).toString()).toBe("");
    // A value that does not decode is no choice at all.
    expect(rememberedView(`${name}=%E0%A4%A`, name)).toBeUndefined();
  });

  it("fills in only what the address leaves out", () => {
    const name = viewCookieName("/repo");
    const request = {
      headers: {
        cookie: `${name}=${encodeURIComponent(
          "compare=uncommitted&since=review&diff=source",
        )}`,
      },
    } as unknown as IncomingMessage;
    expect(
      withRememberedView(request, params("diff=off&blame=1"), name).toString(),
    ).toBe("diff=off&blame=1&compare=uncommitted&since=review");
    // The older commits-only address names the comparison, so nothing stands in for it.
    expect(
      withRememberedView(request, params("worktree=0"), name).get("compare"),
    ).toBeNull();
  });

  // Every page - not only the Changes page and a document's - shows one comparison, read the same
  // way, so its tree, its count and its content never describe two.
  it("gives every page one comparison: the address's, else the last choice, else the branch", () => {
    const name = viewCookieName("/repo");
    const remembered = {
      headers: {
        cookie: `${name}=${encodeURIComponent("compare=uncommitted&diff=off")}`,
      },
    } as unknown as IncomingMessage;
    const fresh = { headers: {} } as unknown as IncomingMessage;
    expect(shownCompare(remembered, params("folder=docs"), name)).toBe(
      "uncommitted",
    );
    expect(shownCompare(remembered, params("compare=commits"), name)).toBe(
      "commits",
    );
    expect(shownCompare(remembered, params("worktree=0"), name)).toBe(
      "commits",
    );
    expect(shownCompare(fresh, params("q=x"), name)).toBe("branch");
    expect(shownCompare(remembered, params(""), viewCookieName("/other"))).toBe(
      "branch",
    );
  });
});

describe("the folder and the changed-only choice the graph and the dashboard share", () => {
  const name = viewCookieName("/repo");
  const withCookie = (choices: string) =>
    ({
      headers: { cookie: `${name}=${encodeURIComponent(choices)}` },
    }) as unknown as IncomingMessage;
  const anyFolder = {
    selection: ["folder", "changed", "severity", "sort", "dir"],
    changesParam: "changed",
    accepts: () => true,
  } as const;

  // One form makes several choices at once - the graph's picker and its changes box - and a folder is
  // any text, while `changed` takes only its two values.
  it("remembers several choices at once, the folder as written", () => {
    expect(
      rememberChoice(
        params("compare=uncommitted&changed=1&folder=old"),
        ["folder", "docs/api"],
        ["changed", "0"],
      ).toString(),
    ).toBe("compare=uncommitted&folder=docs%2Fapi&changed=0");
    expect(
      rememberChoice(params("changed=yes"), ["folder", ""]).toString(),
    ).toBe("folder=");
    expect(rememberedChanged(params("changed=1"))).toBe(true);
    expect(rememberedChanged(params("changed=0"))).toBe(false);
  });

  // The scripts build addresses that leave an empty field out, so a folder the address does not name
  // is "All documents", and an unticked box is off - both choices, not choices left open. Outside a
  // git work tree there is no changed filter, and only the folder is a choice.
  it("reads a page's whole scope from the address its script asks for", () => {
    expect(scopeChoices(params("folder=docs&changed=1"), "changed")).toEqual([
      ["folder", "docs"],
      ["changed", "1"],
    ]);
    expect(scopeChoices(params("focus=a.md"), "changes")).toEqual([
      ["folder", ""],
      ["changed", "0"],
    ]);
    expect(scopeChoices(params("folder=docs&changes=1"), undefined)).toEqual([
      ["folder", "docs"],
    ]);
  });

  // Only an address naming none of the page's selection is filled in - the comparison and the
  // graph's focus are not part of it - and then with a folder and a filter that show something other
  // than the bare page: an empty folder and a filter turned off add nothing.
  it("fills in an address that names none of the page's selection", () => {
    const request = withCookie("folder=docs&changed=1&compare=commits");
    expect(
      withRememberedScope(request, params("focus=a.md&compare=branch"), name, {
        selection: ["folder", "changes"],
        changesParam: "changes",
        accepts: () => true,
      }).toString(),
    ).toBe("focus=a.md&compare=branch&folder=docs&changes=1");
    expect(
      withRememberedScope(
        withCookie("folder=&changed=0"),
        params(""),
        name,
        anyFolder,
      ).toString(),
    ).toBe("");
  });

  // An address naming any of the selection states all of it: a folder it leaves out is every
  // document and a filter it leaves out is off, as a GET form sends an unticked box, a page's own
  // sort link leaves the defaults out, and a shared link names only what its sender chose.
  it("leaves an address that names part of the selection as it is", () => {
    const request = withCookie("folder=docs&changed=1");
    for (const query of ["folder=", "severity=error", "sort=bytes&dir=asc"]) {
      expect(
        withRememberedScope(request, params(query), name, anyFolder).toString(),
        query,
      ).toBe(query);
    }
  });

  // A remembered folder deleted since, or one leaving out the document the graph focuses, is no
  // choice; nor is the filter where there are no changes to keep to.
  it("drops a remembered choice the page cannot show", () => {
    expect(
      withRememberedScope(
        withCookie("folder=gone&changed=1"),
        params(""),
        name,
        {
          selection: ["folder"],
          changesParam: undefined,
          accepts: (folder) => folder !== "gone",
        },
      ).toString(),
    ).toBe("");
    expect(
      withRememberedScope(
        { headers: {} } as unknown as IncomingMessage,
        params(""),
        name,
        anyFolder,
      ).toString(),
    ).toBe("");
  });

  // A form shows every field, so the scripts remember only the fields the reader changed since the
  // page was drawn: ticking the graph's box on a page where the server set the remembered folder
  // aside must not save "All documents" over it.
  it("remembers from a form only what changed since it was drawn", () => {
    const drawn = new Map([
      ["folder", ""],
      ["changed", "0"],
    ]);
    expect(
      madeChoices(drawn, [
        ["folder", ""],
        ["changed", "1"],
      ]),
    ).toEqual([["changed", "1"]]);
    expect(
      madeChoices(drawn, [
        ["folder", ""],
        ["changed", "1"],
      ]),
    ).toEqual([]);
  });

  // The Changes page and a document read only the comparison and its switches from the same cookie,
  // never the dashboard's folder or filter, which mean nothing there.
  it("keeps the folder and the filter off the pages they do not narrow", () => {
    expect(
      withRememberedView(
        withCookie("folder=docs&changed=1&diff=off"),
        params(""),
        name,
      ).toString(),
    ).toBe("diff=off");
  });
});

// The uncommitted comparison can fail where the branch's does not - git refusing to read `HEAD`, say.
// The line above the document then says why, rather than claim the document has no uncommitted
// changes, and its way back leads to the list that has the document's card.
describe("a document's line when the uncommitted work cannot be compared", () => {
  it("gives git's reason, and leads back to the list the document is on", () => {
    const html = toHtml(
      renderChangeBanner(
        {
          compare: "uncommitted",
          review: undefined,
          problem:
            "The uncommitted work cannot be compared: HEAD has no commits yet.",
          marked: {
            review: { path: "docs/a.md" } as DocumentReview,
            compare: "branch",
          },
        },
        { view: "rendered", compare: "uncommitted" },
      ),
    );
    expect(html).toContain(
      '<span class="changes-banner-text">The uncommitted work cannot be compared: HEAD has no commits yet.</span>',
    );
    expect(html).not.toContain("No uncommitted changes");
    expect(html).toContain(
      'href="/changes?compare=branch&#x26;since=base#change.docs%2Fa.md"',
    );
  });
});
