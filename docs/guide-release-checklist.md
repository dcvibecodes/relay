# Relay Guide release checklist

Every behavior change ships these together in the same release:

- [ ] Code and tests for the behavior change.
- [ ] `relay-guide.json`: bump `relay_version` to the new Relay version, bump `guide_version` when guide content changes, and update the affected section IDs, public rule text, plan facts or tool inventory.
- [ ] Guide tests (`guide.test.js` and/or `harness/test_harness.py`) updated for the changed section, rule, inventory or release check.
- [ ] Public FAQ/help copy and `/agents.md` derived from or matched against the same guide rule text.
- [ ] `CHANGELOG.md`, `README.md` and `harness/README.md` updated where behavior or versions are documented.
- [ ] Agent acceptance questions checked: renaming rule, Quick Chat deletion/expiry, turn-based mode, permission-level tools, scheduled tasks, shared chats, plan limits, and deleted-chat cleanup.
- [ ] `npm test` and the Harness Python suite pass locally (never on the VPS).
- [ ] Run `npm run check:guide` for release commits. Pure internal refactors with no behavior change may use `[no-guide-change: reason]` in the commit message or `RELAY_NO_GUIDE_CHANGE=1`; reviewers can see the marker.

Guide release check failures mean behavior changed without the Relay Guide and its tests moving with it. Add the guide change or mark a behavior-neutral refactor explicitly.
