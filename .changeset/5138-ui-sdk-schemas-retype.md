---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": patch
"@schlessera/brain-ui-react": patch
---

**Breaking (`@schlessera/brain-ui-sdk/schemas`):** Retyped every exported `*Schema` on `@schlessera/brain-ui-sdk/schemas` to explicit `z.ZodType<T>` annotations instead of inferred Zod builder AST types (`ZodObject`, `ZodDiscriminatedUnion`, `ZodEnum`), cutting ~12,880 lines of expanded Zod checker types from `dist/schemas.d.ts` and `api-report/ui-sdk.txt` (#5138, Option O2). Runtime validation behaviour and `.parse()` / `.safeParse()` / `.optional()` / `.nullable()` / `.refine()` are unchanged, while TypeScript access to concrete Zod builder internals (`.shape`, `.options`, `.extend`) on public `./schemas` exports is removed. Migrated first-party `@schlessera/brain-ui-server` and `@schlessera/brain-ui-react` callers off `.shape` access on public `./schemas` exports.
