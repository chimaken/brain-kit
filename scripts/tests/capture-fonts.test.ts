import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { sha256 } from "../captures/hash";
import { prepareFontCache } from "../captures/prepare-fonts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function createFontFixture() {
  const root = mkdtempSync(join(tmpdir(), "capture-fonts-"));
  roots.push(root);
  const cache = join(root, "cache");
  const original = JSON.parse(
    readFileSync(resolve(import.meta.dir, "../captures/font-lock.json"), "utf8"),
  );
  const font = Buffer.from("odysseus test font bytes");
  const license = Buffer.from("odysseus original font notice");
  const asset = {
    ...original.assets[0],
    file: "fonts/0.ttf",
    sha256: sha256(font),
    bytes: font.length,
  };
  const notice = {
    ...original.licenses[0],
    file: "licenses/plusjakartasans.txt",
    sha256: sha256(license),
    bytes: license.length,
  };
  const css = `@font-face { src: url(${asset.url}); }`;
  const lock = {
    ...original,
    assets: [asset],
    licenses: [notice],
    stylesheet: { file: "scripts/captures/fonts.css", sha256: sha256(css) },
  };
  const write = (file: string, bytes: string | Uint8Array) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, bytes);
  };
  write(join(root, "scripts/captures/font-lock.json"), JSON.stringify(lock));
  write(join(root, "scripts/captures/fonts.css"), css);
  write(
    join(root, "packages/ui-kit/.storybook/preview-head.html"),
    `<link href="${lock.preview_stylesheet_url}">`,
  );
  return { root, cache, asset, notice, font, license };
}

describe("prepareFontCache retries (#5184)", () => {
  test("recovers from transient 429 and 5xx responses, honoring capped Retry-After", async () => {
    const { root, cache, asset, notice, font, license } = createFontFixture();
    const attempts = new Map<string, number>();
    const sleeps: number[] = [];
    const fakeFetch = async (input: string | URL | Request) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const count = (attempts.get(url) ?? 0) + 1;
      attempts.set(url, count);
      if (url === asset.url) {
        if (count === 1)
          return new Response("rate limited", { status: 429, headers: { "retry-after": "2" } });
        if (count === 2)
          return new Response("rate limited", { status: 429, headers: { "retry-after": "999" } });
        return new Response(font, { status: 200 });
      }
      if (url === notice.url) {
        if (count === 1) return new Response("gateway unavailable", { status: 503 });
        return new Response(license, { status: 200 });
      }
      return new Response("unexpected url", { status: 404 });
    };

    await prepareFontCache(root, cache, {
      fetch: fakeFetch,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      baseDelayMs: 1_000,
      maxDelayMs: 15_000,
    });

    expect(attempts.get(asset.url)).toBe(3);
    expect(attempts.get(notice.url)).toBe(2);
    expect(sleeps).toEqual([2_000, 15_000, 1_000]);
    expect(readFileSync(join(cache, asset.file))).toEqual(font);
    expect(readFileSync(join(cache, notice.file))).toEqual(license);
  });

  test("recovers from transient network errors and exhausts bounded attempts on persistent 429", async () => {
    const { root, cache, asset, notice, font } = createFontFixture();
    const attempts = new Map<string, number>();
    const sleeps: number[] = [];
    const fakeFetch = async (input: string | URL | Request) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const count = (attempts.get(url) ?? 0) + 1;
      attempts.set(url, count);
      if (url === asset.url) {
        if (count === 1) {
          const err = new Error("socket hang up") as NodeJS.ErrnoException;
          err.code = "ECONNRESET";
          throw err;
        }
        return new Response(font, { status: 200 });
      }
      return new Response("still rate limited", { status: 429 });
    };

    await expect(
      prepareFontCache(root, cache, {
        fetch: fakeFetch,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        maxAttempts: 4,
        baseDelayMs: 500,
        maxDelayMs: 2_000,
      }),
    ).rejects.toThrow("Could not prepare licenses/plusjakartasans.txt: HTTP 429");

    expect(attempts.get(asset.url)).toBe(2);
    expect(attempts.get(notice.url)).toBe(4);
    expect(sleeps).toEqual([500, 500, 1_000, 2_000]);
  });

  test("fails closed on attempt 1 without retry for non-retryable 4xx responses and redirects", async () => {
    for (const status of [400, 403, 404]) {
      const { root, cache, asset } = createFontFixture();
      let calls = 0;
      const sleeps: number[] = [];
      const fakeFetch = async () => {
        calls++;
        return new Response("client error", { status });
      };

      await expect(
        prepareFontCache(root, cache, {
          fetch: fakeFetch,
          sleep: async (ms) => {
            sleeps.push(ms);
          },
        }),
      ).rejects.toThrow(`Could not prepare ${asset.file}: HTTP ${status}`);
      expect(calls, `HTTP_${status}_NO_RETRY`).toBe(1);
      expect(sleeps).toEqual([]);
    }

    // Real loopback redirect triggers Bun's redirect: "error" refusal on attempt 1 without retry.
    const { root, cache } = createFontFixture();
    let hits = 0;
    const sleeps: number[] = [];
    const server = Bun.serve({
      port: 0,
      fetch() {
        hits++;
        return new Response(null, { status: 302, headers: { location: "/elsewhere" } });
      },
    });
    try {
      const loopbackFetch = (_input: string | URL | Request, init?: RequestInit) =>
        fetch(server.url, init);
      await expect(
        prepareFontCache(root, cache, {
          fetch: loopbackFetch,
          sleep: async (ms) => {
            sleeps.push(ms);
          },
        }),
      ).rejects.toThrow(/redirect/i);
      expect(hits, "REDIRECT_NO_RETRY").toBe(1);
      expect(sleeps).toEqual([]);
    } finally {
      server.stop(true);
    }
  });

  test("fails closed on attempt 1 without retry on downloaded checksum or size mismatch", async () => {
    const { root, cache, asset } = createFontFixture();
    let calls = 0;
    const sleeps: number[] = [];
    const fakeFetch = async () => {
      calls++;
      return new Response(Buffer.from("corrupted payload bytes!"), { status: 200 });
    };

    await expect(
      prepareFontCache(root, cache, {
        fetch: fakeFetch,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      }),
    ).rejects.toThrow(`Downloaded font input checksum mismatch: ${asset.file}`);
    expect(calls, "CHECKSUM_MISMATCH_NO_RETRY").toBe(1);
    expect(sleeps).toEqual([]);
  });
});
