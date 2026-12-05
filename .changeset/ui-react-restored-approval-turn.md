---
"@schlessera/brain-ui-react": patch
---

Stamp `pending.approvalTurnId` on transcript `tool_approval` and `tool_denial` replies in `replyToToolApproval`, and document why `mergeLive` deliberately clears `approvalTurnId` on pending approvals omitted from history replay until the host re-announces them.
