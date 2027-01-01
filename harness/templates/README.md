<!-- relay-template: readme v1 -->
# Agent workspace

This folder is the agent's editable workspace and memory.

- `AGENTS.md` — operating and safety rules.
- `IDENTITY.md` — the agent's name, role and voice.
- `USER.md` — stable facts about the owner. Keep unknown fields unknown.
- `MEMORY.md` — durable facts, preferences, decisions and corrections. One bullet per fact.
- `TOOLS.md` — tool notes. Never store secret values here.
- `memory/topics/` — longer notes for one subject.
- `memory/daily/` — raw daily notes before consolidation.
- `backups/` — dated copies made before edits and upgrades.

The Markdown files are the readable source of truth. Relay's harness indexes them for search and keeps provenance in its own database. Owner edits win over agent edits. Files in this workspace are never overwritten by a Relay upgrade; new templates are offered separately for comparison and merge.
