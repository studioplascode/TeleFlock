import { describe, expect, test } from "bun:test";
import { contrast, over, parseColor, type Rgba } from "@/design/theme/color";
import { PRESETS } from "@/design/theme/presets";
import { checkoutName, repoAccent } from "./RepoTag";

describe("checkout name", () => {
  test("the repo wins; otherwise the folder, with the home folder as ~", () => {
    expect(checkoutName({ repo: "teleflock", cwd: "/home/demo/.herdr/worktrees/teleflock/feat-x" }, "/home/demo")).toEqual({ repo: true, name: "teleflock" });
    expect(checkoutName({ cwd: "/home/demo/scratch/" }, "/home/demo")).toEqual({ repo: false, name: "scratch" });
    expect(checkoutName({ cwd: "/home/demo" }, "/home/demo/")).toEqual({ repo: false, name: "~" });
    expect(checkoutName({ cwd: "C:\\Users\\me\\notes" }, "C:\\Users\\me")).toEqual({ repo: false, name: "notes" });
    expect(checkoutName({ cwd: "/" })).toEqual({ repo: false, name: "/" });
    expect(checkoutName({})).toBeNull();
  });

  test("a repo keeps its accent wherever it shows", () => {
    expect(repoAccent("api-gateway")).toBe(repoAccent("api-gateway"));
    expect(repoAccent("api-gateway")).not.toBe(repoAccent("teleflock"));
  });
});

type Lab = [l: number, a: number, b: number];

const linear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const encoded = (c: number) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);

/** CSS Color 4, "Converting between OKLab and sRGB". */
function toLab({ r, g, b }: Rgba): Lab {
  const [R, G, B] = [r, g, b].map((c) => linear(c / 255)) as Lab;
  const l = Math.cbrt(0.4122214708 * R + 0.5363325363 * G + 0.0514459929 * B);
  const m = Math.cbrt(0.2119034982 * R + 0.6806995451 * G + 0.1073969566 * B);
  const s = Math.cbrt(0.0883024619 * R + 0.2817188376 * G + 0.6299787005 * B);
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7825224312 * m - 0.8086757660 * s];
}
function toRgb([L, a, b]: Lab): Rgba {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  // Out of sRGB: cut off per channel, as Chromium paints it.
  const [r, g, bl] = [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s].map(
    (c) => encoded(Math.min(1, Math.max(0, c))) * 255,
  ) as Lab;
  return { r, g, b: bl, a: 1 };
}

/** `repoAccent`'s colour on a theme whose text is `ink`. */
function painted(repo: string, ink: Rgba): Rgba {
  const [, l, c, hue, share] = (/^color-mix\(in oklab, oklch\(([\d.]+) ([\d.]+) (\d+)\) (\d+)%, var\(--color-ink\)\)$/.exec(repoAccent(repo)) ?? []).map(Number) as [number, number, number, number, number];
  const rad = (hue * Math.PI) / 180;
  const own: Lab = [l, c * Math.cos(rad), c * Math.sin(rad)];
  const text = toLab(ink);
  return toRgb(own.map((x, i) => (x * share + (text[i] as number) * (100 - share)) / 100) as Lab);
}

describe("a repository's chip", () => {
  const TOKENS = fetch(new URL("../../design/styles/tokens.css", import.meta.url)).then((r) => r.text());
  // Enough names to land on every part of the colour wheel.
  const repos = Array.from({ length: 240 }, (_, i) => `repo-${i}`);

  for (const preset of PRESETS) {
    // Nord's tiles are half-light already: 4:1 is what the glyph's light tone had there.
    const min = preset.id === "nord" ? 4 : 4.5;
    test(`${preset.name}: its name reads at ${min}:1 on its own tint, whatever its hue`, async () => {
      const tokens = await TOKENS;
      const color = (name: string) => {
        const value = [preset.css, tokens].map((css) => new RegExp(`--color-${name}:\\s*(#\\w+)`).exec(css)?.[1]).find(Boolean) ?? "";
        const parsed = parseColor(value);
        if (!parsed) throw new Error(`--color-${name}: ${value}`);
        return parsed;
      };
      const worst = Math.min(
        ...repos.flatMap((repo) => {
          const text = painted(repo, color("ink"));
          return ["tile-1", "tile-2"].map((tile) => contrast(text, over({ ...text, a: 0.14 }, color(tile))));
        }),
      );
      expect(worst).toBeGreaterThanOrEqual(min);
    });
  }
});
