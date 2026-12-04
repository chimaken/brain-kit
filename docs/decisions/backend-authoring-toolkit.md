# The supported backend-authoring toolkit

> **2026-12-03:** `handleRequestImageMask` and `ImageMaskHandlerOptions` moved
> from `@schlessera/brain-ui-sdk/server` to `@schlessera/brain-host-runtime`
> under the [maintainer's ruling on #5256](https://github.com/schlessera/brain-kit/issues/5256#issuecomment-7390799303),
> so that bridge tool is the one exception to building a backend from
> `/server` names alone ([the package split](daemon-rule-package-split.md)).

The maintainer's [2026-09-28 ruling on #343, question 2](https://github.com/schlessera/brain-kit/issues/343#issuecomment-5865700133)
chooses a small documented toolkit, including approval requests and edited-input
validation, with all types reachable through its public signatures. Question 1
requires incidental shared helpers to leave ordinary public entry points.
This record defines the Q2 inventory; the package-wide boundary follows the
same classification in [the public export boundary](public-export-boundary.md).

The maintainer's [2026-10-09 ruling on #1345, decision 3](https://github.com/schlessera/brain-kit/issues/1345#issuecomment-6087261046)
widens the toolkit. What every backend needs to give the host the same
behavior and security posture is public toolkit, not first-party sharing:
**a helper both shipped backends import is public** in
`@schlessera/brain-ui-sdk/server`, `@experimental` until 1.0. A helper one
backend imports belongs in that backend (#1372). A helper the host and one
backend import stays internal until a ruling says otherwise (#1374). This
supersedes the parts of the #343 classification (implemented by #535) that kept the bridge-tool
handlers, exec-wrapper and subprocess-environment helpers and the bundled
confirmation patterns internal: a third-party backend that reimplemented the
environment filter or the exec wrapper would weaken the posture the host
promises. #1399 applied the rule to the import sets on `main` after #1363 and
#1396; the superseded rows below say so.

## Inventory

Public below means an intentional authoring API: experimental until 1.0, then
stable under the project's contract-versioning policy. Internal means available
only for first-party implementation sharing through an explicitly named
`/internal` entry point, with no compatibility promise. It is not another seam.

| Family / names | Classification | Reason |
| --- | --- | --- |
| `decideToolPermission`, `ToolPermissionDecisionInput`, `ToolPermissionApproval` | Public, SDK `/server` | A runtime adapter needs to decide whether to ask before executing. Returning `null` means no approval is needed; a `tool` approval grants a tool, while a `command` approval confirms one use. |
| `createToolPermissionRequest`, `CreateToolPermissionRequestInput` | Public, SDK `/server` | Adapters translate runtime calls into host requests without duplicating the distinction between request kinds or the enforced-allowlist marker. |
| `requestToolPermission`, `RequestToolPermissionOptions` | Public, SDK `/server` | Adapters need the shared fail-closed bridge operation and no-grant-surface handling, including a single JSON snapshot of edited arguments. |
| `checkEditedApproval`, `EditedApprovalCheckInput` | Public, SDK `/server` | An approval of one input must not authorize an edit requiring a different confirmation. Runtime adapters must validate before dispatch. |
| `BackendBridge`, `BackendActivityEvent`, `PermissionRequest`, `PermissionDecision` and their signature-reachable protocol types | Public, SDK `/server` | These are the host boundary and observable outcomes of the toolkit. The signature report traverses them; public input/output types do not become private merely because they are referenced transitively. |
| `ConfirmPattern`, `ConfirmPatternSource`, `CompiledConfirmPattern`, `compileConfirmPatterns` | Public, SDK `/server` | External authors accept configurable confirmation policies and compile them before a runtime starts. Both supported source formats, ordering and invalid-entry behavior are part of the API. |
| `DEFAULT_CONFIRM_BASH_PATTERNS` | Public, SDK `/server`, `@experimental` (#1399); Claude `/internal` retains its alias | **Supersedes** the 2026-09-28 row that kept it internal as "the project's bundled selection". Both backends select it when configuration is missing, so a third-party backend that wants the host's default posture needs the same table. Its entries stay evolvable (see "Behavior and policy defaults"); the formats and guarantees around it do not. |
| `ARCHIVING_UPDATE_REASON`, `archivesDocument` | Internal, SDK `/internal` | These are implementation details of the public decision/edit checks. An author can use the public permission operations without reproducing them. |
| `bashCommand` | Internal, SDK `/internal` | Only the Claude backend imports it (its hook and lock selection read a Bash input). Under the 2026-10-09 rule a single-backend helper moves into that backend (#1372), so #1399 did not promote it although #1399's issue listed it. |
| `SubprocessEnvAudience`, `filterSubprocessEnv`, `parseSubprocessEnvExtra` | Public, SDK `/server`, `@experimental` (#1399) | **Supersedes** the 2026-09-28 row that kept the filter internal. Both backends build their subprocess environments with it, and a backend that reimplemented the allowlist and escape hatch would weaken the environment boundary the host promises. The audience type is reachable through `filterSubprocessEnv`. |
| `SUBPROCESS_ENV` | Internal, SDK `/internal` | The descriptor table itself is read only by the host (`ui-server`), not by either backend; the public filter applies it. #1399's issue listed it, but no backend imports it. |
| Bridge-tool handlers `handleAskUser`, `handleAskUserForm`, `handleAskUserList`, `handleAskUserRank`, `handleGetCurrentLocation`, `handleQueryActivity`, `handleRequestImageMask`, `handleShowBlock`, `handleInboxTool`, with `InboxToolName`, `ImageMaskHandlerOptions` and `LocationHandlerOptions`; `BRIDGE_TOOL_POSTURE` | Public, SDK `/server`, `@experimental` (#1399) | **Supersedes** the #1053 move of the handlers to `/internal`. Both backends run every bridge tool through these handlers and auto-allow them from the shared posture; they carry the host's validation, containment (mask paths stay inside the brain) and untrusted-data wrapping. The conformance test runs every bridge tool from a backend built only from `/server` names. The mask filename stays adapter-owned through `ImageMaskHandlerOptions`. |
| `wrapCommand`, `validateExecWrapper`, `EXEC_WRAPPER_ENV`, `EXEC_KILLER_ENV` | Public, SDK `/server`, `@experimental` (#1399) | **Supersedes** the #1053 move of `wrapCommand` to `/internal`. Both backends launch agent subprocesses through the configured exec wrapper; a backend that bypassed it would run outside the operator's privilege boundary. `killWrapped` and `ExecWrapperConfig` were already public. |
| `execWrapperSpawnOptions` | Internal, SDK `/internal` | Imported by the host and the pi backend only (the Claude backend sets the same spawn option itself), so it stays internal pending #1374's kind of ruling, although #1399's issue listed it. |
| `BRAIN_LOCK_KEY`, `bashLockKey` | Public, SDK `/server`, `@experimental` (#1399) | Both backends serialize the same hazards with the same keys. `GIT_LOCK_KEY` stays internal: only the Claude backend's source imports it. |
| `describeRetry`, `resolveThinkingLevel`, `assertLoadedSdk`, `rtkRewriteCommand` | Public, SDK `/server`, `@experimental` (#1399) | **Supersedes** the #1053 move of the two protocol helpers to `/internal`. Both backends word retries, resolve effort, check the SDK they loaded and rewrite shell commands identically through these. `canonicalModelId` stays internal (one backend plus the host). |
| `SubscriptionAuthAction`, `subscriptionAuthAction`, `SUBSCRIPTION_AUTH_INSTRUCTIONS`, `SUBSCRIPTION_RELOGIN_PROCEDURE` | Public, SDK root, `/protocol` and `/server` | The wire contract already documents the error-class/action mapping and shared actionable instructions. Independent clients and backends consume them. Q2 does not authorize deleting an existing protocol guarantee as an incidental helper. |
| Claude `VOICE_ALLOWED_TOOLS` | Internal, Claude `/internal` | A tool list belongs to one runtime's names and permission posture. External authors must enforce or reject the documented turn posture, not copy this list as a universal policy. |
| Claude `DEFAULT_ALLOWED_TOOLS`, `MUTATING_TOOLS` | Internal source; absent from the ordinary package entry point | Auto-allow and lock tables are runtime implementation policies. No additional cross-package export is needed. |
| Pi `DEFAULT_PI_ALLOWED_TOOLS`, `TOOL_RISK` | Internal, Pi `/internal` | These are the pi runtime's default grant list and risk/lock classification. Pi has no separate exported voice list; voice uses the host-supplied restricted posture. |
| `admitToolDispatch`, `ToolDispatchAdmission` | Public, SDK `/server`, `@experimental` (#4767) | Both backends end every tool admission with the same sequence over the bridge's `inputSafety`: wait for pending recordings, validate, take a dispatch ticket (or `allowed` on a host without tickets), wait, validate, commit, then expose the allowance synchronously. It was written out five times and drifted; a backend that skipped a wait or the second check could dispatch on stale safety state. The permission decision before it, the pending-recordings source and the refusal bookkeeping stay with each adapter. |
| `textParts`, `textOfParts` | Public, SDK `/server`, `@experimental` (#4720) | Both backends take the text parts of a runtime content array for displays, safety records and prompt matching; written inline a dozen times, the copies picked different separators, so a Claude tool result replayed without the newlines it showed live. The separator stays an explicit argument: a site whose text is compared with the prompt as sent keeps the one it was sent with. |
| `isSessionUuid`, `autonomousYieldLatch`, `usageTokenCount` | Public, SDK `/server`, `@experimental` (#4721) | Three rules both backends must apply alike: the session-id test (an anchored, case-insensitive UUID), the autonomous yield wrapper (latch once, call `onYield`, report `AUTONOMOUS_YIELD_FAILED` when it throws, then abort) and the token check of the `first_request_cache` event. Each was written once per backend, and Pi's transcript writer accepted any 36 characters of `[a-f0-9-]`. How each runtime aborts a turn stays its own: the latch takes it as `abort`. |

`handleTurnTemp`, `TurnTempAccess` and `TurnTempPurgeRecord` join the public
experimental `/server` toolkit in #1703. Both backends use the same scoped
usage/purge handler, linked-file guard and governance receipt; the host binds
access to the running worker's held directory descriptor.

This inventory covers Q2's families, not every export of these packages. Other
constructor, descriptor, transcript, lock, tool and profile APIs are classified
by the package-wide inventory in [the public export boundary](public-export-boundary.md);
sharing a server entry point with the toolkit does not classify them implicitly.

The public permission implementation is the gate (`decideToolPermission`,
`packages/ui-sdk/src/server/permission-gate.ts`), request construction
(`createToolPermissionRequest`, `packages/ui-sdk/src/server/permission-gate.ts`),
bridge operation (`requestToolPermission`, `packages/ui-sdk/src/server/permission-gate.ts`)
and edited-input check (`checkEditedApproval`,
`packages/ui-sdk/src/server/permission-gate.ts`). Pattern compilation is
shared (`compileConfirmPatterns`, `packages/ui-sdk/src/server/confirm-patterns.ts`).

## Mask fallback containment

A host-provided `BackendBridge.applyImageMask` remains the first choice for
`handleRequestImageMask`; that branch never invokes the SDK filesystem fallback.
The provided ui-server operation retains its own descriptor, hash, authority
and locking checks.

#1683 repairs the SDK fallback for another host that omits that callback.
On Linux, both fallback writers hold a chain of directory descriptors opened
with `O_NOFOLLOW | O_DIRECTORY`. Directory creation, exclusive temporary open,
rename and failure cleanup use the held parent rather than resolving a worker
controlled path again. Visible inode identities are checked before and after
publication to refuse changed destinations. This also anchors the directory
creation used by the scratch gitignore check. Nested scratch targets remain
supported; root-directory and traversing targets refuse before temporary writes, and replacement modes, adapter-owned filenames/reporting and prune
calls retain their prior behavior. These are private helpers, with no new
extension seam or SDK dependency on core.

Scratch fallback requires Linux descriptor paths, consistent with the existing
Linux maintenance-worker requirement for its gitignore query. An unqualified
non-Linux scratch fallback refuses before directory creation or mask writes;
it never falls back to path-only scratch operations. A host on another platform
must supply its existing application callback. Ordinary non-scratch toolkit
fallback behavior on other platforms is preserved; this repair does not claim
that path-only branch has Linux's descriptor race guarantee. The tool name,
inputs, saved-PNG result and public signatures are unchanged.

Isolated subprocess controls exercise the actual filesystem boundaries and
record outside operations as well as outside bytes, so cleanup cannot conceal
a temporary leak. They cover temporary open, mkdir, rename, cleanup, and
no-follow directory opens on both writers, plus scratch-ignore mkdir, write
failure cleanup and descriptor-stat failure closure. Separate simulated
non-Linux refusal/ordinary-write controls are branch evidence, not native
macOS runtime qualification.

## Behavior and policy defaults

The toolkit does not execute a tool. The adapter must wait for the decision,
honor denial, validate any edited input and dispatch only the checked snapshot.
The documented workflow and those observable guarantees are part of the
supported API, alongside its types:

- A call outside the exact, case-sensitive allowlist needs a tool approval.
  An allowlisted shell call matching a confirmation pattern, or an update
  setting `status: "archived"`, still needs a command approval. Tool grants
  must not substitute for per-use confirmation.
- A missing bridge denies. `noGrantSurface` denies both request kinds without
  asking the host. Denial activity is reported when a reporter exists; a
  throwing reporter cannot change the denial. A bridge rejection remains a
  rejection for the adapter to turn into its runtime's tool error.
- An allowed `updatedInput` is snapshotted once as JSON. Non-object or
  unserializable edits are denied. The adapter checks that snapshot with
  `checkEditedApproval` and uses the same object when applying it.
- An edit needing no per-use confirmation may pass. An edit needing one may
  pass only if every confirmation was covered by the original input: the
  same full command and, for an archive update, the same document. An own
  `__proto__` key is rejected. Tool names and command contents are not guessed.
- Pattern sources are strings or `{ pattern, effect }`. Compilation is
  case-insensitive; input order and the first matching effect are retained.
  Mixed invalid/valid sources report invalid entries and keep valid ones.
  A nonempty list with no valid expression throws; `[]` intentionally disables
  pattern confirmation. This is the [confirmation-policy ruling](confirm-patterns.md).

Bundled defaults can evolve: their precise entries, ordering and explanation
wording are not immutable compatibility promises. Such changes must be
documented as user-visible changes and preserve the guarantees above and the
separate [voice-permission rules](voice-permission.md). The supported policy
formats, explicit-empty behavior, denial/edit semantics and promised posture
are not exempt from versioning just because a default table was edited.
Subscription instruction wording may improve while remaining actionable;
documented action values and mapping behavior remain contract surface.

The toolkit remains experimental before 1.0. Contract changes still need a
`CONTRACT:` commit and same-commit integration documentation; additions ship in
minors, and pre-1.0 breaks require a prior ruling, the `breaking` label and a
minor changeset naming the break. From 1.0, a supported signature, reachable
type or behavioral break requires a major. This does not schedule 1.0 or freeze
interfaces early.

## Migration and evidence

The Q1/Q2 cleanup moves the internal names above out of ordinary exports.
First-party cross-package code imports them from the owning package's
`/internal` path and uses the same lockstep version. All three export conditions
serve one source: Bun source, built JavaScript and built declarations. The
internal paths carry no supported extension API and may change between releases.
Third-party backend authors use `/server`'s documented operations and their own
configured policies instead of importing the project's tables. Since #1399 the
helpers both shipped backends share are among those operations, and neither
backend imports them from `/internal`.

`api-report/ui-sdk.txt` records the five public operations and all reachable
types. Runtime tests import ordinary package entries and assert both the public
operations and exclusion of internal names. A scripted backend binding uses
those public operations before writing a dispatch receipt: a denied call or an
unconfirmed edit must leave no file; an allowed safe edit writes the exact
snapshot. The shipped adapters also run the published backend contract suite.
Built consumer probes resolve internal and public paths without forcing source
conditions. A test-only backend built from `/server` names alone runs every
published bridge tool (`packages/ui-sdk/tests/backend-conformance.test.ts`); it
fails on its error-result assertion when any handler or the posture is
missing from `/server`. Mutating the denial, no-grant or edited-input checks must fail at
the dispatch assertion, not merely at a diagnostic or module-load error.

## Alternatives rejected

- Freezing every shared export would turn implementation tables into permanent
  authoring APIs merely because two first-party packages use them. The
  2026-10-09 ruling narrows this: what both backends need for the host's
  behavior and security posture is toolkit, because a third backend needs it
  too; host-only and single-backend helpers stay out.
- Hiding all permission helpers would make external adapters copy sensitive
  logic, including snapshot and edited-confirmation handling.
- Keeping ordinary exports with a distant internal disclaimer would leave the
  package entry point and supported inventory disagreeing, contrary to Q1.
- Treating default updates as a blanket compatibility exemption would allow a
  promised denial or posture guarantee to change without a ruling or release
  record. The permitted flexibility concerns default entries, not guarantees.
