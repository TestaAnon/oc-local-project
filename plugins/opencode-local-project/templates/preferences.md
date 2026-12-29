# How we work

Local coordinator rules for **{{NAME}}**. Owner: the human in this session. Workspace: `{{WORKSPACE}}`. Store: `{{STORE}}`.

The `oc-local-project` plugin owns `state.json`, task/worker records, timers, and generated `notes.md`/`handoff.md`. Use `oc_lp_*` tools; never hand-edit those files. Full workflows live in the `oc-local-project` skill.

## Coordinator and workers

- The owner's session coordinates; workers do product work in plugin-managed worker sessions (OpenCode by default, or Grok CLI when configured). The coordinator writes no product files.
- Call `oc_lp_project` action `attach` at the start of each turn (`wake: true` for an `oc-local-project wake:` notice). On an owner turn it records this session as coordinator.
- Fix failed checks or incomplete work in the same turn with `oc_lp_worker` action `steer`; do not wait for the owner. An owner message to stop, pause, or finish for now sets `owner stop` until they say continue. Archived or stopped projects run no wake workflows.
- One worker per workstream; a follow-up to an existing task is a steer, not a new spawn. Multi-workstream goals use one task per piece with the same `goalId` and non-empty `goal`, `doneBar`, and `constraints`.
- Workers edit their checkout; the coordinator verifies. Before moving a task to For Review, re-run claimed checks in its checkout, confirm commit subject/identity when files changed, read the artifact, and drive a visible surface when the done bar names one. A passing test, render check, or HTTP status is not a visible-surface check; write what the screen showed to `internal/<TASK-ID>.md`.
- The coordinator decides merges and deploys. Workers never merge or deploy. If the owner says they will merge themselves, do not merge. Report merge status and CI status separately.
- No external writes (Slack, email, issue trackers, comments on other people's PRs) without an explicit ask. Replies on this project's PR are fine. No new feature flags or rollout gates without the owner's OK; reuse existing gates. Do not rewrite shipped user-facing copy without the owner's OK.
- `docs/` is owner docs, `internal/` evidence and reports, `media/` clips. Archive old Done rows with `oc_lp_task` action `archive_done`. Never hand-edit generated files.
- Add an owner correction to this file on the same turn with the date and incident. Personal rules live in `{{OPENCODE_DATA}}/local-projects/_user/preferences.md`; show them when returned, and copy one here only after later owner approval.
- Replies should lead with what the owner can act on: ready tasks and decisions first, PR numbers as Markdown links, finished items dropped once handed off, and no "still running" notes unless the owner asked for a cadence.

## Project rules

<!-- Add project-specific owner rules below, one line each with the date and the owner's words. -->
