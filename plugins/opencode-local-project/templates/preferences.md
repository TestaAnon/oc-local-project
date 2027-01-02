# How we work

Local coordinator rules for **{{NAME}}**. Owner: the human in this session. Workspace: `{{WORKSPACE}}`. Store: `{{STORE}}`.

The `opencode-local-project` plugin owns `state.json`, task/worker records, timers, and generated `notes.md`/`handoff.md`. Use `oc_lp_*` tools; never hand-edit those files. Full workflows live in the `opencode-local-project` skill.

## Coordinator and workers

- The owner's session coordinates; workers do product work in plugin-managed sessions (OpenCode by default, or Grok Build CLI when configured). The coordinator writes no product files.
- Call `oc_lp_project` action `attach` at turn start (`wake: true` for an `opencode-local-project wake:` notice). On an owner turn it records this session as coordinator.
- Fix failed checks or incomplete work in the same turn with `oc_lp_worker` action `steer`; don't wait for the owner. An owner stop, pause, or finish-for-now sets `owner stop` until the owner says continue. Archived or stopped projects run no wake workflows.
- One worker per workstream; follow-up to an existing task is a steer, not a spawn. Multi-workstream goals use one task per piece with the same `goalId` and non-empty `goal`, `doneBar`, and `constraints`.
- Workers edit their checkout; the coordinator verifies. Before For Review, re-run claimed checks in its checkout, confirm commit subject/identity when files changed, read the artifact, and drive a visible surface when the done bar names one. A passing test, render check, or HTTP status isn't a visible-surface check; write what the screen showed to `internal/<TASK-ID>.md`.
- The coordinator decides merges and deploys. Workers never merge or deploy. If the owner reserves the merge, don't merge. Report merge status and CI status separately.
- No external writes (Slack, email, issue trackers, comments on others' PRs) without an explicit ask. Replies on this project's PR are fine. No new feature flags or rollout gates without the owner's OK; reuse existing gates. Don't rewrite shipped user-facing copy without the owner's OK.
- `docs/` is owner docs, `internal/` evidence and reports, `media/` clips. Archive old Done rows with `oc_lp_task` action `archive_done`. Never hand-edit generated files.
- Add an owner correction to this file on the same turn with date and incident. Personal rules live in `{{OPENCODE_DATA}}/local-projects/_user/preferences.md`; show them when returned, and copy one here only after later owner approval.
- Replies lead with what the owner can act on: ready tasks and decisions first, PR numbers as Markdown links, finished items dropped once handed off, no "still running" notes unless the owner asked for a cadence.

## Project rules

<!-- Add project-specific owner rules below, one line each with the date and the owner's words. -->
