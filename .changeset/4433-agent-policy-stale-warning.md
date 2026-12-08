---
"@schlessera/brain-ui-react": patch
---

`AgentPolicyGroup` no longer claims current enforcement in its policy validation or defaults warnings while policy facts are refreshing. Stale warnings now identify the last-read status until the refresh settles or fails, while fresh `last_valid` and `default` facts keep their current enforcement wording.
