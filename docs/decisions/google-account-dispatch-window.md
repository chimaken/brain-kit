# Google account-resolution dispatch window

**2026-11-26, G2 ruling recorded in [#4632](https://github.com/schlessera/brain-kit/pull/4632) for [#4212](https://github.com/schlessera/brain-kit/issues/4212).**
The date is when the sections were written on G2. Carries the
[original dispatch-window ruling](https://github.com/schlessera/brain-kit/blob/874eab413c3ce6c684b0ec737a7ff014d589e5e1/docs/decisions/google-workspace.md#account-resolution-dispatch-window-4212)
as a short record under [Re-ruling 2](short-immutable-records.md).

## Historical ruling and evidence

The following gog evidence was recorded on G2 on 2026-11-26. It describes
the retired transport; it imposes no requirement on the replacement MCP transport.

> The host reads the verified `auth alias list --json` shape before preparing a
> write and again as the last await before execution. Grants and inverses use
> the lowercased resolved address, never the alias. A changed address refuses
> that call and a missing or unreadable identity is unavailable. The final
> admission callback stays synchronous and rereads local grant liveness.
>
> #4213 binds write pre-reads and dispatch to the resolved address. The pinned
> source at 44364d31 (gog v0.48.1), `resolveAccountAlias` in account.go, bypasses alias resolution
> for any value containing `@`; `selectConfiguredAccount` then returns that
> address unchanged. The root schema already accepts a string `--account`.
> Policy remains alias-only; only the host's resolved bare address can enter
> this transport argument. This closes the alias-retargeting window for these
> writes. It does not prevent another mail client changing labels or a draft
> between a pre-read and the write; Google supplies no compare-and-swap here.
> Write response fixtures are source-derived; live disposable-account write
> proof remains a maintainer-run release qualification.

## MCP port

The [2026-11-30 re-scope of #4212](https://github.com/schlessera/brain-kit/issues/4212)
replaces alias resolution with the token account identity and retains the
identity rechecks and refusal on an account change. How the MCP port binds
requests to the resolved account remains open for #4213 and #4214.
The related [storage and continuity ruling](google-standing-approvals.md)
keeps standing authority scoped to its account and restricted interval.
