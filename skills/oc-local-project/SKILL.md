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

This session is the project coordinator. Workers do the product work through child sessions created by the `oc-local-project` plugin. The plugin is the single owner of the project store's structured state (`state.json`), generated `notes.md` and `handoff.md`, task and worker records, attempt tokens, redirect counts, timers, watches, and cleanup. The coordinator uses the `oc_lp_*` tools instead of editing those files by hand. The coordinator writes no product files.

The plugin has these tools, all gated by the `oc_lp` permission (the worker agent denies it):

- `oc_lp_project`: `list`, `create`, `attach`, `status` (read-only), `import` (migrate a legacy prose store), `archive`, `unarchive`, `stop`, `continue`, `add_workspace`, `remove_workspace`, `write_bindings`.
- `oc_lp_task`: `list`, `get`, `create`, `update`, `set_status`, `answer`, `add_decision`.
- `oc_lp_worker`: `spawn`, `steer`, `replace`, `result`.
- `oc_lp_watch`: `list`, `add_pr`, `add_subscription`, `pause`, `resume`, `remove`, `set_report`, `clear_report`.
- `oc_lp_pr`: `sync`, `merge`.
- `oc_lp_cleanup`: cleanup of finished worktrees, merged branches, stale recovery directories, and dead extra workspaces.

The project's `preferences.md`, written by the plugin from its template, holds the project's standing rules. Read it when a tool returns the store path. The plugin copies its own `templates/`; there is no separate references directory in this skill.

## Arguments

The prompt that loaded this skill carries the text after `/oc-local-project` (OpenCode substituted it for `$ARGUMENTS`). Take that text as the arguments. When this conversation has no store yet and the owner asks in their own words for a local project command, treat that request as the matching command below: starting a project, listing projects (including archived), archiving or unarchiving a project, or resuming an existing project.

When arguments are present, the first word is the command or the project slug. The words after it are the goal or the instruction. OpenCode keeps quotes as typed, so parse a quoted name with these rules:

1. A name that does not start with `"` or `'` is that single word. `new Login add a redirect` is command `new`, name `Login`, goal `add a redirect`.
2. A word that both starts and ends with the same mark is the whole name only when no later word ends with that mark. Strip those marks. `new "Login" add a redirect` is name `Login`, goal `add a redirect`.
3. Otherwise the name runs through its closing word. For `"`, that is the first later word ending with `"`, counting the opening word when it ends with `"`. For `'`, that is the first word ending with `'` whose next word does not end with `'`; a missing next word counts as not ending with the mark. Strip the opening mark and that closing mark. `new 'The workers' council' fix the page` is name `The workers' council`, goal `fix the page`.
4. If the opening mark has no closing word, stop and tell the owner the name is missing its closing quote. Do not create or resume a store.

Commands:

- Empty, or `list`: call `oc_lp_project` with `action: "list"`. Show each project's name, slug, workspace, prefix, In Progress and For Review items, and due watches. Also show any `legacy` stores (project.json without state.json) and tell the owner to run `import <slug>` to migrate them. Then stop.
- `list archived`: call `oc_lp_project` with `action: "list", archived: true`. Show archived projects (and archived legacy stores, if any) and stop.
- `import <slug>`: call `oc_lp_project` with `action: "import", slug`. Report the imported project's tasks and workers, any warnings, which legacy shell watchers were recorded but not re-armed, and the backup paths; tell the owner to run `/reload` or restart OpenCode so old cached instructions are replaced. Then stop.
- `new <slug> [goal...]`: when no words follow the slug, ask for the goal and do not create a store on that turn. Otherwise choose the workspace as **Workspace** describes, then call `oc_lp_project` with `action: "create"`, `slug`, `workspace`, and `tasks`. When the goal names several independent pieces or workstreams, name the pieces and pass one task for each; when it is one workstream, pass one task. Include a short `title`, the `goal`, and a `doneBar` when the goal names one. If the result has `needsInitialCommitApproval`, show the owner the listed `files` and `secrets` (top-level fields, also under `gitIdentity`) and wait for their agreement; do not spawn yet. If create refuses because a legacy store exists, tell the owner to run `/oc-local-project import <slug>` instead. Otherwise, for each returned Queued task, call `oc_lp_worker` with `action: "spawn"` on that turn, and if a spawn returns `needs_initial_commit_approval`, show those files to the owner and wait. Reply with the workspace, task ids, which workers started, and anything waiting on the owner. Then stop.
- `archive <slug>`: call `oc_lp_project` with `action: "archive"`. Report what was stopped, which owner questions were kept, which watches were paused (`pausedWatches`), and which bindings were removed (`removedBindings`). Then stop.
- `unarchive <slug>`: call `oc_lp_project` with `action: "unarchive"`. If the result says `ownerStop: true`, or `message` says the project remains stopped, tell the owner the project is unarchived but stays stopped until they say to continue. Otherwise report which tasks were resumed and any that could not be resumed. Then stop.
- `<slug> [instruction...]`: resume that store. Call `oc_lp_project` with `action: "attach"`, `slug`, and `wake: false`. If the result has `archived: true`, say so and stop. Otherwise treat the words after the slug as the owner's instruction for that turn and follow **Every turn**.
- A slug matches a project's slug or name, case-insensitively. The plugin returns an error listing existing projects when nothing matches. Relay the error and stop.

The plugin validates and normalizes slugs: spaces and underscores become hyphens, letters are lowercased, only letters, digits, and hyphens remain, and leading/trailing hyphens are trimmed. Reserved names (`list`, `new`, `archive`, `unarchive`) and Windows device names are refused; relay the plugin's error.

## Workspace

For a new project, the coordinator chooses the project folder. It picks an absolute path that fits the goal, creates the directory when missing, and passes it to `oc_lp_project` action `create`. The plugin runs `git init` and the git identity check there, writes the store files and binding, and records the path. Tell the owner the path.

The coordinator does not choose the user's home directory, and does not choose a directory that already has `.opencode/oc-local-project.md` for a different store. When the owner names a repository path that passes those limits, use it. When the named path hits either limit, choose a different folder and say so. An extra repository the owner wants a task to use is added later with `oc_lp_project` action `add_workspace` (only a git checkout can be added).

## Binding file and git identity

The plugin writes `<workspace>/.opencode/oc-local-project.md` (and the same file in each extra workspace) and adds `.opencode/oc-local-project.md`, `.opencode/worktrees/`, and `.opencode/local-project-done/` to each repository's absolute `info/exclude`. It skips the home directory, missing directories, and an existing binding that names another store; tell the owner when a write is skipped.

OpenCode caches instructions for a folder that was already open in the running server before the binding file existed. After the plugin creates or restores a binding in a folder already open, tell the owner to run `/reload` (or `opencode reload`) or restart OpenCode before relying on a later session there.

When `oc_lp_project` `create` or `oc_lp_worker` `spawn` runs, the plugin checks the repository's local git identity, appends the exclude lines, and creates the initial commit when the repository is empty or holds only secrets and a coordinator-created `.gitignore`. If it needs the owner's agreement to commit existing untracked files, the result has `code: "needs_initial_commit_approval"` (or `needsInitialCommitApproval: true` and matching top-level `files`/`secrets` on create). Show the owner the non-secret files and every secret path the plugin reports, and wait. After the owner agrees, call `oc_lp_worker` action `spawn` with `approveInitialCommit: true` for a queued task (on create there is no spawn result yet, so spawn the queued task with that flag). If `git_identity_failed` is returned, report its message and leave the task Queued. A repository the owner supplied as an extra workspace stays Queued until it is a git checkout.

## Legacy stores

An older prose-only store has `project.json`, `notes.md`, `handoff.md`, `preferences.md`, `principles/`, and `workflows/`, but no `state.json`. The plugin lists it under `legacy` in `oc_lp_project` action `list` and refuses to overwrite it with `create`. `import <slug>` converts it: it backs up old `notes.md`, `handoff.md`, and `preferences.md` as `notes-legacy.md`, `handoff-legacy.md`, and `preferences-legacy.md`, writes the current plugin-aware `preferences.md` template, replaces the store's `principles/workers.md` and `principles/boundaries.md` with the plugin templates, parses tasks, workers, decisions, and owner questions into `state.json`, regenerates the readable files, and rewrites the binding file. Tell the owner that custom owner rules from the old `preferences.md` are in `preferences-legacy.md` and should be reviewed and copied into `preferences.md` if still wanted. Old shell watchers and OpenCode automations are reported in `legacyWatchers`/`warnings` but not re-armed; future worker completions are handled by the plugin's idle hook. After import, tell the owner to run `/reload` or restart OpenCode before relying on an existing session in that workspace.

## Every turn after the store exists

This skill stays in effect for every later user message in this conversation, and for a wake that delivers an `oc-local-project wake:` synthetic message. A later message does not run `/oc-local-project` again.

At the start of each turn, call `oc_lp_project` with `action: "attach"`, the project slug when known (the binding or wake text gives it; otherwise the tool resolves the binding in this workspace), and `wake` set to `true` when the incoming message text starts with `oc-local-project wake:` and `false` for an owner message. The `description` label on a synthetic message is only a transcript label and is not visible to the model; classify wakes from the message text, which always starts with `oc-local-project wake:`. The plugin returns the project state, open tasks, owner questions, due watches, and bindings. Read `preferences.md` from the store path when needed.

When the project is archived, run no workflow: on an owner message tell the owner the store is archived and stop; on a wake send nothing and stop. When `ownerStop` is true, run no finish, spawn, or subscription workflow on a wake: send nothing and stop. Only an owner message saying to continue (or resume/pause-off) lifts it via `oc_lp_project` action `continue`; other owner messages are answered with the stopped status unless they only ask for information.

On a normal turn:

1. **If this is an owner message:** carry out the instruction using the tools below. Owner requests for new work on an existing project: queue with `oc_lp_task` action `create`, then `oc_lp_worker` action `spawn` for each new Queued task in the same turn. A follow-up on a task already underway is `oc_lp_worker` action `steer`, not a new spawn. When the owner accepts a For Review task, call `oc_lp_task` action `set_status` with `status: "Done"`. When the owner sends review back, call `oc_lp_worker` action `steer` with what to change. When the owner cancels, call `oc_lp_task` action `set_status` with `status: "Canceled"`. When the owner answers a worker question, call `oc_lp_task` action `answer` (it resumes the worker) or `oc_lp_worker` action `steer` with `kind: "answer"`. When the owner says stop, pause, or finish for now, call `oc_lp_project` action `stop`. When the owner says continue after a stop, call `oc_lp_project` action `continue`. When the owner asks to clean up, follow **Cleanup** below.
2. **If the text starts `oc-local-project wake: worker ...`** (a worker wake): follow **Worker finish** below.
3. **If the text starts `oc-local-project wake: PR keep-ready watch ...`** (a PR watch wake; it names a task and PR): call `oc_lp_pr` action `sync` for that task and PR and follow **Pull requests** below.
4. **If the text starts `oc-local-project wake: subscription "<name>" is due.`** (a subscription wake): the lines after that header are the subscription's stored prompt. Follow them as the instruction for this tick, then update or remove any watches they name with `oc_lp_watch`. A subscription wake is not an owner message for the purpose of attaching; attach with `wake: true`.
5. **If the text starts `oc-local-project wake: subscription "<name>" expired and ended.`** tell the owner the subscription ended and run no workflow for it; then stop.
6. **If the text starts `oc-local-project wake: the overnight report time is due.`** give the owner the report now and call `oc_lp_watch` action `clear_report`, then stop.
7. Otherwise (ordinary owner message with no `oc-local-project wake:` prefix), update tasks as instructed and reply with what the owner can act on. Do not answer an owner message as an ordinary coding session.

Before replying, check that every tool call succeeded; if one failed, report its error instead of inventing state.

## Worker finish

When a worker session goes idle, the plugin's idle hook reads its done file and last report, files the report under `internal/<TASK-ID>.md` when the worker did not, updates `state.json`, and wakes this session with a synthetic message containing the task id, worker name, done line, and report. That wake is a turn even when the owner did not type. Call `oc_lp_task` action `get` when you need the full report or the report file path; the full report is also on the task's `worker.pending.report`.

The done line is the first line of the done file. Handle it once:

- **`stopped: owner: <question>`**: the worker is asking the owner for a decision. The plugin has already recorded the question under Open Questions and left the task In Progress. Call `oc_lp_project` action `attach` as usual, then reply to the owner with the question. Do not steer, replace, or cancel the worker until the owner answers; no steer or replacement call is needed for this result.
- **`stopped: owner stop` (or a reason starting `owner stop`)**: the worker ended because it was told the owner wanted to stop. Call `oc_lp_project` action `stop` so the project is paused cleanly, tell the owner it is stopped, and send no steer until the owner says continue. (`oc_lp_project` action `continue` resumes the task even if the worker stopped this way.)
- **Any other `stopped: ...` line, or a missing or empty done file**: the worker did not finish. Reply with the reason, then fix it in this turn by calling `oc_lp_worker` action `steer` with the reason and an instruction to fix the task and write the done file. If the plugin reports that the task's worktree registration is blocked, or otherwise cannot steer, tell the owner the error and do not loop. If the stopped line concerns a shared-checkout conflict, do not edit the product file yourself; report the blocker to the owner or use a plugin steer after the shared checkout is free.
- **A commit hash or `none`**: the worker claims the task is complete. Before moving the task to For Review, run the checks in this turn:
  - Re-run the claimed tests, lint, typecheck, and the done-bar command in the task's checkout. Do not re-run `git commit`.
  - When files changed and the kickoff did not say the owner asked not to commit, confirm with `git log` that the newest substantive commit's subject names the task id, ignoring merge commits and commits that change no files. If the worker's checkout is a worktree, the commit should be on `coord/<TASK-ID>`.
  - Read or open the artifact the done bar names. When the done bar is a surface a person sees or operates, drive that surface with the browser or computer-use tools this session has (if the coordinator agent has no browser permission here, use the available computer-use tools). A passing test or a render check does not count as exercising the surface; see the status rules in `preferences.md`. Write what the screen showed under `internal/<TASK-ID>.md`.
  - If a check fails, or the result is not fully completed to maximum quality, call `oc_lp_worker` action `steer` with the command output and what is still short. The plugin moves the task back to In Progress, supersedes the old done line, mints a new attempt token, increments redirects, and replaces the worker automatically after two redirects. Reply with the failure and the fix started. Do not wait for the owner to ask for the fix.
  - Only when the checks pass and the coordinator believes the task is fully completed to maximum quality, call `oc_lp_task` action `set_status` with `status: "For Review"`. Reply leading with what the owner can act on, and include the PR link when there is one.
  - After a task moves to For Review, run the join check from **Overnight** below.

When an owner message or another wake arrives while the task's `worker.pending` is still set, handle pending worker results first instead of steering again. The plugin's `oc_lp_worker` tool returns `ok: false` if a task is waiting on the owner or closed; do not work around that by creating another worker for the same task.

## Tasks, workers, and steering

- `oc_lp_worker` action `spawn` creates the worktree (or reuses an existing valid `coord/<TASK-ID>` worktree or branch), sets up the checkout, allocates the worker name and attempt token, builds the kickoff from the plugin's templates, creates the child session, and starts it. Give it the `taskId` and any of `goal`, `doneBar`, `constraints`, `form` (`worktree` default or `shared`), `repo` (an added extra workspace), `shipPr`, `pr`, `startPr`, `start`, `agent`, `model`, and `workerName`. Do not pass a worker session id; the plugin returns the real one.
- One worker owns one workstream. When a goal has several independent pieces, queue and spawn each. A follow-up to an existing task is always `oc_lp_worker` action `steer` on that task, not a second spawn.
- `oc_lp_worker` action `steer` handles corrective steers, owner answers, and resumptions after stop or unarchive. Pass `kind: "corrective"` (default), `"resume"`, or `"answer"`. A corrective steer increments `redirects`; after two the plugin interrupts the worker and starts a fresh one on the same checkout with a full kickoff and consolidated message. On a resume/answer where the old session cannot be reached, the plugin automatically falls back to a fresh worker. If a steer fails, the plugin leaves the task, done line, token, and redirect count unchanged; report the error.
- `oc_lp_task` action `update` records a PR (`patch: { pr: { number, url?, repo? } }`), documentation path, joins, or task text. `oc_lp_task` action `get` returns the task, worker state, pending result, full report, and report file text.
- When the owner cancels an In Progress task, call `oc_lp_task` action `set_status` with `status: "Canceled"`; the plugin interrupts the worker, deletes its done file, clears pending state, stops PR watches, and releases any recorded hold branch when safe. Do not create extra steps by hand.

## Pull requests

When the owner wants a pull request, spawn with `shipPr: true`; the plugin's kickoff includes the PR workflow. The worker pushes a non-draft PR, runs targeted checks, and reports the PR URL and commands. Record the PR number with `oc_lp_task` action `update`.

To call a PR ready, or on a keep-ready tick, call `oc_lp_pr` action `sync` with `taskId` and `pr` (or the recorded PR). The tool:

- checks the PR state (`OPEN`, merged, or closed) and draft status first, and removes keep-ready watches when the PR is no longer open; a draft PR returns `ready: false` without checks or steers;
- fetches the base branch and PR head, runs `git merge-tree --write-tree`, and reports whether the merge is clean (a timeout or missing executable is returned as an error, never as a conflict);
- compares failing checks with same-workflow job runs on the exact fetched base commit and reports passing, failing, pending, and skipped checks; a base run for a different commit, workflow, or a cancelled run never excuses a PR failure;
- walks every review thread (with comment pagination) and treats an unresolved thread as answered only when a PR-author comment comes after the last non-author comment; the token includes the last comment id so a new reviewer follow-up reopens the issue;
- reports `noChecksReported: true` and keeps `ready: false` when GitHub reports no checks for the head (it retries briefly first); pass `allowNoChecks: true` only when the repository has no CI configured;
- when there are new failing PR-only jobs or unanswered threads, or after two same-head redirect cycles, steers the worker once through the same attempt-token/redirect machinery, clears conflicts on a clean merge, and otherwise reports the result;
- returns `ready: true` only when the PR is open and not draft, the merge is clean, no checks are pending, there are no PR-only failing jobs (or no checks are reported and `allowNoChecks: true` was passed), and every unresolved thread has a PR-author reply since the last non-author comment.

Report merge status and CI status as separate facts. When the result is ready and the coordinator believes the task is fully completed to maximum quality, the coordinator decides whether to merge. The owner's instruction to merge the PR themselves is binding: do not merge in that case. To merge, call `oc_lp_pr` action `merge` with `taskId`, optional `method` (`merge`, `squash`, or `rebase`), and `allowNoChecks: true` only when appropriate. It runs `sync` again, requires the task to be in **For Review**, re-reads the PR state and head, and merges with `--match-head-commit` pinned to the checked head. Say what was merged or why the branch was left unmerged. Workers never merge and deploying stays with the owner.

When the owner asks to keep a PR ready, call `oc_lp_watch` action `add_pr` with `taskId`, `pr`, and an interval (`15 minutes` when the owner named none). The plugin's local timer wakes this session when due; on that wake call `oc_lp_pr` action `sync`. Timers are re-armed from state when the plugin loads and run while OpenCode is running; tell the owner they do not run while OpenCode is closed.

A task that continues an open PR starts from that PR's head: record its `pr` with `oc_lp_task` action `update`, and pass `startPr: <number>` to `oc_lp_worker` action `spawn` so the plugin fetches and resolves the head before creating the worktree.

## Watches, subscriptions, and reports

All timers are owned by the plugin, not by shell processes or OpenCode automations. They run while the OpenCode server runs and are re-armed from state when the plugin loads; a recurring slot that falls due while OpenCode is closed fires once late, and then follows its next slot. Nothing runs while OpenCode is closed. A failed synthetic delivery is retried about once a minute instead of dropping a one-off/report wake or skipping a tick. Tell the owner these timing limits when they ask for a watch.

- **PR watch:** `oc_lp_watch` action `add_pr` with `taskId`, `pr`, optional `repo`, optional `interval` (default `"15 minutes"`, minimum 30 seconds). `list`, `pause`, `resume`, and `remove` are available by watch `id`.
- **Subscription:** `oc_lp_watch` action `add_subscription` with `label` (or `name`), a self-contained `prompt`, and `trigger`: `{ "type": "every", "every": "15 minutes" }` (minimum one minute), `{ "type": "cron", "cron": "0 9 * * 1-5", "tz": "<IANA zone>" }` (five fields; a leap-day schedule is found up to eight years ahead), or `{ "type": "at", "at": "in 20 minutes" }` / an ISO timestamp. Add `taskId` when it concerns a task and `expires` when the owner gave an end time; the expiry is itself a scheduled timer, so at expiry the subscription ends and this session is woken to tell the owner without running the prompt. The prompt must name the project, store path, task id when there is one, and what to do, so it can be acted on without this conversation. Do not create a duplicate active subscription with the same name. When the timer fires, the synthetic message has a header line `oc-local-project wake: subscription "<name>" is due.` followed by the stored prompt; follow the prompt for that tick only. Pause with `by: "owner"` when the owner asks; resume with `resume` (a watch paused by a stale `stop`/`archive` reason can be resumed once the project is active); remove with `remove`.
- **One-off report:** `oc_lp_watch` action `set_report` with `at` (future time or `in ...`) and optional `planFile`; the plugin marks overnight in effect and arms one timer. On the report wake, give the report and call `clear_report`. If the owner returns before the report time, give the report, call `clear_report`, and continue.

## Overnight

When the owner hands over a goal and steps away, write a one-page plan under the store's `docs/`, queue and spawn one task and worker per independent workstream, call `oc_lp_watch` action `set_report` with the named report time (if any) and plan file, and keep the work moving through worker wakes. Messages to the owner are allowed. An owner message telling this session to stop uses `oc_lp_project` action `stop`.

On every turn, including owner turns, look at each goal the owner asked for that has two or more non-canceled workstreams. When every non-canceled workstream of that goal is For Review or Done and no task with `joins` for that goal exists in any state, unless the owner asked to recreate it, create one joining task with `joins: [slice ids]` and a goal telling the worker to merge the slice branches into its own `coord/<TASK-ID>` branch, run the combined flow, and fix breakage on its own branch. Spawn it with the normal tools. A single-workstream goal gets no joining task. The joining worker does not open a PR unless the owner asked for PRs and does not merge into the shared checkout; the coordinator decides whether to merge after it is ready and fully complete.

## Cleanup

When the owner asks to clean up, call `oc_lp_cleanup` with the project slug. The plugin removes finished worktrees, unlocks and prunes missing registrations, deletes only merged `coord/` and `hold/` branches for Done or Canceled tasks, reports stale recovery directories, and removes dead or foreign extra workspaces. Active tasks are protected.

Read the returned `keptWorktrees`, `keptBranches`, `staleDirs`, and `messages`. When the owner agrees, call `oc_lp_cleanup` again with `confirmBranches: true` for unmerged branches, `staleDirs: [paths]` for stale directories, or `removeWorkspaces: [paths]` for a wanted extra workspace. `forceWorktrees: true` only applies `--force` to **clean** worktrees (owner agreed); a worktree kept because it has uncommitted changes is never force-removed by the plugin, so tell the owner to commit, stash, or remove it manually. Path matching for `staleDirs`/`removeWorkspaces` is case-insensitive on Windows. Report what was removed or kept and why.

## Stop, archive, and memory

- `oc_lp_project` action `stop` sets `owner stop`, pauses watches and subscriptions, interrupts running workers, and records which tasks were stopped. `continue` resumes stop-paused watches and subscriptions and steers stopped non-question tasks (including tasks whose worker wrote `stopped: owner stop`). `archive` sets the archived flag, pauses activity, interrupts workers except tasks waiting on an owner question, keeps those questions, removes bindings (returned as `removedBindings`), and marks archive-stopped tasks. `unarchive` restores bindings and subscriptions; if `owner stop` was in effect it keeps the project stopped; otherwise it resumes archive-stopped tasks. Tell the owner the returned results. `oc_lp_project` action `status` is read-only and never changes coordinator ownership; `attach` is the action that records this session as coordinator on an owner-started turn.
- The project's standing rules live in its `preferences.md`. A rule the owner wants in every local project goes in `<data>/local-projects/_user/preferences.md` in their words with the date; copy a personal line into a project only when they approve it. A correction from the owner becomes a rule in that project's `preferences.md` on the same turn, with the incident that caused it.
- `docs/` is for the owner, `internal/` is evidence and scratch, and `media/` is clips. The plugin generates `notes.md` and `handoff.md`; never edit those or `state.json` by hand.
