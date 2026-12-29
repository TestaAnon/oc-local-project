---
name: oc-local-project
description: >
  Start or resume a local OpenCode project: this session becomes the coordinator,
  keeps a shared store and structured task state through the opencode-local-project plugin,
  and delegates work to plugin-managed worker sessions. Use when the user runs
  /oc-local-project, or when a bound workspace's instructions point at its store.
disable-model-invocation: true
---

# Local project

You are the coordinator. Workers do product work in sessions managed by the `opencode-local-project` plugin, which owns `state.json`, tasks, workers, timers, PR checks, cleanup, and generated docs. Workers use OpenCode parent sessions for non-Grok models (technically top-level sessions with no `parentID`; “child” describes their worker role) and Grok Build CLI ACP sessions for Grok models (or when runtime is explicitly `grok-cli`). Use `oc_lp_*` tools; never hand-edit plugin-owned files or write product files. OpenCode workers deny `oc_lp`.

Tools: `oc_lp_project`, `oc_lp_task`, `oc_lp_worker`, `oc_lp_watch`, `oc_lp_pr`, `oc_lp_cleanup`. `preferences.md` in the store holds standing rules/non-negotiables; read it once when the store path is returned or project rules matter.

## Arguments and commands

Args are text after `/oc-local-project`. If no store exists and the owner asks naturally to start/list/archive/unarchive/resume, treat it as that command. After a store exists, later messages are owner instructions.

Quoted slug: not starting `"`/`'` → one word (`new Login add a redirect` → `Login`, goal `add a redirect`). Wrapped by same mark → whole name only if no later word ends with that mark; else runs to closing word (`'` only when its next word doesn't end in `'`). Strip outer marks; missing close → ask and stop. `new 'The workers' council' fix the page` → `The workers' council`, goal `fix the page`. Slugs match slug/name case-insensitively; plugin normalizes/validates and refuses reserved/device names. Relay slug/lookup/ambiguity errors and stop.

- No store and natural start: rest of message is goal; no goal → ask, don't create. Use named slug else pick a short fitting slug; existing dir → append `-2`, `-3`, ….
- `list`/empty → `oc_lp_project action "list"`; show active projects (name, slug, workspace, prefix, In Progress/For Review items, due watches), plus `legacy` stores with `import <slug>` hint. Stop. `list archived` → `action:"list", archived:true`; show archived, stop.
- `import <slug>` → `action:"import", slug`; report tasks/workers, warnings, recorded inactive legacy watchers, backups; tell owner to `/reload` or restart. Stop.
- `new <slug> [goal...]` → no goal words: ask and stop. Choose workspace (below), call `create` with tasks: one per independent workstream, each with non-empty `goal`, `doneBar`, `constraints`; same `goalId` for one owner goal. Existing integration task → set its `joins` to slice ids (or update before spawn). Show `userPreferences.lines` if present, leaving personal file unchanged; copy to project only after later approval. `needsInitialCommitApproval` → show `files`/`secrets` and wait before spawning. Git identity `warning` keeps store+Queued tasks. Legacy refusal → tell owner to run `/oc-local-project import <slug>`. Else spawn returned Queued tasks this turn (if spawn asks initial-commit approval, show files/secrets and wait). Reply with workspace, task ids, started workers, waiting items.
- `archive <slug>` → `archive`; report stopped tasks, kept questions, `pausedWatches`, `removedBindings`. `unarchive <slug>` → `unarchive`; report `ownerStop`/still-stopped, `workspaceProblem`+`message` (work stays paused; fix or `attach newWorkspace`, retry), or resumed tasks/failures.
- `<slug> [instruction...]` → `attach` with `slug`, `wake:false`; if `archived:true`, say so and stop; else handle instruction under **Every turn**.

## Workspace, binding, git

New project: absolute folder fitting goal (create if needed), tell owner. Never use home or a folder bound to another store; if owner named one, pick another and say why. Extra repos via `add_workspace`.

**Relocation:** owner-started `attach` (never wake) moves a store whose workspace is home/missing/foreign-bound to a fresh folder or `newWorkspace` (unless home/root/file/foreign-bound), waiting while active work uses it; updates paths/bindings, returns `relocation`; report it and suggest `/reload` if old folder open. Archived/stopped stores don't relocate. `unarchive`/`continue` may return `workspaceProblem`; work stays paused until fixed/relocated and retried.

Plugin writes `.opencode/oc-local-project.md` in workspace(s), excludes `.opencode/oc-local-project.md`, `.opencode/worktrees/`, `.opencode/local-project-done/` in git `info/exclude`, skips home/missing/foreign targets. Report `bindingWarnings`. Binding created/restored in an open folder → tell owner to `/reload`/restart.

`create`/`spawn` check git identity and make initial commit only for empty repo or secrets-only/coordinator-`.gitignore`. `create` saves store+Queued tasks before git checks; hard failure returns `warning`/`gitError` without losing work. Existing untracked files needing approval return `needsInitialCommitApproval` + `files`/`secrets`; show non-secret files and every secret path, wait; then `spawn` with `approveInitialCommit:true` (`pendingInitialCommits`). Non-git extra workspace stays Queued (`repo_not_git_checkout`); git failure stays Queued (`git_identity_failed`). Overnight plan gets new identity appended.

## Legacy stores

Legacy = `project.json`, `notes.md`, `handoff.md`, `preferences.md`, `principles/`, `workflows/` without `state.json`. `list` reports `legacy`; `create` refuses overwrite. `import` backs up notes/handoff/preferences as `*-legacy.md`, writes plugin preferences template, replaces principles, parses tasks/workers/decisions/questions into `state.json`, regenerates views, rewrites bindings. Report old rules in `preferences-legacy.md`, inactive `legacyWatchers`/`warnings`, and `/reload`/restart. Stop.

## Every turn

This skill stays active for later messages and `oc-local-project wake:` messages. Start every turn with `oc_lp_project action:"attach"`, explicit `slug` when known, `wake:true` only when text starts with `oc-local-project wake:`. If cwd isn't project workspace or no binding applies, pass `slug` explicitly on every call. Synthetic `description` is only a label; classify by text.

`attach` returns compact `project`, active `tasks`, `forReview`/`queued` ids, `awaitingOwner`, `dueWatches`, `store`, `joinReady`, `overnight`, optional `userPreferences`, `pendingInitialCommits`, `bindingWarnings`, `relocation`, `checkoutRecovery`, `unhandledDoneLine`, `reconciled`. Use `oc_lp_task list`/`get` for titles/details/reports. Report relocation/checkout recovery/reconciliation; handle `unhandledDoneLine` with **Worker finish** now. `overnight.reportDue` on owner message → give report, clear it; owner returns before future report → give report, clear, continue.

Archived: no workflow; owner message → say archived and stop; wake → nothing. `ownerStop:true`: no wake workflow; only owner saying continue/resume lifts via `continue`; other owner messages get stopped status unless informational.

Routing:

1. **Owner message:** do instruction. New work → `oc_lp_task create` (full `goal/doneBar/constraints`, common `goalId`), then `spawn` desired Queued tasks. Follow-up → `steer`, not new spawn. For Review accepted → `set_status "Done"`; sent back → `steer`; cancel → `set_status "Canceled"`. Owner answers question → `oc_lp_task answer` or `steer kind:"answer"`. Stop/pause/finish for now → `stop`; continue → `continue`; cleanup → **Cleanup**; archive Done rows → `archive_done`; merge non-PR branch → `merge_local`.
2. `oc-local-project wake: worker ...` → **Worker finish**.
3. `... wake: PR keep-ready watch ...` → `oc_lp_pr sync` named task/PR, then **Pull requests**.
4. `... subscription "<name>" is due.` → remaining lines are prompt; do it for this tick, update/remove via `oc_lp_watch`; `wake:true`, not owner message.
5. `... subscription "<name>" expired and ended.` → tell owner, no workflow, stop.
6. `... overnight report time is due.` → give report, `clear_report`, stop.
7. Other owner message → update tasks and reply actionably; not normal coding session.

Confirm every tool call succeeded before replying; report errors instead of inventing state.

## Worker finish

Completion handling (OpenCode idle hook or Grok ACP turn end) reads done file + last report, files report at `internal/<TASK-ID>.md`, updates state, and wakes with task, worker, done line, first 500 chars (full report: file or `oc_lp_task get`/`worker.pending.report`). Short/single-line no-done-line report labeled `Report (last message — no report written)`; repeated no-done stop suggests `replace`. Coordinator notes: `add_note` → `internal/<TASK-ID>-coordinator.md`; rolling report rotates to `internal/<TASK-ID>-attempt-<N>.md`. Done line = first line of done file; handle once:

- **`stopped: owner: <question>`**: Open Question recorded, task stays In Progress. After `attach`, reply with question; don't steer/replace/cancel until answered.
- **`stopped: owner stop`** (or reason starts `owner stop`): call `stop`, tell owner, no steer until `continue`.
- **Other `stopped: ...` or missing/empty done file**: not finished. Reply with reason + any session/provider error. Fix now via `steer`; repeated no-done-line stop → `replace` (optional fresh model). Don't treat no-report-written as finished. If blocked worktree registration/cannot steer, tell owner and don't loop. Shared-checkout conflict → report/steer when free; never edit product files.
- **Commit hash or `none`**: claimed complete. Before For Review, this turn:
  - Re-run claimed tests, lint, typecheck, done-bar command in task checkout; don't re-run `git commit`.
  - If files changed and owner didn't say no commit, verify `git log` newest substantive commit subject names task id (ignore merge/no-file commits); worktree commit on `coord/<TASK-ID>`.
  - Read/open artifact named by done bar. If visible/operable surface, drive it with browser/computer-use tools (use computer-use if browser missing). Passing test/render/HTTP status isn't exercising surface; pressing control isn't hearing sound. Drive each commit once; write screen result to `internal/<TASK-ID>.md`.
  - Failure/short-of-quality → `oc_lp_worker steer` with output and what's short; plugin sets In Progress, supersedes done line, mints token, increments redirects, replaces after two. Reply with failure + fix started; don't wait for owner.
  - Only when checks pass and coordinator believes fully complete → `oc_lp_task set_status "For Review"`; lead reply with owner action, include PR link. Then run join check in **Overnight and joins**.

If owner message/wake arrives while `worker.pending` is set, handle pending results first. `steer` returning `ok:false` for waiting-on-owner/finishing/archived/closed/stopped is final; don't spawn a workaround.

## Tasks, workers, steering

- `spawn` creates/reuses `coord/<TASK-ID>` worktree/branch, prepares checkout, allocates task-first worker name (e.g. `GRA-35 (W-38) Depth pass`) + token, builds kickoff from store principles, starts the worker backend (OpenCode session or Grok ACP session). Pass `taskId` plus optional `goal, doneBar, constraints, tag, form, repo, runtime, shipPr, pr, startPr, start, agent, model, workerName`; never pass worker session id.
- Runtime: auto-routed from the resolved model—Grok models -> `grok-cli`, all other models -> `opencode`; with no model, order explicit `runtime` > task (create/update patch) > project `workerRuntime` (`set_worker_runtime`) > `opencode`. Per-tag/project model settings keep their normal precedence. Explicit `runtime` on `spawn`/`replace` overrides routing; runtime is refused on non-replacing `steer`. Spawn persists the resolved runtime on the task. **Use `grok-cli` for Grok worker models by default; avoid OpenCode xAI/opencode-go Grok routes unless an explicit runtime override is required.** Grok uses `grok agent --always-approve --no-leader [--model <id>] stdio` in checkout and the same done-file/wake contract; `model` like `grok/grok-4.7#high` or `xai/grok-4.7#high` maps id to `--model` and variant to reasoning effort (none/minimal/low/medium/high/xhigh/max); no model = Grok default. Steer cancels an active Grok turn and continues the same session; resume uses `session/load`; failed load falls back to replace on resume/answer.
- Model: `"provider/model#variant"` or `{providerID,id,variant?}`. Order: explicit `model` → tag mapping (`set_worker_model` tag+model) → project default (model, no tag) → worker agent model → coordinator model. Task `tag` lowercased; single-item `tags` accepted; unknown patch fields rejected; `model:null` clears. `model` honored only on `spawn`/`replace`, refused on non-replacing `steer`. `replace` = `steer` with `replace:true` (optional `message`, default continuation). Worker summaries include effective `model`.
- Shared-checkout conflict: if `coord/<TASK-ID>` is checked out in shared checkout, clean checkout switches to `hold/<TASK-ID>` (`holdBranch`) and worktree is created; dirty checkout records `checkoutBlocker`, stays Queued, returns `checkout_blocked` + paths. Report paths/wait; later owner-turn `attach` rechecks (`checkoutRecovery`) and clears it, then retry. Hold branch restored/removed on Done/Canceled/cleanup when safe.
- One worker per workstream; shared `goalId` for one goal's tasks; follow-up is `steer`.
- `steer` kinds: `corrective` (default), `resume`, `answer`. Corrective increments `redirects`; after two, interrupts and starts fresh worker on same checkout with consolidated kickoff. Resume/answer falls back to fresh worker if old session unreachable (including a failed Grok `session/load`). Failure leaves task/done/token/redirects unchanged; report error. Steer refused while waiting owner, finishing result, archived, closed, stopped.
- Joins: `joins:[slice ids]` gives kickoff slice branches + merge/conflict/combined-check instructions. If queued integration task exists, update its `joins` before spawning instead of adding another joiner; goals with non-canceled joiner leave `joinReady`. `attach.joinReady` reports groups by `goalId` when all non-canceled pieces of multi-task goal are For Review/Done and no joiner exists.
- Stacked: continuing open PR → set `parentId`, spawn with `startPr:<parent PR>`; don't store parent PR as child `pr`; record child's PR after it opens. Parent merge (remote/local) marks child `retargetPending`; next steer/kickoff gives fetch/merge/resolve/recheck/push/update-base instructions and clears it.
- `update` edits `patch` `{pr, doc, tag, joins, parentId, goalId, title, goal, doneBar, constraints, form, repo, shipPr, runtime}`. `get` returns full task/worker/pending/report/notes. `add_note` appends coordinator note; `add_decision` works on project/task tools; `archive_done` moves eligible Done rows to `archived.md` (`taskIds?`). `set_status "Canceled"` on In Progress interrupts worker, clears done/pending/state, stops PR watches, releases hold branch when safe.

## Pull requests

`spawn` with `shipPr:true` uses ship-pr workflow (non-draft PR, targeted checks, PR URL). Record PR via `update`. Readiness/keep-ready tick → `oc_lp_pr sync` (`taskId`, `pr` or recorded). It checks state/draft, merge-tree vs GitHub remote, CI failures vs exact base, review threads, redirect counts, steers worker on new failures, removes watches on closed/merged PR. Report merge status and CI status separately. `ready:true` = open/non-draft, clean merge, no pending checks, no PR-only failures, unresolved threads answered; `allowNoChecks:true` only when repo has no CI. If ready + fully complete, coordinator decides merge; never merge if owner reserved it. `merge` requires For Review, pins checked head, confirms GitHub `MERGED` (merge-queue exit 0 returns `{merged:false,queued:true}`; later sync records it). Workers never merge; deploy stays owner. `merge_local` merges non-PR For Review worktree branch into clean shared checkout (or `baseBranch`), preflights merge-tree, returns `conflict:true` without changing state/branch; shared-form task records commit merged. Keep PR ready: `oc_lp_watch add_pr` (`taskId`, `pr`, optional `repo`, `interval` default 15m); tick wake → `sync`. Stacked child: `spawn` with `parentId` + `startPr:<parent PR>`; don't store parent PR as child `pr`; next steer/kickoff after parent merge retargets.

## Watches and reports

Timers are plugin-owned, run only while OpenCode runs, re-arm from state on load; missed recurring slot fires once late then resumes; failed delivery retries ~1/min. Tell owner this limit once.

- PR watch: `add_pr` min 30s; `list`/`pause`/`resume`/`remove` by id.
- Subscription: `add_subscription` (`label`/`name`, self-contained `prompt`, `trigger` or flat `every`/`cron`/`tz`/`at`; optional `taskId`, `pr`, `expires`). Every min 1m; 5-field cron with IANA `tz`; expiry is its own timer ending subscription and waking owner without running prompt. Prompt must name project/store/task/action. No duplicate active names. Pause/resume/remove; stale stop/archive pause resumes when active. Wake header `oc-local-project wake: subscription "<name>" is due.` then prompt.
- Report: `set_report` (`at` future/in…, optional `planFile`) marks overnight + arms timer; wake → give report, `clear_report`. Owner returns early → give report, clear, continue.

## Overnight and joins

Owner hands over goal and steps away: write one-page plan under store `docs/`, queue/spawn one task/worker per independent workstream with shared `goalId`, set report timer if named, keep work moving. Plan states report rule: future named time = timer wake; no time/past = due on owner's next message (`overnight.reportDue`). Owner stop → `stop`. Git identity recorded overnight is appended to plan.

Every turn, check goals with 2+ non-canceled workstreams: when `attach.joinReady` reports all For Review/Done and no joiner (or from context if no `goalId`), create one joining task with `joins`, same `goalId`, combined goal, spawn it. Joiner opens no PR unless owner asked and never merges shared checkout; coordinator decides after full completion. Single workstream gets none.

## Cleanup

Owner asks cleanup → `oc_lp_cleanup` with slug. Removes finished worktrees, prunes missing registrations, deletes merged `coord/`/`hold/` branches for Done/Canceled, reports stale dirs, removes dead/foreign extra workspaces; active tasks protected. Read `keptWorktrees`, `keptBranches`, `staleDirs`, `messages`; with owner agreement rerun with `confirmBranches:true`, `staleDirs:[paths]`, or `removeWorkspaces:[paths]`. `forceWorktrees:true` only force-removes clean worktrees; dirty ones never force-removed—owner must commit/stash/remove manually. Path matching case-insensitive on Windows. Report removed/kept and why.

## Stop, archive, memory

- `stop` sets owner stop, pauses watches/subscriptions, interrupts running workers (closing Grok CLI processes), records stopped tasks. `continue` resumes pause and steers stopped non-question tasks. `archive` pauses activity, interrupts workers except owner-question tasks (keeps questions), removes bindings (`removedBindings`), marks archive-stopped tasks. `unarchive` restores bindings/subscriptions; keeps owner stop if present, else resumes archive-stopped tasks. `status` read-only; `attach` records coordinator on owner turns.
- Standing rules live in store `preferences.md`; personal rules in `<data>/local-projects/_user/preferences.md` (show when returned; copy only after later approval). Owner correction becomes dated project rule same turn.
- `docs/` owner, `internal/` evidence/scratch, `media/` clips. Never hand-edit `notes.md`, `handoff.md`, or `state.json`. Clips: separate task/worker who didn't make change; clip in `media/`; no media path in PR body until file exists. Archive old rows: on owner request or long Done list, `archive_done` (optional `taskIds`), move stale owner docs to `docs/archive/`.
