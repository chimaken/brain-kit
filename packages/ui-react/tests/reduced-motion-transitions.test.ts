/**
 * Under reduced motion nothing in the app moves (#5800). The live voice flow's
 * `still` check failed on a tool step's row: its `transition-colors` ran a
 * colour fade under `prefers-reduced-motion: reduce` while the pointer sat on it.
 *
 * The kit stops the app's Tailwind transitions with one rule that zeroes
 * `--default-transition-duration`, the length every `transition-*` utility
 * reads (`packages/ui-kit/src/components.css`, "Reduced motion"). happy-dom
 * evaluates no media query and no cascade, so this compiles the app's real
 * stylesheet entry with the installed Tailwind, over the kit's published
 * `tokens.css` joined from source, and checks the facts the rule rests on. The
 * hover itself is proved in a browser, in
 * `tests/browser/reduced-motion-transitions.layout.tsx`.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { compile } from "tailwindcss";
import { publishedTokensCss } from "../../ui-kit/tools/published-css.ts";

const SRC = resolve(import.meta.dir, "../src");
const KIT_SRC = resolve(import.meta.dir, "../../ui-kit/src");
const UTILITIES = [
  "transition",
  "transition-colors",
  "transition-opacity",
  "transition-transform",
  "transition-all",
];

/** The app's precompiled entry (`src/styles.css`), with the kit's exports read from source. */
async function compileApp(candidates: string[]): Promise<string> {
  const compiler = await compile(readFileSync(resolve(SRC, "styles.css"), "utf8"), {
    base: SRC,
    loadStylesheet: async (id, base) => {
      if (id === "@schlessera/brain-ui-kit/tokens.css")
        return {
          path: resolve(KIT_SRC, "tokens.css"),
          base: KIT_SRC,
          content: publishedTokensCss(KIT_SRC),
        };
      const path = Bun.resolveSync(id === "tailwindcss" ? "tailwindcss/index.css" : id, base);
      return { path, base: resolve(path, ".."), content: readFileSync(path, "utf8") };
    },
  });
  return compiler.build(candidates);
}

type Rule = { path: string[]; selector: string; body: string };

/** Every block of a stylesheet with its own declarations (nested blocks cut
 * out), and the preludes of the blocks that enclose it. */
function rules(css: string): Rule[] {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const found: Rule[] = [];
  const open: { prelude: string; start: number; own: string }[] = [];
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '"' || c === "'") {
      i = text.indexOf(c, i + 1);
      if (i === -1) break;
    } else if (c === "{") {
      if (open.length) open.at(-1)!.own += text.slice(open.at(-1)!.start, from);
      open.push({ prelude: text.slice(from, i).trim(), start: i + 1, own: "" });
      from = i + 1;
    } else if (c === "}") {
      const block = open.pop();
      if (block)
        found.push({
          path: open.map((o) => o.prelude),
          selector: block.prelude,
          body: block.own + text.slice(block.start, i),
        });
      // The enclosing block's own text resumes after this one.
      if (open.length) open.at(-1)!.start = i + 1;
      from = i + 1;
    } else if (c === ";") from = i + 1;
  }
  return found;
}

describe("the app's transitions under reduced motion (#5800)", () => {
  test("every Tailwind transition utility takes its length from the one default", async () => {
    const sheet = rules(await compileApp(UTILITIES));
    for (const utility of UTILITIES) {
      const rule = sheet.find((r) => r.selector === `.${utility}`);
      expect(rule?.body, `UTILITY_READS_DEFAULT_LENGTH: .${utility}`).toMatch(
        /transition-duration:\s*var\(--tw-duration,\s*var\(--default-transition-duration\)\)/,
      );
    }
    // The default the kit's rule overrides sits in Tailwind's theme layer,
    // which any unlayered declaration outranks whatever its order.
    const declared = sheet.filter((r) => /--default-transition-duration:\s*150ms/.test(r.body));
    expect(
      declared.map((r) => r.path),
      "DEFAULT_LENGTH_DECLARED_IN_THEME_LAYER",
    ).toEqual([["@layer theme"]]);
  });

  test("reduced motion zeroes that default, unlayered, and data-motion mirrors it", async () => {
    const zeroed = rules(await compileApp(UTILITIES))
      .filter((r) => /--default-transition-duration:\s*0s/.test(r.body))
      .map(({ path, selector }) => ({ path, selector }));
    expect(zeroed, "REDUCED_MOTION_ZEROES_DEFAULT_LENGTH").toContainEqual({
      path: ["@media (prefers-reduced-motion: reduce)"],
      selector: ":root",
    });
    expect(zeroed, "DATA_MOTION_ZEROES_DEFAULT_LENGTH").toContainEqual({
      path: [],
      selector: '[data-motion="reduce"]',
    });
  });

  test("the app's own CSS transitions run only where motion is wanted", () => {
    const offenders = rules(readFileSync(resolve(SRC, "theme.css"), "utf8"))
      .filter((r) => /(^|[;\s])transition(-[a-z]+)?\s*:\s*(?!none\b)/.test(r.body))
      .filter((r) => !r.path.includes("@media (prefers-reduced-motion: no-preference)"))
      .map((r) => r.selector);
    expect(offenders, "APP_TRANSITIONS_GATED_ON_MOTION").toEqual([]);
  });

  test("no utility the app's sources generate sets its own transition length or delay", async () => {
    // A `duration-*` or `delay-*` utility sets its own length, which the kit's
    // rule does not reach; such a site takes `motion-safe:` on both utilities.
    // Every token of every source file is offered to the real compiler (a
    // superset of what Tailwind's scanner extracts), so arbitrary values,
    // variants and custom-property forms are judged by the CSS they generate,
    // not by their spelling. A class assembled at runtime generates nothing in
    // production either.
    const tokens = new Set<string>();
    for (const file of new Bun.Glob("**/*.{ts,tsx,css}").scanSync({ cwd: SRC, absolute: true }))
      for (const raw of readFileSync(file, "utf8").split(/[\s"'`]+/)) {
        // Offered as written and with surrounding punctuation trimmed; the
        // compiler ignores whichever is not a class.
        for (const token of [raw, raw.replace(/^[{}(),;]+|[{}(),;]+$/g, "")])
          if (/(?:duration|delay)/.test(token)) tokens.add(token);
      }
    const base = new Set(
      rules(await compileApp([])).map((r) => `${r.path.join(" ")} ${r.selector}`),
    );
    const offenders = rules(await compileApp([...tokens]))
      .filter((r) => !base.has(`${r.path.join(" ")} ${r.selector}`))
      .filter((r) => !r.path.some((p) => p.includes("prefers-reduced-motion: no-preference")))
      .filter((r) =>
        // `initial` is the reset Tailwind registers beside the utility.
        /(--tw-duration|--tw-delay)\s*:(?!\s*initial\b)|transition-delay\s*:|transition-duration\s*:(?!\s*var\(--tw-duration,\s*var\(--default-transition-duration\)\))/.test(
          r.body,
        ),
      )
      .map((r) => r.selector);
    expect(offenders, "NO_OWN_TRANSITION_LENGTH_IN_APP_CLASSES").toEqual([]);
  });
});
