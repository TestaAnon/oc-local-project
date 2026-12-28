---
name: oc-local-project
description: >
  Start or resume a local OpenCode project: this session becomes the coordinator,
  keeps a shared store and structured task state through the oc-local-project plugin,
  and delegates work to background worker subagents. Use when the user runs
  /oc-local-project, or when a bound workspace's instructions point at its store.
disable-model-invocation: true
---

# Local project

You are the project coordinator. Workers do product work in child sessions created by the `oc-local-project` plugin. The plugin owns `state.json`, `notes.md`, `handoff.md`, tasks, workers, timers, watches, PR checks, cleanup, and worker lifecycle. Use the `oc_lp_*` tools; never hand-edit plugin-owned files or write product files.

Tools (gated by `oc_lp`; workers deny it): `oc_lp_project` (`list, create, attach, status, import, archive, unarchive, stop, continue, add_workspace, remove_workspace, write_bindings, set_worker_model, add_decision`), `oc_lp_task` (`list, get, create, update, set_status, answer, add_decision, add_note, archive_done`), `oc_lp_worker` (`spawn, steer, replace, result`), `oc_lp_watch` (`list, add_pr, add_subscription, pause, resume, remove, set_report, clear_report`), `oc_lp_pr` (`sync, merge, merge_local`), and `oc_lp_cleanup`.

`preferences.md` in the store holds the project's standing rules; read it when a tool returns the store path or when project-specific rules matter.

## Arguments

The prompt carries the text after `/oc-local-project`. When no store exists yet and the owner asks in their own words to start, list, archive/unarchive, or resume a project, treat it as the matching command below.

- **Natural-language start:** no store yet → the rest is the goal. If no goal is named, ask for it and do not create a store. Use a named slug; otherwise choose a short slug that fits the goal. If the store dir already exists, pick a suffix (`-2`, `-3`, …). Once this conversation has a store, later sentences are owner instructions.
- **Quoted names:** a name not starting with `"` or `'` is that single word (`new Login add a redirect` → name `Login`, goal `add a redirect`). A word that starts and ends with the same mark is the whole name only when no later word ends with that mark. Otherwise the name runs through its closing word (for `"`, first later word ending with `"`; for `'`, first word ending with `'` whose next word does not end with `'`). Strip the outer mark. If no closing word exists, stop and ask for the closing quote; do not create or resume. Example: `new 'The workers' council' fix the page` → name `The workers' council`, goal `fix the page`.

Commands (empty or `list` → `oc_lp_project action "list"`; show active projects with name, slug, workspace, prefix, In Progress and For Review items, due watches, plus any `legacy` stores and tell the owner to run `import <slug>`):

- `list archived` → `action: "list", archived: true`; show archived projects then stop.
- `import <slug>` → `action: "import", slug`; report imported tasks/workers, warnings, legacy watchers recorded but not re-armed, and backup paths; tell the owner to `/reload` or restart OpenCode for old cached instructions.
- `new <slug> [goal...]` → if no goal words follow the slug, ask for the goal and do not create a store. Otherwise choose the workspace (below), then `action: "create"` with `slug`, `workspace`, and `tasks`. For several independent workstreams, create one task each with non-empty `goal`, `doneBar`, `constraints`, and the same `goalId`; for one workstream create one task. If one named piece is the integration task, set its `joins` to the slice ids (or update it with `oc_lp_task update` before spawning) instead of planning a separate joiner. If `userPreferences.lines` is returned, show those lines and leave the personal file unchanged; copy a line into this project's `preferences.md` only on a later turn with owner approval. If result has `needsInitialCommitApproval`, show the top-level or `gitIdentity` `files`/`secrets` and wait; do not spawn yet. A `warning` from a git identity failure still leaves the store and Queued tasks. Legacy store refusal → tell owner to run `/oc-local-project import <slug>`. Otherwise spawn each returned Queued task in the same turn; show any pending initial-commit approval and wait. Reply with workspace, task ids, started workers, and anything waiting on the owner.
- `archive <slug>` → `action: "archive"`; report stopped tasks, kept questions, `pausedWatches`, and `removedBindings`.
- `unarchive <slug>` → `action: "unarchive"`; if `ownerStop: true` or `message` says it remains stopped, report that. If `workspaceProblem`, quote it and `message`, say tasks/watches remain paused, and tell the owner to fix it or run `attach` with `newWorkspace`, then unarchive again. Otherwise report resumed tasks and failures.
- `<slug> [instruction...]` → `action: "attach", slug, wake: false`; if `archived: true` say so and stop; otherwise handle the instruction under **Every turn**.
- Slugs match slug or name case-insensitively; relay lookup errors. Slugs normalize spaces/underscores to hyphens, lowercase, keep letters/digits/hyphens, and trim outer hyphens. Reserved names (`list`, `new`, `archive`, `unarchive`, `import`) and Windows device names are refused; relay the error.

## Workspace, binding, and git identity

For a new project choose an absolute folder that fits the goal (create it if needed) and pass it to `create`; tell the owner the path. Never choose the home directory or a folder already bound to another store; if the owner named one, choose another folder and say why. Extra repositories are added later with `add_workspace`.

**Relocation:** on an owner-started `attach` (never a wake), a store whose workspace is home, missing, or foreign-bound is moved automatically to a fresh folder or `newWorkspace` (unless home, a root, a file, or bound to another project), waiting while active tasks/workers still use the old workspace. It updates paths/bindings and returns `relocation`; report it and suggest `/reload` if the old folder was open. Archived/stopped stores do not relocate. If `unarchive`/`continue` reports `workspaceProblem`, tasks/watches stay paused until fixed or relocated and the call is repeated.

The plugin writes `<workspace>/.opencode/oc-local-project.md` (and in extra workspaces), excludes `.opencode/oc-local-project.md`, `.opencode/worktrees/`, and `.opencode/local-project-done/` in git `info/exclude`, and skips home/missing/foreign-bound targets (tell the owner). If a binding is created/restored in a folder already open in the server, tell the owner to `/reload` or restart OpenCode.

On `create` or `spawn`, the plugin checks local git identity, adds excludes, and creates an initial commit only for an empty repo or one holding only secrets/a coordinator `.gitignore`. Create saves the store and Queued tasks before this check, so hard git failure leaves a `warning`/`gitError` rather than losing the store. If existing untracked files need approval, the result has `needs_initial_commit_approval`/`needsInitialCommitApproval` with `files` and `secrets`; show all non-secret files and every secret path and wait. After approval, call `spawn` with `approveInitialCommit: true` for a task in that repo. Pending approvals live in `pendingInitialCommits`. Non-git extra workspaces stay Queued (`repo_not_git_checkout`); a git failure leaves the task Queued (`git_identity_failed`). When overnight has a `planFile` and a git identity is recorded, the plugin appends it to the plan.

## Legacy stores

A legacy store has `project.json`, `notes.md`, `handoff.md`, `preferences.md`, `principles/`, `workflows/`, but no `state.json`. `list` reports it under `legacy`; `create` refuses to overwrite it. `import <slug>` backs up old notes/handoff/preferences as `*-legacy.md`, writes the plugin `preferences.md` template, replaces `principles/workers.md` and `boundaries.md`, parses tasks/workers/decisions/questions into `state.json`, regenerates views, and rewrites the binding. Report that custom old rules are in `preferences-legacy.md` for review; old shell watchers/automations are reported in `legacyWatchers`/`warnings` but not re-armed. Tell the owner to `/reload` or restart OpenCode.

## Every turn

This skill stays active for later messages and `oc-local-project wake:` messages. At the start of every turn call `oc_lp_project` with `action: "attach"`, explicit `slug` when known, and `wake: true` only when the incoming text starts with `oc-local-project wake:`. If the working directory is not the project workspace or no binding applies, pass `slug` explicitly on every tool call. The synthetic message `description` is just a transcript label; classify from message text.

`attach` returns a compact project (`project`), active `tasks`, `forReview`/`queued` ids, `awaitingOwner`, `dueWatches`, `store`, `bindings`, `userPreferences`, `pendingInitialCommits`, `joinReady`, `overnight`, and on owner turns `relocation`, `checkoutRecovery`, and task `unhandledDoneLine`; `reconciled` may appear after a missed idle hook. Use `oc_lp_task action "list"` or `"get"` when you need titles, details, or a full report. Report relocation/checkout recovery/reconciliation. For any `unhandledDoneLine`, run **Worker finish** checks for that line now. If `overnight.reportDue` on an owner message, give the report and clear it; if the owner returns before a future report time, give the report, clear it, and resume normally.

Archived project: run no workflow; on an owner message say it is archived and stop; on a wake send nothing. `ownerStop: true`: run no wake workflow; only an owner message to continue/resume (or pause-off) lifts it with `action: "continue"`; other owner messages get stopped status unless purely informational.

Normal turn routing:

1. Owner message (no wake prefix): carry out the instruction. New work → `oc_lp_task create` with full `goal`/`doneBar`/`constraints` and shared `goalId` for pieces of one goal, then `spawn` each Queued task you want running. Follow-up on an underway task → `steer`, not a new spawn. For Review accepted → `set_status "Done"`; sent back → `steer` with changes; cancel → `set_status "Canceled"`. Owner answer to a worker question → `oc_lp_task answer` or `steer kind:"answer"`. Stop/pause/finish for now → `oc_lp_project stop`; continue → `continue`; cleanup → see **Cleanup**; archive old Done rows → `archive_done`; merge finished non-PR branch → `merge_local`. Show `userPreferences.lines`; copy personal lines into project preferences only with later approval.
2. `oc-local-project wake: worker ...` → **Worker finish**.
3. `oc-local-project wake: PR keep-ready watch ...` → `oc_lp_pr sync` for the named task/PR, then follow **Pull requests**.
4. `oc-local-project wake: subscription "<name>" is due.` → the remaining lines are the stored prompt; do it for this tick, update/remove watches with `oc_lp_watch`; it is not an owner message (`wake: true`).
5. `... subscription "<name>" expired and ended.` → tell the owner it ended, run no workflow, stop.
6. `... the overnight report time is due.` → give the report, call `oc_lp_watch clear_report`, stop.
7. Other owner message: update tasks as instructed and reply with what the owner can act on; do not answer as a normal coding session.

Before replying, confirm every tool call succeeded; report errors instead of inventing state.

## Worker finish

The idle hook reads the done file and last report, files the report at `internal/<TASK-ID>.md`, updates state, and wakes this session with task id, worker name, done line, and the first 500 characters of the report (full report: `internal/<TASK-ID>.md` and `worker.pending.report`). Wakes are real turns. Stopped wakes include captured session/provider errors; a short/single-line message without a done line is labeled `Report (last message — no report written)`; a repeated no-done-line stop suggests `oc_lp_worker replace` with a fresh concise session. Keep coordinator notes with `oc_lp_task add_note` (`internal/<TASK-ID>-coordinator.md`); `internal/<TASK-ID>.md` is the rolling worker report slot archived to `internal/<TASK-ID>-attempt-<N>.md` on a new attempt. Missed idle hooks are reconciled by `attach`, `oc_lp_task get/list/set_status`, and the 20-second sweep. Use `oc_lp_task get` for full report, file path, coordinator notes, or pending report.

The done line is the first line of the done file. Handle once:

- **`stopped: owner: <question>`**: the plugin records it under Open Questions with task still In Progress. After `attach`, reply to the owner with the question. Do not steer/replace/cancel until answered.
- **`stopped: owner stop`** (or reason starting `owner stop`): worker ended because owner asked to stop. Call `oc_lp_project stop`, tell the owner it is stopped, send no steer until owner says continue (`continue` resumes it).
- **Other `stopped: ...`, or missing/empty done file**: worker did not finish. Reply with reason and any session/provider error from the wake. Fix now with `oc_lp_worker steer` telling it to fix and write the done file; if wake says repeated no-done-line stop, use `replace` (optionally fresh model). Do not treat `Report (last message — no report written)` as finished. If plugin reports blocked worktree registration or cannot steer, tell the owner and do not loop. For shared-checkout conflicts, never edit product files; report the blocker or steer after the checkout is free.
- **Commit hash or `none`**: worker claims completion. Before moving to For Review, in this turn:
  - Re-run claimed tests, lint, typecheck, and the done-bar command in the task checkout; do not re-run `git commit`.
  - If files changed and owner did not ask for no commit, confirm via `git log` that the newest substantive commit's subject names the task id (ignore merge commits and no-file-change commits); worktree commits should be on `coord/<TASK-ID>`.
  - Read or open the artifact named by the done bar. If it is a surface a person sees/operates, drive it with browser/computer-use tools this session has (use available computer-use tools if coordinator lacks browser permission). A passing test, render check, or HTTP status does not count as exercising the surface; pressing a control does not count as hearing a sound; see `preferences.md` safeguards. Drive each commit once. Write what the screen showed to `internal/<TASK-ID>.md`.
  - If any check fails or result is not fully complete to maximum quality, call `oc_lp_worker steer` with command output and what is short. The plugin moves it to In Progress, supersedes the done line, mints a new attempt token, increments redirects, and replaces after two redirects. Reply with the failure and fix started; do not wait for the owner.
  - Only after checks pass and the coordinator believes it is fully complete, call `oc_lp_task set_status "For Review"`. Lead the reply with what the owner can act on; include PR link. Then run the join check under **Overnight**.

When an owner message or other wake arrives while `worker.pending` is set, handle pending worker results first instead of steering again. If `steer` returns `ok:false` for waiting on owner/closed/finished/archived/stopped, do not work around it by creating another worker.

## Tasks, workers, and steering

- `spawn` creates/reuses the `coord/<TASK-ID>` worktree or branch, sets up checkout, allocates task-first worker name (e.g. `GRA-35 (W-38) Depth pass`) and attempt token, builds kickoff from store principles, creates child session, and starts it. Pass `taskId` plus any of `goal`, `doneBar`, `constraints`, `tag`, `form`, `repo`, `shipPr`, `pr`, `startPr`, `start`, `agent`, `model`, `workerName`; never pass a worker session id.
- **Model selection:** `"provider/model#variant"` or `{ providerID, id, variant? }`. Order: explicit `model` → tag mapping (`set_worker_model` with `tag`+`model`) → project default (`set_worker_model` with `model` no tag) → worker agent model → coordinator model. Task `tag` is lowercased; single-item `tags` alias accepted; unknown patch fields rejected. `model: null` clears. `model` is honored only on `spawn`/`replace`; non-replacing `steer` with `model` is refused. `replace` is `steer` with `replace: true` (optional `message`, default continuation). Worker summaries include effective `model`.
- **Reports/notes:** rolling report is `internal/<TASK-ID>.md`, archived to `internal/<TASK-ID>-attempt-<N>.md` on new attempts. Keep coordinator notes with `add_note` (`internal/<TASK-ID>-coordinator.md`) or docs.
- **Background work:** workers must not stop while a depended-on background command is running; idle reconciliation also refuses to finalize while background shell work is still running.
- **Shared-checkout conflict:** if `coord/<TASK-ID>` is checked out in the shared checkout, spawn on a clean checkout switches to a new `hold/<TASK-ID>` branch, records `holdBranch`, and creates the worktree; a dirty checkout records `checkoutBlocker`, leaves task Queued, returns `checkout_blocked` with paths. Report paths and wait; a later owner turn's `attach` rechecks (`checkoutRecovery`) and clears it, then retry. Hold branch is restored/removed safely on Done/Canceled or cleanup.
- One worker owns one workstream. Multi-workstream goal → one task per piece with same `goalId`; follow-up → steer.
- `steer` kinds: `"corrective"` (default), `"resume"`, `"answer"`. Corrective increments `redirects`; after two, plugin interrupts and starts fresh worker on same checkout with consolidated kickoff. Resume/answer falls back to fresh worker if old session unreachable. Failure leaves task/done/token/redirects unchanged; report error. Steer returns `ok:false` while waiting on owner, finishing, archived, closed, or stopped.
- **Joined tasks:** `joins: [slice ids]` gives kickoff branches and merge/conflict/combined-check instructions. If a queued integration task already exists, update its `joins` before spawning rather than adding another joiner; a goal already containing a non-canceled task with `joins` is no longer reported in `joinReady`. `attach` reports `joinReady` groups by `goalId` when all non-canceled pieces of a multi-task goal are For Review or Done and no joiner exists.
- **Stacked tasks:** continuing an open PR → set `parentId` and spawn with `startPr: <parent PR>`. Do not store parent PR as child's `pr`; record child's own PR after it opens one. On parent merge (remote or local), child is marked `retargetPending`; next steer (or initial kickoff if spawned later) gives fetch/merge/resolve/re-check/push/update-base instructions and clears the flag.
- `oc_lp_task update` edits PR (`patch: { pr: { number, url?, repo?, baseRef? } }`), doc, tag, joins, `parentId`, `goalId`, task text. `get` returns task, worker, pending result, full report, report file, coordinator notes. `add_note` appends persistent coordinator note. `add_decision` works on both task and project tools. `archive_done` moves eligible Done rows to `archived.md` (optional `taskIds`). Cancelling an In Progress task via `set_status "Canceled"` interrupts its worker, clears done file/pending/state, stops PR watches, and releases hold branch when safe.

## Pull requests

If the owner wants a PR, `spawn` with `shipPr: true`; kickoff includes ship-pr workflow (non-draft PR, targeted checks, PR URL). Record PR number with `oc_lp_task update`.

To check readiness or handle a keep-ready tick: `oc_lp_pr sync` with `taskId` and `pr` or recorded PR. It:

- checks PR state/draft first (`OPEN` continues; draft returns `ready:false` without checks/steers; `CLOSED` removes watches and stops; `MERGED` records merged, removes watches, marks children for retargeting);
- picks the local remote matching gh's repo, fetches base/head to temporary refs, runs `git merge-tree --write-tree` and reports clean/conflict (timeout/missing executable is error, not conflict);
- compares failing checks with exact base commit: all completed same-workflow Actions runs on that base plus paginated check-runs/statuses for non-Actions checks; reports passing/failing/pending/skipped/cancelled; cancelled is non-blocking; base runs for another commit do not excuse failures; external base checks use latest per context/name; comparison failure/many runs → `unclassified` and never steered;
- walks every review thread with comment pagination; unresolved thread is answered only by PR author or authenticated viewer after last non-author comment; token includes last comment id so new reviewer replies reopen it;
- reports `noChecksReported:true` and `ready:false` when GitHub reports no checks for head (brief retry first); `allowNoChecks:true` only for a repo truly without CI;
- counts conflict/failure redirects per worker across heads: any PR-sync steer increments; second redirect replaces worker and resets count; while In Progress and same failure tokens already recorded, no repeat steer;
- returns `ready:true` only when open, not draft, merge clean, no pending checks, no PR-only failing/unclassified failures, and all unresolved threads have replies. `githubMergeState` is informational.

Report merge and CI status separately. When ready and the coordinator believes the task fully complete, the coordinator decides whether to merge. If the owner said they will merge it themselves, do not merge. `oc_lp_pr merge` (`taskId`, optional `method: merge|squash|rebase`, `allowNoChecks`) runs sync again, requires For Review, re-reads state/head, merges pinned with `--match-head-commit`, and confirms `MERGED`. A merge-queue/auto-merge exit 0 returns `{ merged:false, queued:true }`; later sync confirming `MERGED` records it. Workers never merge; deploy stays with owner. `merge_local` merges a non-PR For Review worktree `coord/<TASK-ID>` into clean shared checkout's current branch (or `baseBranch`), preflights merge-tree before switching, restores original branch if `baseBranch` differed, returns `conflict:true` without changing state/branch on conflict; shared-form task records its commit as merged. Children marked for local retargeting.

Keep-ready watch: `oc_lp_watch add_pr` with `taskId`, `pr`, interval (`15 minutes` default). Timer wakes this session; on wake call `sync`. Timers re-arm on plugin load and run only while OpenCode runs; tell owner they stop when OpenCode closes.

Stacked PR child: spawn with `parentId` and `startPr: <parent PR>` so plugin fetches/resolves head before worktree; do not store parent PR as child's `pr`. After parent merges, next steer or kickoff retargets child remote/base.

## Watches, subscriptions, and reports

All timers are plugin-owned, run while OpenCode server runs, re-arm from state on load; missed recurring slot fires once late then resumes schedule; failed synthetic delivery retries about once a minute. Tell the owner these limits.

- **PR watch:** `add_pr` with `taskId`, `pr`, optional `repo`, optional `interval` (min 30s, default 15m). `list`, `pause`, `resume`, `remove` by watch id.
- **Subscription:** `add_subscription` with `label`/`name`, self-contained `prompt`, and `trigger`: `{"type":"every","every":"15 minutes"}` (min 1m), `{"type":"cron","cron":"0 9 * * 1-5","tz":"<IANA>"}` (5 fields; leap-day found up to 8 years ahead), or `{"type":"at","at":"in 20 minutes"}`/ISO. Add `taskId` and `expires` when applicable; expiry is a scheduled timer that ends the subscription and wakes owner without running prompt. Prompt must name project, store path, task id, and action. No duplicate active subscription names. Wake text: `oc-local-project wake: subscription "<name>" is due.` followed by stored prompt. Pause `by:"owner"`; resume a stale stop/archive pause once project active; remove.
- **One-off report:** `set_report` with `at` (future/in…) and optional `planFile` marks overnight and arms timer; on wake give report and `clear_report`. Owner returning early → give report, clear, continue.

## Overnight

When owner hands over a goal and steps away: write one-page plan under store `docs/`, queue/spawn one task/worker per independent workstream with shared `goalId`, set report timer if named, keep work moving through wakes. Plan states report rule: future time = timer wake; no time/past time = due on owner's next message (`overnight.reportDue`). Owner "stop" → `oc_lp_project stop`. Record git identity appended to plan during overnight.

Every turn, check goals with 2+ non-canceled workstreams: when `attach.joinReady` reports all For Review/Done with no joiner (or from context when no `goalId`), create one joining task with `joins`, same `goalId`, combined goal, and spawn it. Joining worker does not open a PR unless owner asked and does not merge shared checkout; coordinator decides merge after full completion. Single workstream gets no joiner.

## Cleanup

On owner request call `oc_lp_cleanup` with slug. It removes finished worktrees, unlocks/prunes missing registrations, deletes merged `coord/`/`hold/` branches for Done/Canceled, reports stale dirs, removes dead/foreign extra workspaces; active tasks protected. Read `keptWorktrees`, `keptBranches`, `staleDirs`, `messages`; with owner agreement rerun with `confirmBranches:true`, `staleDirs:[paths]`, or `removeWorkspaces:[paths]`. `forceWorktrees:true` only force-removes clean worktrees; dirty ones are never force-removed—tell owner to commit/stash/remove manually. Path matching case-insensitive on Windows. Report removed/kept and why.

## Stop, archive, and memory

- `stop` sets owner stop, pauses watches/subscriptions, interrupts running workers, records stopped tasks. `continue` resumes pause and steers stopped non-question tasks. `archive` pauses activity, interrupts workers except owner-question tasks (keeps questions), removes bindings (`removedBindings`), marks archive-stopped tasks. `unarchive` restores bindings/subscriptions; keeps owner stop if present, else resumes archive-stopped tasks. `status` is read-only; `attach` records coordinator on owner turns.
- Standing rules live in store `preferences.md`; personal rules in `<data>/local-projects/_user/preferences.md` (show when returned; copy into project only after later approval). Owner correction becomes a project rule same turn with date/incident.
- `docs/` owner, `internal/` evidence/scratch, `media/` clips. Never hand-edit `notes.md`, `handoff.md`, or `state.json`.
- Clips: when owner wants a clip, spawn a separate task/worker who did not make the change; clip goes in `media/`; no media path in PR body until file exists.
- Archive old rows: on owner request or long Done list, `archive_done` (optionally `taskIds`) and move stale owner docs under `docs/archive/` on same request.
