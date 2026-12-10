# Plans

Design for work that has **not been built yet**, and is too large to fit in an
issue body.

There is normally at most one of these. A plan exists because a body of work has
a shape that has to be agreed before any of it can start — the sequencing
matters, the units depend on each other, and a reader needs the whole thing to
judge any part of it. Once it ships, the plan stops being a plan: the durable
half moves to [`../decisions/`](../decisions/README.md) and the rest is deleted,
because the code has become the better answer to "what does this do".

| Plan | Design | Open work |
| --- | --- | --- |
| [repository-storage-dedupe.md](repository-storage-dedupe.md) | Measured evaluation of duperemove, bees and preventive sharing for the reference pool and brain store; compatibility matrix, options and the proposed growth safeguard. | [#3515](https://github.com/schlessera/brain-kit/issues/3515) |
| [google-workspace.md](google-workspace.md) | Gmail and Google Calendar (then Contacts and Tasks) through governed host tools over Google's Workspace MCP servers: per-call effect classes, structured and content read views, the policy block and decision procedure, approvals and inverses, the MCP transport and Google's approval requests, the credential boundary, disconnect and where Google data lives, proof and landing increments. | [#4201](https://github.com/schlessera/brain-kit/issues/4201), [#4220](https://github.com/schlessera/brain-kit/issues/4220) |

## What does not live here

- **Status.** No plan in this directory carries a `status:` field, a unit
  checklist, or a progress log. Four plans used to, and every reader had to work
  out which lines were still true. Open work is in the issue tracker; see
  [`../process/github.md`](../process/github.md).
- **Decisions that bind future work.** Those go in
  [`../decisions/`](../decisions/README.md) the moment they are made, not when
  the plan closes.
- **Anything already built.** If it shipped, this is the wrong directory.

## Writing one

Most work does not need a plan. An epic with sub-issues carries sequencing
perfectly well, and it has the advantage of being where the work actually
happens.

Write a plan when all three are true: the work spans several packages, the units
have a required order, and getting that order wrong is expensive. The
async-collaboration plan is the example — its containment unit is on the
critical path because autonomous execution over untrusted content without
containment is the thing you do not ship, and that constraint is invisible from
any single unit.

When it is written, file the epic and let the epic point here. Do not maintain
both.
