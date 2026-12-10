---
"@schlessera/brain-common": patch
"@schlessera/brain-ui-server": patch
---

A Gmail write that never left answers as the turn's cancellation, and one approved send is one request (#5521, #4657). When the turn ends while a write request still waits for its catalog, its write slot or its token, the call now answers `policy_denied/cancelled` instead of `upstream_error/cancelled`: Google received nothing, a single-call write withdraws its inverse, and a modify or trash lists that message unchanged and says no further changes were made. A cancellation once the request may have left stays `outcome_unknown/cancelled`. A send whose request may have reached Google keeps its digest pending with the cause `outcome_unknown/<reason>`, and only the MCP transport's proof that nothing was dispatched (`mcp/not_dispatched`) releases a digest; the retired process transport's causes no longer do. The contract now documents `policy_denied/already_dispatched` and `policy_denied/missing_admission`, and states that each admitted write request leaves once, a 401 or 403 included.
