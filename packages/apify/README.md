# @schlessera/brain-apify

The Apify control plane shared by the `@schlessera/brain-*` packages. **Not a
supported API:** every entry point is internal in the sense of the
[public export boundary](../../docs/decisions/public-export-boundary.md). They
may change in any release and are only valid at the same lockstep version as
the package that imports them. Install a brain-kit package instead of this
one; it arrives as their dependency.

| Entry point | What it holds |
| --- | --- |
| `@schlessera/brain-apify/internal` | Authority, consent, the run ledger, qualified profiles, runs and the one operation dispatcher that `brain apify`, the core MCP server's `brain_apify_*` tools and the hosted server's bridge tools all call ([the capability](../../docs/decisions/apify-capability.md)). |
| `@schlessera/brain-apify/internal/catalog` | The fixed operation catalog: operation and tool names, input schemas, error codes, guidance and the result envelope. It imports no Node built-in, so the SDK's tool contracts re-export it for the browser. |

The machine surface these serve is documented in the
[CLI](../../docs/integration-contract/cli.md) and
[MCP](../../docs/integration-contract/mcp.md) components of the integration
contract. It moved here from `@schlessera/brain-common` under the
[package split](../../docs/decisions/daemon-rule-package-split.md); its
behaviour did not change.
