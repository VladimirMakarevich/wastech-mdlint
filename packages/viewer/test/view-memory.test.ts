import type { IncomingMessage } from "node:http";

import { describe, expect, it } from "vitest";

import {
  chosenInAddress,
  cookieName,
  cookieText,
  readRemembered,
  rememberChoices,
  VIEW_COOKIE_PREFIX as CLIENT_PREFIX,
} from "../src/client/view-memory-model.js";
import {
  rememberedView,
  VIEW_COOKIE_PREFIX as SERVER_PREFIX,
  withRememberedView,
} from "../src/view-memory.js";

// The page script writes the cookie and the server reads it, from two builds that cannot share a
// module; these hold the two halves to one name and one format.

const params = (query: string) => new URLSearchParams(query);

describe("the remembered switch choices", () => {
  it("names the cookie the same way on both sides", () => {
    expect(CLIENT_PREFIX).toBe(SERVER_PREFIX);
  });

  it("takes from an address only the choices it knows, with their known values", () => {
    expect(
      chosenInAddress(
        params("compare=uncommitted&diff=source&since=review&blame=1"),
      ).toString(),
    ).toBe("compare=uncommitted&since=review&diff=source");
    expect(
      chosenInAddress(params("compare=everything&diff=raw")).toString(),
    ).toBe("");
    // Commits-only as it was asked for before there were three modes.
    expect(chosenInAddress(params("worktree=0")).toString()).toBe(
      "compare=commits",
    );
    expect(
      chosenInAddress(params("compare=uncommitted&worktree=0")).toString(),
    ).toBe("compare=uncommitted");
  });

  it("puts the choices just made in place of the remembered ones, in one order", () => {
    expect(
      rememberChoices(
        params("diff=source&compare=uncommitted&since=junk"),
        params("compare=branch"),
      ).toString(),
    ).toBe("compare=branch&diff=source");
  });

  // Written by the page script, read back by the server: the same choices on both sides, and none
  // from a cookie of another viewer's port.
  it("reads back on the server what the page script wrote", () => {
    const choices = params("compare=uncommitted&diff=off");
    const written = cookieText(cookieName("4185"), choices);
    expect(written).toMatch(/; Path=\/; Max-Age=\d+; SameSite=Strict$/);
    const header = `theme=dark; ${written.split(";")[0]!}`;
    expect(rememberedView(header, 4185)?.toString()).toBe(choices.toString());
    expect(readRemembered(header, cookieName("4185")).toString()).toBe(
      choices.toString(),
    );
    expect(rememberedView(header, 4186)).toBeUndefined();
    expect(readRemembered(header, cookieName("4186")).toString()).toBe("");
    // A value that does not decode is no choice at all.
    expect(rememberedView("wastech-view-4185=%E0%A4%A", 4185)).toBeUndefined();
  });

  it("fills in only what the address leaves out", () => {
    const request = {
      headers: {
        cookie: `wastech-view-4185=${encodeURIComponent(
          "compare=uncommitted&since=review&diff=source",
        )}`,
      },
      socket: { localPort: 4185 },
    } as unknown as IncomingMessage;
    expect(
      withRememberedView(request, params("diff=off&blame=1")).toString(),
    ).toBe("diff=off&blame=1&compare=uncommitted&since=review");
    // The older commits-only address names the comparison, so nothing stands in for it.
    expect(
      withRememberedView(request, params("worktree=0")).get("compare"),
    ).toBeNull();
  });
});
