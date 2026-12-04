# @schlessera/brain-host-runtime

The host runtime for brain-kit's optional self-hosted governed mode: the Linux
worker sandbox and launcher, the maintenance worker, the egress proxy, the
provider and inference relays, and the root-owned native Btrfs storage service
with its `brain-native-store` launcher. It builds on
[`@schlessera/brain-ui-sdk`](../ui-sdk/README.md); the hosted server
(`@schlessera/brain-ui-server`) and the two agent backends depend on it. The
`brain` CLI and core never load it: the local CLI needs no daemon
([the daemon rule](../../docs/decisions/daemon-rule-package-split.md)).

```
@schlessera/brain-host-runtime           → handleRequestImageMask and the worker-execution toolkit (@experimental)
@schlessera/brain-host-runtime/internal  → first-party implementation sharing; no compatibility promise
brain-native-store (bin)                 → the root-owned native storage service
```

## The image-mask bridge tool

`handleRequestImageMask` runs the `request_image_mask` bridge tool against a
turn's `BackendBridge`, like the toolkit handlers on
`@schlessera/brain-ui-sdk/server`. It lives here because a mask beside a
scratch draft is checked with `git check-ignore` in a sandboxed maintenance
worker unless the host supplies `MaintenanceHost.scratchIgnoreQuery`
([the ruling on #5256](https://github.com/schlessera/brain-kit/issues/5256#issuecomment-7390799303)).

The image-mask handler delegates to a host's `applyImageMask` callback when
provided. Its Linux filesystem fallback anchors directory creation, temporary
writes, rename and cleanup on held descriptors, including nested scratch
paths. Scratch fallback on another platform refuses before mutation; supply
the application callback there. Ordinary non-scratch fallback behavior on
other platforms is preserved without claiming Linux's race guarantee. See the
[mask fallback boundary](../../docs/decisions/backend-authoring-toolkit.md#mask-fallback-containment).

## The worker-execution toolkit

Both shipped backends run their agents in the host's Linux worker through
these `@experimental` helpers, so a third-party backend that does the same
applies the host's rules the same way (#5256): `compileWorkerCommandPolicy`,
`denyWorkerCommand`, `requestPolicyPermission` and `workerCommandPolicyNote`
for the host's command rules, `workerExecHelpers`, `workerProviderCredentials`,
`workspaceWriteRefusal` and `RTK_WORKER_ENV`
([the shared backend toolkit](../../docs/extending/agent-backends.md#the-shared-backend-toolkit)).

## The native storage service

`brain-native-store` takes one canonical absolute root-owned JSON
configuration file and serves the native manager's Unix socket. Run it as a
separately supervised trusted service from an immutable host install, never
from a brain repository. Its configuration and operations are described in
[the package API](../../docs/integration-contract/package-api.md) and
[native brain storage](../../docs/decisions/native-brain-storage.md).

## Versioning

This package versions in lockstep with every other `@schlessera/brain-*`
package. The `/internal` entry is only valid at the same version as the
package that imports it.
