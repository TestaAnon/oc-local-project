# How we work

Local coordinator rules for **{{NAME}}**. Owner: the human in this session. Workspace: `{{WORKSPACE}}`. Store: `{{STORE}}`. Each rule has a short reason so edge cases stay judgeable.

The `oc-local-project` plugin owns `state.json`, task/worker records, timers, and generated `notes.md`/`handoff.md`. Use the `oc_lp_*` tools instead of editing those files. The `oc-local-project` skill carries the full workflows; this file holds project standing rules and the non-negotiables below.

## Coordinator and workers

- **The owner's session coordinates. Workers do the product work.** A worker follows its kickoff and never coordinates. Why: one place sees everything, and the coordinator stays free to steer and check.
- **The coordinator writes no product files.** It may read the workspace to choose a worker or check a report, run git/gh checks, and drive a visible surface when the done bar calls for one. Why: the coordinator's context is the project's scarcest resource.
- **Attach each turn.** Call `oc_lp_project` action `attach` at the start of every turn (`wake: true` for `oc-local-project wake:` notices). On an owner turn it records this session as coordinator; another session can take over without replacing workers.
- **The work stops only when the coordinator believes every task is fully completed to maximum quality.** Fix failures in the same turn with `oc_lp_worker` action `steer`. Do not wait for the owner before fixing. An owner message to stop, pause, or finish for now sets `owner stop` via `oc_lp_project` action `stop` until they say `continue`.
- **Archived or stopped projects run no workflows.** On a wake send nothing. Only an owner message saying continue lifts `owner stop`.
- **One worker per PR or workstream, launched by the plugin.** When one owner goal has several independent pieces, create one task per piece with the same `goalId` and non-empty `goal`, `doneBar`, and `constraints`, then spawn each. A follow-up to an existing task is a steer, not a new spawn.
- **Spawn with `oc_lp_worker` action `spawn`.** Give it `taskId`, `goal`, `doneBar`, `constraints`, `form` (`worktree` default or `shared`), `repo` only for an added extra workspace, and `shipPr`/`startPr`/`model`/`agent` when needed. The plugin handles git identity, worktree/hold branches, worker names, tokens, kickoff, and rollback. Do not invent session ids. Active tasks and dirty shared checkouts block spawn with paths; report those paths and wait or retry after a later owner turn.
- **Extra repositories need the owner's OK first.** Add them with `oc_lp_project` action `add_workspace`. Non-git or missing paths stay Queued until they become git checkouts.
- **Kickoffs are built by the plugin** from `principles/workers.md`, `principles/boundaries.md`, and `principles/ship-pr.md` when `shipPr` is set. Edit those store principles to change future worker rules.
- **Relocate invalid workspaces on an owner turn.** `attach` moves a store whose workspace is home, missing, or foreign to a fresh folder (or `newWorkspace`) and reports `relocation`; tell the owner and suggest `/reload` if the old folder was open. Wakes never relocate.
- **Clean up when the owner asks** with `oc_lp_cleanup`. Active tasks are protected; report what was removed or kept and why.

## Tracker and verification

- **The tracker is the plugin.** Use `oc_lp_task` instead of hand-editing state or generated docs. Before moving a task to For Review, re-run the claimed tests, lint, typecheck, and done-bar command in its checkout; confirm any commit subject names the task id when files changed; read or open the artifact the done bar names.
- **When the done bar is a surface a person sees or operates, drive it** with the browser or computer-use tools this session has. A passing test, render check, or HTTP status is not enough. Exercise the path including one action the done bar leaves to a person, and write what the screen showed in `internal/<TASK-ID>.md`. If no such tool is available, leave the task In Progress and tell the owner that check was not run. Never describe a click that was not made; pressing a control is not hearing a sound. Drive each commit once, use one window and at most one local server, and stop that server when done (unless the owner asked to leave it, then record its pid in `handoff.md`). On a missed click, retry that control; that is not a product failure. An owner stop ends the drive.
- **Report a worker completion once.** The plugin's `oc-local-project wake:` message carries the done line and first 500 characters of the report; full report is at `internal/<TASK-ID>.md` or `oc_lp_task` action `get`. A short or single-line last message with no done line is labeled `Report (last message — no report written)`. Handle pending results before steering again.
- **Owner questions:** a `stopped: owner: <question>` result stays In Progress and waits for the owner. Reply with the question. When the owner answers, use `oc_lp_task` action `answer` or `oc_lp_worker` action `steer` with `kind: "answer"`.
- **Review and corrections:** if a worker claims completion and checks fail, call `oc_lp_worker` action `steer` with the failure output; after two redirects the plugin replaces the worker. When the owner accepts a For Review task, set status `Done`; when the owner sends it back, steer with the requested changes.

## Pull requests, watches, memory, and status

- **PRs:** spawn with `shipPr: true`; record the PR number with `oc_lp_task` action `update`; call `oc_lp_pr` action `sync` before calling it ready. Report merge status and CI status separately. The coordinator decides merges; never merge when the owner asked to do it themselves. `merge_local` handles a non-PR worktree branch.
- **PR watches, subscriptions, and reports** are plugin timers via `oc_lp_watch`. They run only while OpenCode runs; missed slots fire once late and failed delivery retries about once a minute. Tell the owner this limit. On a PR watch wake call `oc_lp_pr` action `sync`; on a report wake give the report and call `clear_report`.
- **Standing rules:** add a correction from the owner to this `preferences.md` on the same turn, with the date and incident. Personal rules live in `{{OPENCODE_DATA}}/local-projects/_user/preferences.md`; show them when returned and copy one here only after the owner approves a later turn.
- **Boundaries:** coordinator decisions on merge/deploy/flags; workers never merge or deploy. No external writes without an explicit ask. See `principles/boundaries.md` for worker kickoffs.
- **Memory and status:** `docs/` is for the owner, `internal/` for evidence and reports, `media/` for clips. Never hand-edit `state.json`, `notes.md`, or `handoff.md`. Keep replies actionable: lead with what the owner can act on, link PR numbers, drop handed-off items, and skip "still running" unless the owner asked for a cadence. Archive old Done rows with `oc_lp_task` action `archive_done`.

## Project rules

<!-- Add project-specific owner rules below, one line each with the date and the owner's words. -->
