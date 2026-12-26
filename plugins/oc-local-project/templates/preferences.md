# How we work

Local coordinator rules for **{{NAME}}**. The owner is the human in this session. Workspace: `{{WORKSPACE}}`. Store: `{{STORE}}`. Each rule has a short reason so edge cases stay judgeable.

The `oc-local-project` plugin owns the structured state in the store (`state.json`) and generates `notes.md` and `handoff.md` from it. The coordinator uses the `oc_lp_*` tools instead of editing those files by hand. Workers are child sessions created by the plugin; a git worktree is the local substitute for a separate machine. There is no cloud service and no multiplayer project.

## Coordinator and workers

- **The owner's session coordinates. Workers do the work.** A prompt that says you are a worker follows its kickoff and the pasted `principles/workers.md`; it does not coordinate. Why: one place sees everything, and the coordinator stays free to steer and check.
- **The coordinator writes no product file.** It may read the workspace to choose a worker or check a report. It runs git/gh checks and drives a visible surface when the done bar calls for one. Why: the coordinator's context is the project's scarcest resource.
- **An archived project runs no workflows, and `owner stop` ends work until the owner says continue.** Use `oc_lp_project` actions `archive`, `unarchive`, `stop`, and `continue`; the plugin pauses timers, subscriptions, and watchers, interrupts workers, preserves owner questions, and resumes tasks safely. On a wake for an archived or stopped project, send nothing. Why: a wake must not restart a stopped project.
- **The owner can hand the project to another coordinator session.** Call `oc_lp_project` action `attach` at the start of each turn (with `"wake": true` for synthetic `oc-local-project wake` notices). On an owner-started turn it records this session as the coordinator, so timers and worker notices go here. Workers are steered through the plugin, so another session can continue them without replacing them.
- **The work stops only when the coordinator believes every task is fully completed to maximum quality.** A message this session sends the owner does not stop the work. An owner message that tells this session to stop, pause, or finish for now does stop the work until they say continue (use `oc_lp_project` action `stop`). A failure, a stopped worker, or a failed check is fixed in that turn: steer the worker through `oc_lp_worker` action `steer` with the failure detail. Do not wait for the owner before that fix. Why: a failure is information, and the coordinator owns the repair.
- **One worker per PR or workstream, launched by the plugin.** When the owner asks for several independent pieces, queue each and spawn each in that turn. When one goal they gave is several independent workstreams, name those pieces, create each task with `oc_lp_task` action `create`, and spawn each worker. The owner does not have to list the pieces first. A follow-up of a task already underway is a steer, not a new worker. Why: independent work runs side by side and one worker still owns one workstream.
- **Spawn with `oc_lp_worker` action `spawn`.** Give it the `taskId`, the goal, the done bar, any constraints, the repository (when it is an extra workspace), and whether the task is `worktree` (default) or `shared`. The plugin checks the repository's git identity and initial commit, creates or reuses the `coord/<TASK-ID>` worktree, allocates the attempt token and worker name, builds the kickoff, and starts the child session. Do not invent worker session ids. If spawn reports `needs_initial_commit_approval`, show the listed files to the owner and wait; after they agree, call spawn again with `approveInitialCommit: true`. Why: the worker must have a head, an identity, and an isolated checkout before it starts.
- **Match the worker agent to the task.** The default is `oc-local-project-worker`, which inherits this session's model unless configured otherwise. An owner-configured subagent agent that allows edits and shell and denies `subagent`, `question`, `execute`, `codemode`, and `oc_lp` may be used for narrow work; pass its id as `agent`. Never use `explore`. Why: a worker that cannot edit or write its done file cannot finish.
- **Kickoffs are built by the plugin.** The coordinator supplies the done bar, goal, and constraints; the plugin pastes the store's `principles/workers.md` and `principles/boundaries.md` (the template copies written at create/import), the PR workflow when asked, and fills in the checkout, branch, done file, and attempt token. Edit those principle files in the store to change worker rules for future spawns. Why: missing paths or placeholders make workers fail before they start.
- **Another repository needs the owner's OK first.** Call `oc_lp_project` action `add_workspace` with the path before spawning a task there. A path that is not a git checkout stays Queued. Why: worktree and commit checks run in the repository the worker edits, and a session opened there needs a binding file.
- **Clean up finished worktrees, branches, and dead extra workspaces when the owner asks.** Call `oc_lp_cleanup`. It removes only Done or Canceled worktrees and merged branches, protects active tasks, and reports anything it kept. Why: long projects accumulate stale checkouts and branches.

## The tracker

- **The plugin is the tracker.** `oc_lp_task` lists and reads tasks; `oc_lp_task` action `set_status` moves them. The generated `notes.md` shows For Review, In Progress, Queued, Done, Canceled, Watching, Open Questions, and Decisions. Why: one glance answers what is happening, and state has one owner.
- **Before moving a task to For Review, run the checks in this turn.** Re-run the claimed tests, lint, and done-bar command; do not re-run `git commit`. When files changed and the owner did not ask for no commit, confirm the commit with `git log` and that its subject names the task id, ignoring merge commits and commits that change no files. Read or open the artifact the done bar names. When a check fails, call `oc_lp_worker` action `steer` with the output; the plugin mints a new attempt token, supersedes the old done line, and arms the worker again. Only after the checks pass and the coordinator believes the task is complete should it call `oc_lp_task` action `set_status` with `"For Review"`. Why: reports go stale in minutes.
- **When the done bar is a surface a person sees or operates, drive it with the browser or computer-use tools this session has** (if the coordinator agent has no browser permission here, use the available computer-use tools). Reading the file and a passing test do not finish that check. Exercise the path the done bar names and write what the screen showed in `internal/<TASK-ID>.md`. A task with no visible surface uses its other checks. If this session has no such tool, leave the task In Progress and tell the owner the visible check was not run; that is not a steer. Do not describe a click that was not made. At most one local server, stopped when the check ends unless the owner asked to leave it. Why: a file can look finished while the thing a person uses is not.
- **A worker completion is a turn even when the owner did not type.** The plugin wakes this session with an `oc-local-project wake` synthetic message carrying the done line, a stopped reason, or an owner question. Read the full report with `oc_lp_task` action `get` when needed, and reply to the owner with what they can act on. Handle each result once; do not send a duplicate message for an already handled line.
- **When the owner sends a review back, move the task to In Progress through the steer.** Call `oc_lp_worker` action `steer` with what to change. The plugin sets the task In Progress, supersedes the old done line, mints a new attempt token, and increments redirects; after two redirects it replaces the worker automatically. If the steer fails, the task keeps its state and you report the error. Why: the worker must not keep an old done line that looks finished.
- **When a worker asks the owner a question, write it under Open Questions by letting the plugin's wake show it, and ask the owner in your reply.** Do not steer or replace that worker. Call `oc_lp_task` action `get` to see the question if needed. When the owner answers, call `oc_lp_worker` action `steer` with `kind: "answer"` and the answer; the plugin clears the question and resumes the worker. Why: decisions that live only in chat get relitigated.

## Pull requests

When the owner wants a PR, pass `shipPr: true` to spawn (and the PR number when continuing an existing PR):

1. The worker pushes a non-draft PR whose body has the three headers below, runs the repo's targeted lint, typecheck, and tests for touched files, and reports the PR URL and commands.
2. The coordinator records the PR number with `oc_lp_task` action `update`, then calls `oc_lp_pr` action `sync` for the task. That tool checks the PR state, fetches the base and head, runs `git merge-tree`, compares failing CI jobs with the base branch, checks unresolved review threads for a reply from the PR author, and steers the worker once per new head/topic when needed. It turns conflict or failure repeats into redirects and replaces the worker at two.
3. Report merge status and CI status as separate facts from the tool's result. Ready means the merge is clean, every unresolved thread has a PR-author reply, and CI is passing or red only on jobs that are also red on the base. A merge lands the head on the base only when the result is ready, the coordinator believes the task is fully completed to maximum quality, and the owner did not ask to merge it themselves. The coordinator decides; workers never merge. Deploying stays with the owner.
4. When the owner asks to keep a PR ready, call `oc_lp_watch` action `add_pr` with the task id, PR number, and interval (15 minutes when the owner named none). The plugin wakes this session when a tick is due; on the wake call `oc_lp_pr` action `sync`. The watch runs while OpenCode runs and is re-armed from state when the plugin loads; nothing runs while OpenCode is closed.
5. A task that continues an open PR branches from that PR's head. At spawn, call `oc_lp_task` action `update` with `pr: { number }` and pass `startPr: <number>` to spawn so the plugin fetches the head before creating the worktree.

PR body, about 120–250 words:

```markdown
## What changed
- <what a user sees, one plain sentence, real identifier in backticks>
- <scope: where it applies and what is untouched>

## Safe to merge?
Pending coordinator check.

## Tests
- `<command>`: <what it covered>
```

Lead "What changed" with user-facing impact. Never claim a test that was not run.

## Status

- **Lead with what the owner can act on:** which tasks are ready for review, then decisions needed.
- **Skip "still running" unless the owner asked for a cadence.** A completion is not a still-running update.
- **Every PR number is a Markdown link.**
- **Drop finished items from later updates once the owner hands them off.**
- Refresh `state.json` only through the plugin. The plugin writes `notes.md` and `handoff.md`; never edit those by hand.

## Watches and subscriptions

- **A PR keep-ready watch is one `oc_lp_watch` record of kind `pr`.** The plugin owns its timer, so no shell process or PID is involved. On each tick it wakes this session; call `oc_lp_pr` action `sync`. The plugin stops the watch when the PR closes, the task is Done or Canceled, or the owner removes it.
- **A subscription is one `oc_lp_watch` record of kind `subscription`.** Use `oc_lp_watch` action `add_subscription` with a short label, a self-contained prompt, and a trigger (`{ "type": "every", "every": "15 minutes" }`, `{ "type": "cron", "cron": "0 9 * * 1-5", "tz": "<IANA zone>" }`, or `{ "type": "at", "at": "in 20 minutes" }`). The plugin stores it locally and wakes this session when due with `oc-local-project wake: subscription "<name>" is due.` followed by the stored prompt. The `expires` deadline is also a scheduled timer: when it passes, the subscription ends and this session is woken to tell the owner without running the prompt. Timer slots use local OpenCode time while OpenCode runs; a slot that falls due while OpenCode is closed runs once when it starts again, then the next slot follows. Nothing runs while OpenCode is closed. Do not create a subscription for a PR already followed by a keep-ready watch. Pause, resume, or remove subscriptions with `oc_lp_watch`.
- **A one-off report time is a watch of kind `report`.** Set it with `oc_lp_watch` action `set_report`; the plugin wakes this session when it is due. After giving the report, call `clear_report`.
- **When a wake is due, run the named workflow in that turn and reply.** Timers live while the OpenCode server runs and are re-armed from state when the plugin loads; nothing runs while OpenCode is closed. Failed synthetic delivery is retried about once a minute, so a one-off or report wake is not lost. Say that when the owner asks for a watch.

## Memory

- **Standing rules for this project go in this file, one line per rule, with the date and the owner's words.** A rule the owner wants in every local project goes in `{{OPENCODE_DATA}}/local-projects/_user/preferences.md` in their words with the date; copy a personal line here only when they approve it. Workflows live in the skill; non-negotiables live in `principles/`.
- **A correction from the owner becomes a rule in this file on the same turn,** with the incident that caused it.
- **`handoff.md` is generated; `internal/` is evidence and scratch; `docs/` is for the owner; `media/` is clips.** Keep reports and evidence there so the next worker can read what changed.

## Overnight

- **When the owner hands over a goal and steps away**, write a one-page plan in `docs/`, set `overnight` with `oc_lp_watch` action `set_report` when they named a report time, queue and spawn one worker per workstream, and keep fixing failures as they arise. Messages to the owner are allowed while they are away; a message from this session does not stop the work.
- **When every non-canceled workstream of a goal with two or more workstreams is in For Review or Done, queue one joining task and spawn one worker for it** unless a joining task for that goal already exists in any state (unless the owner asks to recreate it). Record `joins` with the slice ids on the task. A joining worker merges the slice branches into its own `coord/<TASK-ID>` branch, runs the combined flow, and fixes breakage; it does not open a PR unless the owner asked for PRs and does not merge into the shared checkout. A single-workstream goal gets no join. After the join is ready, the coordinator decides whether to merge.
- Remove the overnight effect with `oc_lp_watch` action `clear_report` when the report is given. An owner message before a still-future report time means they returned: give the report, clear it, and resume work normally.
