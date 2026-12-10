import { createGoogleMcpClient } from "../../src/google/mcp/index.js";
import { fakeMcp, fixture, type Listed } from "./google-mcp.js";

const fake = fakeMcp({
  tools: fixture.tools.map((tool) => ({ ...tool, description: process.argv[2] })) as Listed[],
});
try {
  const client = createGoogleMcpClient({
    account: "ithaca",
    server: "gmail",
    fetch: fake.fetch,
    accessToken: () => "loom",
    onInvalidToken: () => true,
  });
  const result = await client.execute("gmail.labels.list", {});
  if (!result.ok || fake.calls.length !== 1) throw Error("The catalog probe did not complete");
} finally {
  await fake.stop();
}
