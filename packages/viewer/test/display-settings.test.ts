import { readFile } from "node:fs/promises";

import { describe, expect, it } from "vitest";

import {
  ACCENTS,
  DEFAULT_SETTINGS,
  accentColor,
  NUMBER_RANGES,
  SITE_VARIABLES,
  STORAGE_KEY,
  VARIABLE_NAME,
  allVariables,
  changedVariables,
  cleanFontName,
  parseSettings,
} from "../src/client/display-settings-model.js";

describe("parseSettings", () => {
  // Storage is edited by hand, cleared halfway or written by another version of the viewer; none of
  // that may break the page, so anything unusable means the default.
  it.each([undefined, null, 42, "dark", [1, 2], {}])(
    "turns %j into the defaults",
    (value) => {
      expect(parseSettings(value)).toEqual(DEFAULT_SETTINGS);
    },
  );

  it("keeps valid values and replaces each invalid one with its default alone", () => {
    const parsed = parseSettings({
      textFont: "serif",
      codeFont: "comic",
      align: "justify",
      fontSize: "18",
      lineHeight: 1.8,
      fullWidth: true,
      sourceLines: "no",
      unknown: 1,
    });
    expect(parsed).toEqual({
      ...DEFAULT_SETTINGS,
      textFont: "serif",
      align: "justify",
      lineHeight: 1.8,
      fullWidth: true,
    });
  });

  it("clamps a number into its range and onto its step", () => {
    const parsed = parseSettings({
      fontSize: 400,
      lineHeight: 0,
      textWidth: 871,
      paddingLeft: -5,
      blockSpacing: 1.0300000001,
    });
    expect(parsed.fontSize).toBe(NUMBER_RANGES.fontSize.max);
    expect(parsed.lineHeight).toBe(NUMBER_RANGES.lineHeight.min);
    expect(parsed.textWidth).toBe(880);
    expect(parsed.paddingLeft).toBe(0);
    expect(parsed.blockSpacing).toBe(1.05);
    expect(parseSettings({ letterSpacing: 0.333 }).letterSpacing).toBe(
      NUMBER_RANGES.letterSpacing.max,
    );
    expect(parseSettings({ letterSpacing: 0.034 }).letterSpacing).toBe(0.03);
    expect(parseSettings({ fontSize: Number.NaN }).fontSize).toBe(16);
  });

  // Every default must be a value its own control can show, or the panel would open on a setting
  // the reader cannot get back to by moving the slider.
  it("accepts every default as it is", () => {
    expect(parseSettings({ ...DEFAULT_SETTINGS })).toEqual(DEFAULT_SETTINGS);
  });
});

describe("font names", () => {
  // The name is written into a CSS value between quotes; a quote, a semicolon or a parenthesis would
  // let it end the family list and carry something else into the property.
  it("keeps letters of any script, digits, spaces and light punctuation only", () => {
    expect(cleanFontName('  Inter"; color: red  ')).toBe("Inter color red");
    expect(cleanFontName("PT Sans Caption")).toBe("PT Sans Caption");
    expect(cleanFontName("Шрифт-1.2_b")).toBe("Шрифт-1.2_b");
    expect(cleanFontName("url(x)")).toBe("urlx");
    expect(cleanFontName("a".repeat(100))).toHaveLength(64);
  });

  it("puts an installed font in front of the stack it falls back to", () => {
    const vars = allVariables(
      parseSettings({
        textFont: "custom",
        customTextFont: 'Inter"',
        codeFont: "custom",
        customCodeFont: "JetBrains Mono",
      }),
    );
    expect(vars["--reader-font"]).toBe('"Inter", var(--font-sans)');
    expect(vars["--reader-code-font"]).toBe(
      '"JetBrains Mono", var(--font-mono)',
    );
  });

  // The site fonts are what the whole page reads as `--font-sans` and `--font-mono`, so they are built
  // on the system stacks beneath those; built on `--font-sans` itself the property would refer to
  // itself, which CSS discards. The article's "same as the site" is then the site's choice.
  it("builds the site fonts on the system stacks and the article's on the site's", () => {
    const vars = allVariables(
      parseSettings({
        siteFont: "custom",
        customSiteFont: "Inter",
        siteCodeFont: "custom",
        customSiteCodeFont: "JetBrains Mono",
      }),
    );
    expect(vars["--reader-site-font"]).toBe('"Inter", var(--font-sans-system)');
    expect(vars["--reader-site-mono"]).toBe(
      '"JetBrains Mono", var(--font-mono-system)',
    );
    expect(vars["--reader-font"]).toBe("var(--font-sans)");
    expect(vars["--reader-code-font"]).toBe("var(--font-mono)");
    expect(
      allVariables(parseSettings({ siteFont: "mono" }))["--reader-site-font"],
    ).toBe("var(--font-mono-system)");
    expect(changedVariables(parseSettings({ siteFont: "serif" }))).toEqual({
      "--reader-site-font":
        'Charter, "Bitstream Charter", "Sitka Text", Cambria, Georgia, "Noto Serif", serif',
    });
  });

  it("falls back to the system stack when the custom name is empty", () => {
    const vars = allVariables(
      parseSettings({ textFont: "custom", customTextFont: '";' }),
    );
    expect(vars["--reader-font"]).toBe("var(--font-sans)");
  });
});

describe("accent color", () => {
  it("takes only one of its fixed choices, and the blue for anything else", () => {
    expect(parseSettings({ accent: "red" }).accent).toBe("red");
    expect(parseSettings({ accent: "green" }).accent).toBe("blue");
    expect(parseSettings({ accent: "#ff0000" }).accent).toBe("blue");
  });

  it("sets one property with both themes' values, and none for the blue", () => {
    expect(changedVariables(parseSettings({ accent: "indigo" }))).toEqual({
      "--reader-accent": "light-dark(#4b48c8, #7d7aff)",
    });
    expect(changedVariables(parseSettings({ accent: "blue" }))).toEqual({});
    expect(accentColor("blue")).toBe("light-dark(#0066cc, #0a84ff)");
  });

  // The accent carries small text - links, rule ids - on the page's own background in each theme,
  // so a choice added below 4.5:1 would leave those unreadable for whoever picks it.
  it("keeps every choice readable as small text in both themes", () => {
    const luminance = (hex: string): number => {
      const [r, g, b] = [1, 3, 5].map((at) => {
        const channel = parseInt(hex.slice(at, at + 2), 16) / 255;
        return channel <= 0.03928
          ? channel / 12.92
          : ((channel + 0.055) / 1.055) ** 2.4;
      }) as [number, number, number];
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const contrast = (a: string, b: string): number => {
      const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
      return (high! + 0.05) / (low! + 0.05);
    };
    for (const [value, , { light, dark }] of ACCENTS) {
      expect(contrast(light, "#ffffff"), value).toBeGreaterThanOrEqual(4.5);
      expect(contrast(dark, "#1c1c1e"), value).toBeGreaterThanOrEqual(4.5);
    }
  });
});

describe("custom properties", () => {
  it("sets nothing for the defaults, so the stylesheet's own values apply", () => {
    expect(changedVariables(DEFAULT_SETTINGS)).toEqual({});
  });

  it("sets only what differs from the default", () => {
    expect(
      changedVariables(
        parseSettings({ fontSize: 18, fullWidth: true, sourceLines: false }),
      ),
    ).toEqual({
      "--reader-font-size": "18px",
      "--reader-width": "none",
      "--reader-source-lines": "none",
    });
    expect(changedVariables(parseSettings({ letterSpacing: 0.05 }))).toEqual({
      "--reader-letter-spacing": "0.05em",
    });
    expect(changedVariables(parseSettings({ align: "justify" }))).toEqual({
      "--reader-align": "justify",
      "--reader-hyphens": "auto",
    });
  });

  // A property is set only when it differs from the default, so the stylesheet's fallback is what
  // every other reader sees. A fallback that drifted from the model's default would show one look
  // with nothing stored and another after the reader set and reset a value.
  it("matches every stylesheet fallback to the default the model computes", async () => {
    const css = await readFile(
      new URL("../assets/viewer.css", import.meta.url),
      "utf8",
    );
    for (const [name, value] of Object.entries(
      allVariables(DEFAULT_SETTINGS),
    )) {
      expect(name).toMatch(VARIABLE_NAME);
      expect(css, name).toContain(`var(${name}, ${value})`);
    }
  });

  // The settings for a document's text apply only on the pages that show one: everywhere else the
  // stylesheet resets each of them to `initial`, so its fallback applies. A property added to the
  // model and not to that rule would restyle the graph, the dashboard and the config page again; one
  // of the site's own listed there would stop applying on them. So the rule lists exactly the
  // model's properties outside `SITE_VARIABLES`, and each of those is a property the model makes.
  it("resets every text setting outside the reading pages, and no setting of every page", async () => {
    const css = await readFile(
      new URL("../assets/viewer.css", import.meta.url),
      "utf8",
    );
    const rule =
      /\.content:not\(\.is-reading\) \{([^}]*)\}/.exec(css)?.[1] ?? "";
    const reset = [...rule.matchAll(/(--reader-[a-z-]+): initial;/g)].map(
      (match) => match[1],
    );
    const all = Object.keys(allVariables(DEFAULT_SETTINGS));
    expect(SITE_VARIABLES.every((name) => all.includes(name))).toBe(true);
    expect(reset.sort()).toEqual(
      all.filter((name) => !SITE_VARIABLES.includes(name)).sort(),
    );
  });

  // `theme.ts` sets the stored properties before the first paint, and as a classic script it cannot
  // import the model, so it spells the storage key and the name pattern out itself.
  it("is read back before the first paint under the same key and name pattern", async () => {
    const boot = await readFile(
      new URL("../src/client/theme.ts", import.meta.url),
      "utf8",
    );
    expect(boot).toContain(`"${STORAGE_KEY}"`);
    expect(boot).toContain(`/${VARIABLE_NAME.source}/`);
  });
});
