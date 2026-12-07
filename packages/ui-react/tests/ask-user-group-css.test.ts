import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { compile } from "tailwindcss";
import { publishedTokensCss } from "../../ui-kit/tools/published-css.ts";

/**
 * ui-react imports `@schlessera/brain-ui-kit/tokens.css` instead of `theme.css`
 * (`packages/ui-react/src/theme.css:10-18`). The grouped ask-user touch-target
 * rules must therefore live in `tokens.css`, not only in `theme.css` (#5159).
 */
async function compileUiReactTheme(): Promise<string> {
  const themePath = resolve(import.meta.dir, "../src/theme.css");
  const source = readFileSync(themePath, "utf8");
  const kitSrc = resolve(import.meta.dir, "../../ui-kit/src");
  const compiler = await compile(source, {
    base: resolve(import.meta.dir, "../src"),
    loadStylesheet: async (id, base) => {
      // Unit shards run without prebuilt dist/; resolve kit CSS exports to what
      // scripts/build-execution.ts writes into dist/: theme.css verbatim, and
      // tokens.css as the token values joined with the component rules.
      if (id === "@schlessera/brain-ui-kit/tokens.css") {
        return {
          path: resolve(kitSrc, "tokens.css"),
          base: kitSrc,
          content: publishedTokensCss(kitSrc),
        };
      }
      const path =
        id === "@schlessera/brain-ui-kit/theme.css"
          ? resolve(kitSrc, "theme.css")
          : Bun.resolveSync(id, base);
      return { path, base: resolve(path, ".."), content: readFileSync(path, "utf8") };
    },
  });
  return compiler.build([]);
}

describe("AskUserGroupCard touch-target rules in ui-react stylesheet (#5159)", () => {
  test("compiled ui-react theme includes the 44 px .bk-ask-group rules from tokens.css", async () => {
    const css = await compileUiReactTheme();
    expect(css, "GROUP_OPTION_ROW_SELECTOR_PRESENT").toMatch(
      /\.bk-ask-group\s+\[data-group-option\]\s*>\s*\.bk-row\s*\{[^}]*min-height:\s*44px/,
    );
    expect(css, "GROUP_OPTION_OVERFLOW_WRAP_PRESENT").toMatch(
      /\.bk-ask-group\s+\[data-group-option\]\s*>\s*\.bk-row\s*\{[^}]*overflow-wrap:\s*anywhere/,
    );
    expect(css, "GROUP_FIELD_SELECTOR_PRESENT").toMatch(
      /\.bk-ask-group\s+\.bk-field\s*\{[^}]*min-height:\s*44px/,
    );
  });

  test("packages/ui-kit/src/theme.css does not duplicate the .bk-ask-group rules", () => {
    const kitTheme = readFileSync(resolve(import.meta.dir, "../../ui-kit/src/theme.css"), "utf8");
    expect(kitTheme, "NO_DUPLICATE_ASK_GROUP_IN_THEME_CSS").not.toContain(".bk-ask-group");
  });
});
