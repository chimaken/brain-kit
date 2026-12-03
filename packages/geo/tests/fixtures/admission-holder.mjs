// Takes geo admission and holds it until killed (#5252). Plain JavaScript so
// Bun and Node both run it: argv[2] is the transport module to load (the
// TypeScript source under Bun, a Node bundle of it under Node).
const [entry, admissionDir, cacheDir] = process.argv.slice(2);
if (!entry || !admissionDir || !cacheDir) throw new Error("Expected transport entry, admission and cache directories.");
const { GeoTransport } = await import(entry);
const config = { userAgent: "brain-geo-fixture/1.0", cacheDir, timeoutMs: 60_000, admissionWaitMs: 5_000, minimumIntervalMs: 0, cacheTtlMs: 0 };
const io = new GeoTransport(config, {
  admissionDir,
  fetchImpl: () => {
    process.stdout.write("holding\n");
    return new Promise(() => {});
  },
});
const endpoint = "https://geo.example.invalid";
await io.request("nominatim", endpoint, endpoint + "/search?q=held", {}, (/** @type {unknown} */ raw) => raw);
