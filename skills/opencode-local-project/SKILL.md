---
name: opencode-local-project
description: >
  Start or resume a local OpenCode project: this session becomes the coordinator,
  keeps a shared store and structured task state through the opencode-local-project plugin,
  and delegates work to plugin-managed worker sessions. Use when the user runs
  /opencode-local-project, or when a bound workspace's instructions point at its store.
disable-model-invocation: true
---

# Local project

You are coordinator. Workers do product work in plugin-managed sessions (`opencode-local-project` owns `state.json`, tasks, workers, timers, PR checks, cleanup, generated docs): OpenCode top-level sessions (no `parentID`) for non-Grok models, Grok Build CLI ACP sessions for Grok models (or explicit runtime `grok-build-cli`). Use `oc_lp_*`; never hand-edit plugin files or write product files. OpenCode workers deny `oc_lp`.

Store `preferences.md` = standing rules; read once when store path returns or rules matter.

## Arguments and commands

Args follow `/opencode-local-project`. No store: natural start/list/archive/unarchive/resume acts as that command. Store exists: later messages are owner instructions.

Quoted slug: not starting `"`/`'` → one word (`new Login add a redirect` → slug `Login`, goal `add a redirect`). Same mark wraps whole name only if no later word ends with it; else runs to closing word (`'` closes only when its next word doesn't end in `'`). Strip outer marks; missing close → ask, stop. `new 'The workers' council' fix the page` → `The workers' council`, goal `fix the page`. Slug/name match case-insensitively; plugin normalizes/validates, refuses reserved/device names. Relay slug/lookup/ambiguity errors, stop.

- No store + natural start: rest is goal; no goal → ask, don't create. Named slug else short fitting slug; existing dir → append `-2`, `-3`, ….
- `list`/empty → `action:"list"`; show active projects (name, slug, workspace, prefix, In Progress/For Review items, due watches) + `legacy` stores with `import <slug>` hint; stop. `list archived` → `action:"list", archived:true`; show archived; stop.
- `import <slug>` → `action:"import", slug`; report tasks/workers, warnings, inactive legacy watchers, backups; tell owner `/reload` or restart; stop.
- `new <slug> [goal...]` → no goal words: ask, stop. Choose workspace (below); one `create` call takes the batch array `tasks: [{title, goal, doneBar, constraints, tag, joins, goalId, runtime, ...}]` (one item per independent workstream, each non-empty `goal`, `doneBar`, `constraints`; same `goalId` for one owner goal). Existing integration task → set `joins` to slice ids (or update before spawn). Show `userPreferences.lines` if present; leave personal file unchanged; copy to project only after later approval. `needsInitialCommitApproval` → show `files`/`secrets`, wait before spawning. Git-identity `warning` keeps store+Queued tasks. Legacy refusal → owner runs `/opencode-local-project import <slug>`. Else spawn returned Queued tasks this turn (spawn asking initial-commit approval: show files/secrets, wait). Reply: workspace, task ids, started workers, waiting items.
- `archive <slug>` → `archive`; report stopped tasks, kept questions, `pausedWatches`, `removedBindings`. `unarchive <slug>` → `unarchive`; report `ownerStop`/still-stopped, `workspaceProblem`+`message` (work paused; fix or `attach newWorkspace`, retry), or resumed tasks/failures.
- `<slug> [instruction...]` → `attach` (`slug`, `wake:false`); if `archived:true`, say so, stop; else handle under **Every turn**.

## Workspace, binding, git

New project: absolute folder fitting goal (create if needed), tell owner. Never home or folder bound to another store; if owner named one, pick another and say why. Extra repos: `add_workspace`.

**Relocation:** owner-started `attach` (never wake) moves store whose workspace is home/missing/foreign-bound to fresh folder or `newWorkspace` (unless home/root/file/foreign-bound), waiting while active work uses it; updates paths/bindings; returns `relocation`; report and suggest `/reload` if old folder open. Archived/stopped stores don't relocate. `unarchive`/`continue` may return `workspaceProblem`; work paused until fixed/relocated and retried.

Plugin writes `.opencode/opencode-local-project.md` in workspace(s), excludes it plus `.opencode/worktrees/` and `.opencode/local-project-done/` in git `info/exclude`; skips home/missing/foreign targets. Report `bindingWarnings`. Binding created/restored in open folder → tell owner `/reload`/restart.

`create`/`spawn` check git identity, initial commit only for empty repo or secrets-only/coordinator-`.gitignore`. `create` saves store+Queued tasks before git checks; hard failure returns `warning`/`gitError`, work kept. Untracked files needing approval → `needsInitialCommitApproval` + `files`/`secrets`; show non-secret files and every secret path, wait; then `spawn` with `approveInitialCommit:true` (`pendingInitialCommits`). Non-git extra workspace stays Queued (`repo_not_git_checkout`); git failure stays Queued (`git_identity_failed`). Overnight plan gets new identity appended.

## Legacy stores

Legacy = `project.json`, `notes.md`, `handoff.md`, `preferences.md`, `principles/`, `workflows/` without `state.json`. `list` reports `legacy`; `create` refuses overwrite. `import` backs up notes/handoff/preferences as `*-legacy.md`, writes plugin preferences template, replaces principles, parses tasks/workers/decisions/questions into `state.json`, regenerates views, rewrites bindings. Report old rules in `preferences-legacy.md`, inactive `legacyWatchers`/`warnings`, `/reload`/restart; stop.

## Every turn

Skill stays active for later messages and `opencode-local-project wake:` messages. Start each turn with `oc_lp_project action:"attach"`, explicit `slug` when known, `wake:true` only when text starts with `opencode-local-project wake:`. cwd not project workspace or no binding → pass `slug` every call. Synthetic `description` is a label; classify by text.

`attach` returns compact `project`, active `tasks`, `forReview`/`queued` ids, `awaitingOwner`, `dueWatches`, `store`, `joinReady`, optional `overnight`/`userPreferences`/`pendingInitialCommits`/`bindingWarnings`/`relocation`/`checkoutRecovery`/`unhandledDoneLine`/`reconciled`. Use `oc_lp_task list`/`get` for titles/details/reports (`get` is a digest by default with report preview and next action; pass `full:true` for goal/doneBar/constraints, full report, and coordinator notes). Report relocation/checkout recovery/reconciliation; handle `unhandledDoneLine` via **Worker finish** now. `overnight.reportDue` on owner message → give report, clear; owner returns before future report → give report, clear, continue.

Archived: no workflow; owner message → say archived, stop; wake → nothing. `ownerStop:true`: no wake workflow; only owner continue/resume lifts via `continue`; other owner messages get stopped status unless informational.

Routing:

1. **Owner message:** do instruction. New work → `oc_lp_task create` (full `goal/doneBar/constraints`, shared `goalId`), then `spawn` desired Queued tasks. Follow-up → `steer`, not spawn. For Review accepted → `set_status "Done"`; sent back → `steer`; cancel → `set_status "Canceled"`. Answer to question → `oc_lp_task answer` or `steer kind:"answer"`. Stop/pause/finish for now → `stop`; continue → `continue`; cleanup → **Cleanup**; archive Done rows → `archive_done`; merge non-PR branch → `merge_local`.
2. `opencode-local-project wake: worker ...` → **Worker finish**.
3. `... wake: PR keep-ready watch ...` → `oc_lp_pr sync` named task/PR, then **Pull requests**.
4. `... subscription "<name>" is due.` → rest is prompt; do this tick; update/remove via `oc_lp_watch`; `wake:true`, not owner message.
5. `... subscription "<name>" expired and ended.` → tell owner; no workflow; stop.
6. `... overnight report time is due.` → give report, `clear_report`, stop.
7. Other owner message → update tasks, reply actionably; not a normal coding session.

Confirm every call succeeded before replying; report errors, don't invent state.

## Worker finish

Completion (OpenCode idle hook or Grok ACP turn end) reads done file + last report, files report at `internal/<TASK-ID>.md`, updates state, wakes with task, worker, done line, merge-check result for worktree commits, and a compact report preview (Summary line or first meaningful paragraph, ~250 chars by default; full: report file or `oc_lp_task get full:true`). Stopped wakes include checkout triage (HEAD, dirty count, commits ahead) when available; replacement kickoffs append a compact handoff line. A stray untracked root file whose name/content is a valid commit hash is recovered as the done line and removed. A transient turn error or still-running background work auto-resumes the worker once before stopping. Short/single-line no-done-line report labeled `Report (last message — no report written)`; repeated no-done stop suggests `replace`. Coordinator notes: `add_note` → `internal/<TASK-ID>-coordinator.md`; rolling report rotates to `internal/<TASK-ID>-attempt-<N>.md`. Done line = first line of done file; handle once:

- **`stopped: owner: <question>`**: Open Question recorded, task stays In Progress. After `attach`, reply with question; don't steer/replace/cancel until answered.
- **`stopped: owner stop`** (or reason starts `owner stop`): `stop`, tell owner, no steer until `continue`.
- **Other `stopped: ...` or missing/empty done file**: not finished. Reply reason + session/provider error. Fix now via `steer`; repeated no-done-line stop → `replace` (optional fresh model). No report ≠ finished. Blocked worktree registration/cannot steer → tell owner, don't loop. Shared-checkout conflict → report/steer when free; never edit product files.
- **Commit hash or `none`**: claimed complete. Before For Review, this turn:
  - Re-run claimed tests, lint, typecheck, done-bar command in task checkout; no `git commit`.
  - Files changed and owner didn't say no commit → `git log` newest substantive commit subject names task id (ignore merge/no-file commits); worktree commit on `coord/<TASK-ID>`.
  - Read/open artifact named by done bar. Visible/operable → drive with browser/computer-use (computer-use if no browser). Passing test/render/HTTP status ≠ exercising surface; pressing control ≠ hearing sound. Drive each commit once; write screen result to `internal/<TASK-ID>.md`.
  - Failure/short-of-quality → `oc_lp_worker steer` with output and what's short; plugin sets In Progress, supersedes done line, mints token, increments redirects, replaces after two. Reply failure + fix started; don't wait for owner.
  - Checks pass and coordinator believes fully complete → `oc_lp_task set_status "For Review"`; lead with owner action, include PR link. If the wake merge check reported CONFLICT or base ahead, steer the worker to merge the base branch and rerun checks first; if set_status returns `untrackedFiles`/a warning, have them committed or removed before merging. Then join check in **Overnight and joins**.

If owner message/wake arrives while `worker.pending` set, handle pending results first. `steer` `ok:false` for waiting-on-owner/finishing/archived/closed/stopped is final; don't spawn a workaround.

## Tasks, workers, steering

- Project-level standing text for every kickoff: `oc_lp_project set_preamble` stores `goalPreamble` (prepended to each worker's Goal at spawn/replace; empty clears) so shared art/scope rules are not repeated in every task goal.
- `spawn`: creates/reuses `coord/<TASK-ID>` worktree/branch, checkout, task-first worker name (e.g. `GRA-35 (W-38) Depth pass`) + token, kickoff from store principles, backend session. Args: `taskId` + optional task fields (`goal, doneBar, constraints, tag, form, repo, runtime, shipPr, pr, startPr, start, agent, model, workerName`); never worker session id.
- Runtime: auto from resolved model—Grok → `grok-build-cli`, others → `opencode`. No model: explicit `runtime` > task (`create`/patch) > project `workerRuntime` (`set_worker_runtime`) > `opencode`. Model precedence unchanged. Explicit `runtime` on `spawn`/`replace` overrides routing; refused on non-replacing `steer`. Spawn persists resolved runtime on task. **Grok worker models default to `grok-build-cli`; avoid OpenCode xAI/opencode-go Grok routes unless an explicit runtime override is required.** Grok runs ACP in checkout with same done-file/wake contract; `model` (`grok/grok-4.7#high` or `xai/...`) maps id → `--model`, variant → reasoning effort (none/minimal/low/medium/high/xhigh/max); none = Grok default. Steer cancels active Grok turn and continues session; resume uses `session/load`; failed load → replace on resume/answer.
- Worker routing schedules: `oc_lp_project set_worker_routing` stores routes `{days?, start?, end?, tz?, chain}`; a matching route chain is used after explicit model/runtime and tag mapping, before project default. A quota/rate-limit stop on a scheduled worker auto-replaces once on the next chain model (with a compact handoff) before waking the coordinator.
- Model: `"provider/model#variant"` or `{providerID,id,variant?}`. Order: explicit → tag mapping (`set_worker_model`) → project default → worker agent model → coordinator model. `tag` lowercased; single-item `tags` accepted; unknown patch fields rejected; `model:null` clears; `model` only on `spawn`/`replace`, refused on non-replacing `steer`. `replace` = `steer` with `replace:true` (`message` optional, default continuation). Worker summaries include effective `model` when set.
- Shared-checkout conflict: `coord/<TASK-ID>` checked out in shared checkout → clean checkout switches to `hold/<TASK-ID>` (`holdBranch`), worktree created; dirty checkout records `checkoutBlocker`, stays Queued, returns `checkout_blocked` + paths. Report paths/wait; later owner-turn `attach` rechecks (`checkoutRecovery`), clears, retry. Hold branch restored/removed on Done/Canceled/cleanup when safe.
- One worker per workstream; shared `goalId` for one goal's tasks; follow-up = `steer`.
- `steer` kinds: `corrective` (default), `resume`, `answer`. Corrective increments `redirects`; after two, interrupts and starts fresh worker on same checkout with consolidated kickoff. Resume/answer falls back to fresh worker if old session unreachable (including failed Grok `session/load`). Failure leaves task/done/token/redirects unchanged; report error. Refused while waiting owner, finishing result, archived, closed, stopped. `oc_lp_worker pause` (alias `stop`) interrupts an active worker and keeps the task In Progress; resume with `steer kind:"resume"`.
- Joins: `joins:[slice ids]` = kickoff slice branches + merge/conflict/combined-check instructions. Existing queued integration task → update its `joins` before spawning; goals with non-canceled joiner leave `joinReady`. `attach.joinReady` reports `goalId` groups when all non-canceled pieces of a multi-task goal are For Review/Done and no joiner exists.
- Stacked: continuing open PR → set `parentId`, spawn with `startPr:<parent PR>`; don't store parent PR as child `pr`; record child's PR once open. Parent merge (remote/local) marks child `retargetPending`; next steer/kickoff gives fetch/merge/resolve/recheck/push/update-base instructions, then clears it.
- `update` edits `patch` `{pr, doc, tag, joins, parentId, goalId, title, goal, doneBar, constraints, goalAppend, doneBarAppend, form, repo, shipPr, runtime, autoStart}`; appends add text without resending the existing field. A queued task with `autoStart:true` and `joins` all Done auto-spawns when the last join becomes Done (or via `merge_local markDone`). `get` returns a digest (id, title, status, tag, branch, `goalId`/`joins`, worker status/model/runtime/attempt, done line, `reportPreview`, `reportPath`, `nextAction`); `light:true` returns just id/status/worker/joins/mergeCheck; `full:true` adds goal/constraints/full report and coordinator notes. `oc_lp_project set_wake_preview` sets `wakePreviewChars` (50-1000). `add_note` appends coordinator note (warns above ~800 chars); `add_decision` works on project/task tools; `archive_done` moves eligible Done rows to `archived.md` (`taskIds?`). `set_status "Canceled"` on In Progress interrupts worker, clears done/pending/state, stops PR watches, releases hold branch when safe.

## Pull requests

`spawn` with `shipPr:true` uses ship-pr workflow (non-draft PR, targeted checks, PR URL). Record PR via `update`. Tick → `oc_lp_pr sync` (`taskId`, `pr` or recorded): checks PR, merge-tree, CI vs base, review threads, redirects; steers on new failures; removes watches on closed/merged PR. Report merge and CI status separately. `ready:true` = open/non-draft, clean merge, no pending checks/PR-only failures, unresolved threads answered; `allowNoChecks:true` only if repo has no CI. Ready + complete → coordinator decides merge; never merge if owner reserved it. `merge` needs For Review, pins checked head, confirms GitHub `MERGED` (merge-queue exit 0 → `{merged:false,queued:true}`; later sync records). Workers never merge; deploy stays owner. `merge_local` merges non-PR For Review worktree branch into clean shared checkout (or `baseBranch`), preflights merge-tree, `conflict:true` leaves state unchanged; returns `summary` diffstat (`verbose:true` adds full output; `markDone:true` moves the task to Done after success; `verify:true` runs the project verify command after merge); shared-form task records merged commit. Configure `oc_lp_project set_verify` (command) and `set_known_flakes` (substrings); `oc_lp_pr verify` (optional `taskId`) runs it and returns compact evidence with status `pass`, `pass-with-known-flake`, or `fail`. Keep PR ready: `oc_lp_watch add_pr` (`taskId`, `pr`, optional `repo`, `interval` 15m); tick → `sync`.

## Watches and reports

Timers plugin-owned, run only while OpenCode runs, re-arm from state on load; missed recurring slot fires once late, then resumes; failed delivery retries ~1/min. Tell owner this limit once.

- PR watch: `add_pr` min 30s; `list`/`pause`/`resume`/`remove` by id.
- Subscription: `add_subscription` (`label`/`name`, self-contained `prompt`, `trigger` or `every`/`cron`/`tz`/`at`; optional `taskId`, `pr`, `expires`). Min 1m; 5-field cron + IANA `tz`; expiry ends subscription and wakes owner without running prompt. Prompt names project/store/task/action; no duplicate active names. Stale stop/archive pause resumes when active. Wake header `opencode-local-project wake: subscription "<name>" is due.` then prompt.
- Report: `set_report` (`at` future/in…, optional `planFile`) marks overnight + arms timer; wake → give report, `clear_report`. Owner returns early → give report, clear, continue.

## Overnight and joins

Owner hands over goal, steps away: write one-page plan under store `docs/`, queue/spawn one task/worker per independent workstream with shared `goalId`, set report timer if named, keep work moving. Plan states report rule: future named time = timer wake; no time/past = due on owner's next message (`overnight.reportDue`). Owner stop → `stop`. Git identity recorded overnight appended to plan.

Every turn, check goals with 2+ non-canceled workstreams: `attach.joinReady` all For Review/Done and no joiner (or from context if no `goalId`) → create one joining task (`joins`, same `goalId`, combined goal), spawn it. Joiner opens no PR unless owner asked, never merges shared checkout; coordinator decides after full completion. Single workstream: none.

## Cleanup

Owner asks cleanup → `oc_lp_cleanup` with slug. Removes finished worktrees, prunes missing registrations, deletes merged `coord/`/`hold/` branches for Done/Canceled, reports stale dirs, removes dead/foreign extra workspaces; active tasks protected. Read `keptWorktrees`, `keptBranches`, `staleDirs`, `messages`; with owner agreement rerun with `confirmBranches:true`, `staleDirs:[paths]`, `removeWorkspaces:[paths]`. `forceWorktrees:true` only force-removes clean worktrees; dirty never force-removed—owner commits/stashes/removes manually. Path matching case-insensitive on Windows. Report removed/kept and why.

## Stop, archive, memory

- `stop`: owner stop, pauses watches/subscriptions, interrupts running workers (closing Grok Build CLI processes), records stopped tasks. `continue`: resumes pause, steers stopped non-question tasks. `archive`: pauses activity, interrupts workers except owner-question tasks (keeps questions), removes bindings (`removedBindings`), marks archive-stopped tasks. `unarchive`: restores bindings/subscriptions; keeps owner stop if present, else resumes archive-stopped tasks. `status` read-only; `attach` records coordinator on owner turns.
- Standing rules: store `preferences.md`; personal rules: `<data>/local-projects/_user/preferences.md` (show when returned; copy only after later approval). Owner correction → dated project rule same turn.
- `docs/` owner, `internal/` evidence/scratch, `media/` clips. Never hand-edit `notes.md`, `handoff.md`, `state.json`. Clips: separate task/worker who didn't make change; clip in `media/`; no media path in PR body until file exists. Archive old rows: owner request or long Done list → `archive_done` (optional `taskIds`), move stale owner docs to `docs/archive/`.
