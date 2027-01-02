# opencode-local-project

Current plugin version: **0.9.0**.

A local, non-cloud version of the Grok Build Projects workflow for OpenCode V2 (tested on 2.6.7+). The session you talk to is the **coordinator**: it keeps the project store, splits work into tasks, starts workers, checks their results, and decides merges. A **worker** is a separate session that does one task, runs its checks, and reports back. Workers run in OpenCode by default, or through Grok Build CLI via ACP when configured.

This release is **plugin-first**. The deterministic parts — task state, attempt tokens, redirects, worker sessions, timers, subscriptions, PR checks, archive/stop, cleanup, worktree setup, and rollback — live in a native OpenCode plugin (`plugins/opencode-local-project`). The skill, agent, command, and templates hold policy and judgment.

## What it provides

- **Token-lean context:** `oc_lp_project attach` returns compact active-task rows and For Review task ids only; `oc_lp_task get` (and `oc_lp_worker result`) returns a digest with report preview, report path, joins, merge check, and next action, while `light: true` returns only status/worker/joins/mergeCheck and `full: true` returns goals, constraints, full report, and coordinator notes. `oc_lp_task create` accepts a batch array with per-item fields; `oc_lp_task update` supports server-side `goalAppend`/`doneBarAppend`; worker wakes show a Summary/first-paragraph preview (~250 chars; `set_wake_preview` adjusts it) with a compact attach hint. `oc_lp_project set_preamble` stores standing project text prepended to every new worker kickoff goal so shared rules are not repeated per task. `set_worker_routing` stores time-window routes `{days, start, end, tz, chain}`; the first matched chain picks the spawn/replace model and a quota/rate-limit stop auto-replaces once on the next chain route with a compact handoff. `set_verify` stores a project verify command (run by `oc_lp_pr verify` and `merge_local verify:true`) returning compact evidence with `set_known_flakes` classification; `autoStart:true` queued tasks spawn when joins reach Done. Stopped wakes add checkout triage facts. `merge_local` returns a diffstat summary unless `verbose: true`, and `markDone: true` sets Done in the same call.
- **Coordinator and workers:** The coordinator plans work, starts workers, checks results, and decides merges; it does not edit product code. A worker does one task, runs checks, and reports back. In technical terms, OpenCode workers are top-level sessions that use `opencode-local-project-worker`; Grok workers use separate ACP sessions. Runtime follows the model—Grok uses `grok-build-cli`, others use OpenCode—and explicit `runtime` on spawn/replace can override it.
- **Persistent shared store:** `state.json` is the source of truth under `<opencode data>/local-projects/<slug>/`; `project.json`, `notes.md`, and `handoff.md` are generated readable views. `preferences.md` holds owner rules; `docs/`, `internal/`, and `media/` hold owner docs, evidence, and clips.
- **Workspace binding and relocation:** `.opencode/opencode-local-project.md` in the workspace and each extra workspace, plus exclude lines in each repository's `info/exclude`. A later session in a bound workspace loads the skill and attaches to the store. If a store's recorded workspace is the home directory, missing, or bound to another store, an owner-started `attach` relocates it to a fresh folder (or `newWorkspace`), rewrites paths/bindings, initializes git, and returns `relocation`.
- **Automatic worker lifecycle:** `oc_lp_worker spawn` validates the task before touching git, checks the repository's git identity and initial commit, creates or reuses the `coord/<TASK-ID>` worktree, allocates the attempt token and task-first worker name (for example `GRA-35 (W-38) Depth pass`), builds the kickoff (including a joining task's slice branches), starts the chosen worker backend (an OpenCode top-level session or a Grok Build CLI ACP session), and records the resolved runtime. A clean shared checkout that has the task branch checked out gets a `hold/<TASK-ID>` branch; a dirty one becomes a recorded `checkoutBlocker`. For OpenCode workers, the plugin's `experimental.idle` hook keeps idles with background work outstanding running (auto-resuming the worker once to wait in the foreground, including `background: true` shell tools whose completed tool state still carries `metadata.status = "running"` with a live PID), reads the worker's done file and final report, files the report under `internal/`, wakes the coordinator with a structured `opencode-local-project wake:` message, and retries failed notifications about once a minute from a durable outbox. A transient turn error ("Step interrupted", connection reset) auto-resumes the worker once before stopping. A stray untracked root file named or containing a valid commit hash is recovered as the done line and removed. Completed worktree commits get a non-mutating merge-tree check in the wake (conflict or base-ahead warning). Moving a task to For Review records untracked checkout files in `untrackedFiles` with a warning, and `merge_local` reports them too. For `grok-build-cli` workers, the same completion step runs when the ACP `session/prompt` turn finishes; the Grok session id is stored as the worker session id, and a lost Grok process is reconciled as a single stopped result after a plugin restart. `attach` also reconciles workers that went idle but were never processed and surfaces `unhandledDoneLine`.
- **Safe steering:** `oc_lp_worker steer` handles corrective steers, owner answers, and resumptions; `oc_lp_worker pause` (alias `stop`) interrupts an active worker while keeping the task In Progress for a later `steer kind: "resume"`. It archives the old report before delivery, supersedes only the done line it had already handled, increments redirects, and replaces the worker after two redirects. Replacements never inherit the previous worker's done line. For Grok Build CLI workers, a steer cancels an active turn and sends the new prompt on the same Grok session, preserving context; resume after stop/continue or restart uses `session/load`. Missing worker sessions (including a failed Grok `session/load`) fall back to a fresh worker on resume/answer. Failures leave state unchanged; a failed spawn rolls back requested task edits and the worker number.
- **Owner questions and stop/continue:** `stopped: owner:` results are recorded as questions and block steering until answered. `oc_lp_project` actions `stop` and `continue` pause/resume watches and subscriptions, interrupt and resume workers, and preserve owner questions. Watches cannot be added while stopped or archived; manual pauses are owner pauses and survive archive/unarchive cycles.
- **Archive and unarchive:** archive marks the store archived, pauses activity, interrupts workers except tasks waiting on an owner question, keeps those questions, removes bindings (returned in `removedBindings`), and marks archive-stopped tasks. Unarchive restores bindings and subscriptions, keeps `owner stop` when it was in effect, and resumes archive-stopped tasks. `oc_lp_task archive_done` appends eligible Done rows to `archived.md`.
- **Local timers instead of shell watchers or automations:** keep-ready PR watches, recurring/cron/one-off subscriptions, and overnight report times are stored in `state.json` and scheduled by the plugin inside the OpenCode server. Every synthetic wake text starts with `opencode-local-project wake:`. Timers run only while OpenCode runs; active timers are re-armed when the plugin loads and re-scanned periodically so watches added in another OpenCode location are picked up. Subscription expiry is its own timer. A failed delivery keeps the exact wake text and retries without losing a prompt that was due before expiry. Cron with an IANA time zone uses day/hour skipping rather than minute-by-minute scanning.
- **PR readiness and merge support:** `oc_lp_pr` checks PR state and draft status, resolves the local remote matching the GitHub repo gh resolves, fetches base/head, runs `git merge-tree`, compares failing checks with the exact base commit (all completed same-workflow Actions runs on that commit plus commit check-runs/statuses for non-Actions checks), treats cancelled checks as non-blocking, walks review threads (with pagination) and accepts a reply from the PR author or authenticated account after the last non-author comment, steers once per new failure token/head, and replaces the worker on the second PR-sync redirect across heads. Comparison failures are reported `unclassified` and never steered. `merge` runs the check again, requires For Review, pins the checked head with `--match-head-commit`, and confirms GitHub actually reports `MERGED` (a merge-queue/auto-merge exit 0 returns `queued: true`, not merged). `merge_local` merges a For Review worktree branch into the shared checkout without a PR, returning conflicts without changing state; optional `markDone: true` also moves the task to Done. Merging a parent marks child tasks for retargeting on their next steer.
- **Cleanup:** `oc_lp_cleanup` removes finished worktrees (even if a task's form was later changed), unlocks and prunes missing registrations, deletes only merged `coord/` and `hold/` branches for Done/Canceled tasks unless the owner confirms otherwise, reports/removes stale recovery directories with owner agreement, clears a finished shared task's checkout pointer, and removes dead or foreign extra workspaces while protecting active tasks.
- **Owner-approved memory and git identity:** standing rules live in the store's `preferences.md`; `create`/`attach` return the personal `_user/preferences.md` lines for the owner to review. The plugin sets a local git identity when missing (recording it in an active overnight plan), guards initial commits against committing pre-existing files or secrets without owner agreement, stores pending approvals per repository, and persists the project before running git identity checks so a git failure does not lose the store.

## Repository layout

```text
plugins/opencode-local-project/
  index.ts                 plugin entry: tool registration, idle hook, timer scheduler
  service.ts               project/task/worker/watch/PR/cleanup operations
  state.ts                 state schema, generated docs, binding files
  grok.ts                  Grok Build CLI ACP client (session/new, load, prompt, cancel, updates)
  gitops.ts                git/gh subprocess helpers, worktree and identity logic
  schedule.ts              duration, cron, and trigger scheduling
  kickoff.ts               kickoff and steer prompt builders
  legacy.ts                legacy prose store parser for import
  util.ts                  paths, slug rules, atomic writes, ownership-tokened file lock
  templates/               preferences, workers, boundaries, ship-pr templates
  tests/                   bun tests for state flows, PR logic with a fake gh, legacy import, concurrency and scheduling
skills/opencode-local-project/
  SKILL.md                 coordinator policy and tool usage
  README.md                installed-files and design notes
agents/opencode-local-project.md          coordinator agent
agents/oc-local-project*.md                hidden legacy aliases for sessions opened before the rename

The hidden gents/oc-local-project.md and gents/oc-local-project-worker.md aliases keep coordinator/worker sessions created before v0.9.0 working after reload; new sessions use the opencode-local-project* agents.
agents/opencode-local-project-worker.md   worker subagent
commands/opencode-local-project.md        /opencode-local-project command
```

## Install

Requires OpenCode V2 (tested on 2.6.7+), `git`, and `gh` (authenticated) for PR workflows. The optional `grok-build-cli` worker runtime also requires the Grok Build CLI (`grok`, tested on 2.0.25) signed in on the machine; set `OC_LP_GROK_BIN` if `grok` is not on `PATH`.

1. Copy the files into your OpenCode config directory (`~/.config/opencode` on POSIX, `C:\Users\<you>\.config\opencode` on Windows). Create the `plugins`, `skills`, `agents`, and `commands` directories if needed.

PowerShell:

```powershell
$src = (Get-Location).Path
$dst = Join-Path $HOME '.config\opencode'
New-Item -ItemType Directory -Force -Path (Join-Path $dst 'plugins'), (Join-Path $dst 'skills'), (Join-Path $dst 'agents'), (Join-Path $dst 'commands') | Out-Null
if (Test-Path (Join-Path $dst 'plugins\opencode-local-project')) { Remove-Item -Recurse -Force (Join-Path $dst 'plugins\opencode-local-project') }
if (Test-Path (Join-Path $dst 'skills\opencode-local-project')) { Remove-Item -Recurse -Force (Join-Path $dst 'skills\opencode-local-project') }
Copy-Item -Recurse -Force (Join-Path $src 'plugins\opencode-local-project') (Join-Path $dst 'plugins')
Copy-Item -Recurse -Force (Join-Path $src 'skills\opencode-local-project') (Join-Path $dst 'skills')
Copy-Item -Force (Join-Path $src 'agents\*.md') (Join-Path $dst 'agents')
Copy-Item -Force (Join-Path $src 'commands\opencode-local-project.md') (Join-Path $dst 'commands')
```

POSIX shell:

```sh
dst="${XDG_CONFIG_HOME:-$HOME/.config}/opencode"
mkdir -p "$dst/plugins" "$dst/skills" "$dst/agents" "$dst/commands"
rm -rf "$dst/plugins/opencode-local-project" "$dst/skills/opencode-local-project"
cp -R plugins/opencode-local-project "$dst/plugins/"
cp -R skills/opencode-local-project "$dst/skills/"
cp agents/*.md "$dst/agents/"
cp commands/opencode-local-project.md "$dst/commands/"
```

2. Add the binding-file instruction entry to `~/.config/opencode/opencode.jsonc` (or `opencode.json`), preserving your other settings:

```json
{
  "instructions": [".opencode/opencode-local-project.md"]
}
```

3. Restart OpenCode (or reload it) so the plugin loads. Check with `opencode plugin list` (it should list `opencode-local-project`) and `opencode debug agents` (both `opencode-local-project` and `opencode-local-project-worker` should appear). Then use `/opencode-local-project`.

### Upgrading from the earlier prose-only version

The earlier version had a `skills/opencode-local-project/references/` tree and no plugin. Replace the old skill with this one (the PowerShell and POSIX snippets above delete the old skill directory first so stale `references/` files do not remain), copy the plugin directory, and keep the newer agent files (the worker agent now also denies `oc_lp`).

Old stores have `project.json`, `notes.md`, `handoff.md`, `preferences.md`, `principles/`, and `workflows/` but no `state.json`. The plugin lists them under `legacy` instead of silently ignoring them, and refuses to overwrite one with `new`. Migrate each one with:

```text
/opencode-local-project import <slug>
```

Import backs up old `notes.md`, `handoff.md`, and `preferences.md` as `notes-legacy.md`, `handoff-legacy.md`, and `preferences-legacy.md`, writes the current plugin-aware `preferences.md` template (so the old prose rules do not conflict with the plugin workflow), replaces the old `principles/` copies with the current templates, parses tasks/workers/decisions/owner questions into `state.json`, regenerates the readable files, and rewrites the workspace binding to the plugin format. Review `preferences-legacy.md` for custom owner rules and copy any still wanted into `preferences.md`. Old shell watchers and OpenCode automations are reported but not re-armed; future worker completions are handled by the plugin's idle hook. If a legacy binding points at a removed skill path and you do not want to import the store, remove or replace that `.opencode/opencode-local-project.md` manually. After creating/restoring a binding in an already-open folder, run `/reload` or restart OpenCode.

## Usage

```text
/opencode-local-project new login add a redirect after login
/opencode-local-project new "Login Fix" update the workers page
/opencode-local-project login the button should be blue
/opencode-local-project
/opencode-local-project list
/opencode-local-project list archived
/opencode-local-project import login
/opencode-local-project archive login
/opencode-local-project unarchive login
```

Stores live in `<opencode data>/local-projects/<slug>/` (`opencode debug paths` prints the data path). The command switches the session to the `opencode-local-project` agent, which enforces no-edit coordination; a session opened later in a bound workspace loads `.opencode/opencode-local-project.md`, which tells it to load this skill and call `oc_lp_project` action `attach`. If the workspace folder was already open in the running server before the binding file existed, run `/reload` or restart OpenCode first.

### Coordinator tools

| Tool | Actions |
| --- | --- |
| `oc_lp_project` | `list`, `create`, `attach`, `status` (read-only), `import` (migrate legacy store), `archive`, `unarchive`, `stop`, `continue`, `add_workspace`, `remove_workspace`, `write_bindings`, `set_worker_model`, `set_worker_runtime`, `add_decision` (alias) |
| `oc_lp_task` | `list`, `get`, `create`, `update`, `set_status`, `answer`, `add_decision`, `add_note`, `archive_done` |
| `oc_lp_worker` | `spawn`, `steer`, `replace`, `result` |
| `oc_lp_watch` | `list`, `add_pr`, `add_subscription`, `pause`, `resume`, `remove`, `set_report`, `clear_report` |
| `oc_lp_pr` | `sync`, `merge`, `merge_local` |
| `oc_lp_cleanup` | remove finished worktrees/branches, prune registrations, handle stale dirs and extra workspaces |

All tools are registered with `options.permission = "oc_lp"`; the worker agent denies that action.

## Development and tests

The plugin source runs inside OpenCode's bundled Bun runtime with only Node built-ins and `@opencode/plugin`. To run the repository tests with a local Bun:

```sh
cd plugins/opencode-local-project
bun test --timeout 60000
```

The tests create temporary git repositories and fake OpenCode session contexts (and fake `gh`/Grok ACP runners for PR and Grok worker tests); they cover project creation, workspace relocation, legacy-store import and binding rewrite, binding ownership, spawn/finish/steer/replace cycles, model inheritance/replacement, failed steer/replacement/spawn rollback, owner questions and answers, stop/continue, archive/unarchive (including stop-then-archive), checkout blocker and hold-branch recovery, local merge, joining tasks, stacked-task retargeting, timer retry/expiry and worker-notification outbox, initial-commit approval, cleanup, archive_done, schedule parsing (including star-prefixed day fields, IANA zones and leap-day cron), and the Grok Build CLI runtime (ACP spawn, one-wake completion, active-turn steer, owner answers, session/load resume and fallback replace, replace, stop/cancel/archive, lost-worker reconciliation, model/runtime validation and prompt errors). PR tests with the fake `gh` cover draft/no-checks, base comparison for Actions and external checks, multi-run base commits, cancelled checks, PR-only steer/redirect/replacement, unclassified base failures, conflict redirects across heads, thread viewer replies and reviewer follow-ups, merge-queue confirmation, and merge authority.

## Notes and limits

- This is a local-only adaptation. Cloud VMs, cloud store sync, multiplayer/team projects, and hosted notification connectors are intentionally out of scope.
- Timers live inside the OpenCode server process. Nothing runs while OpenCode is closed; when the plugin loads again, armed timers are re-armed and a recurring slot that fell due during downtime fires once late before returning to its schedule. Failed synthetic delivery for timers and worker completions is retried about once a minute without losing a one-off, report, or completion wake. Each plugin instance keeps its own timer map, but every fire is guarded by the project lock and a due-time check, so duplicate timers do not duplicate wakes; a periodic re-scan (about every 20 seconds) picks up watches added by another location.
- PR checks and merges require an authenticated `gh` CLI and a GitHub remote. `gh pr checks` needs a `gh` version that supports `--json`. CI comparison uses all completed same-workflow Actions runs on the exact fetched base commit plus commit check-runs/statuses for non-Actions checks; checks whose base comparison errors are reported `unclassified` and never steered. Cancelled checks are reported separately and are non-blocking. Draft PRs, pending checks, and `no checks reported` do not count as ready unless `allowNoChecks: true` is passed deliberately for a repository with no CI. Merge re-reads the PR state/head, requires For Review, uses `--match-head-commit`, and confirms `MERGED` (merge-queue/auto-merge exit 0 returns `queued: true` and keeps the task unmerged).
- Worker isolation relies on the plugin-created worktree, the `opencode-local-project-worker` agent permissions, and the worker kickoff rules. The worker agent denies `question`, `subagent`, `execute`, `codemode`, and `oc_lp`. An OpenCode worker spawned without an explicit `model` uses its agent's configured model or inherits the coordinator session's model; the effective model is stored for replacements. A `grok-build-cli` worker runs `grok agent --always-approve --no-leader [--model <id>] stdio` in the task checkout with `session/new` (or `session/load` when resuming) and auto-approves tool permissions. Grok worker models auto-route to `grok-build-cli` (use it instead of OpenCode xAI or opencode-go Grok routes unless an explicit runtime override requires otherwise). Its model may be written as `grok/grok-4.7#high` or `xai/grok-4.7#high`; the id is passed as `--model` and the variant as `models.default_reasoning_effort` through `GROK_CONFIG` (Grok's ACP background service ignores `--reasoning-effort`). Include Grok model settings in the id when needed, for example `grok/grok-4.7[fast=false]#high`. With no model, Grok's configured default applies. Grok Build CLI processes are owned by the plugin: active turns are cancelled on steer/stop/archive/cancel/replace, and processes close on stop/archive/cancel/replace or plugin shutdown. If the plugin restarts while a Grok worker was running, reconciliation marks it stopped with one wake, and a later resume uses `session/load`. Live Grok clients and active turns are registered process-wide by data directory and session id, so multiple plugin instances for different workspace locations in one OpenCode server process share them and do not treat each other's running workers as lost; disposing an instance closes only the clients it owns.
- Subscription intervals have a one-minute minimum; PR keep-ready intervals default to 15 minutes. Cron schedules support five fields (minute, hour, day-of-month, month, day-of-week) with optional IANA time zone; an `expires` deadline is itself a timer, and a leap-day cron is found up to eight years ahead.
- The plugin stores state in `state.json` with ownership-tokened file locking (serialized gate around stale-lock reclaim, heartbeat for long operations, 10-minute default wait) and atomic writes that never truncate the live file; do not edit `state.json`, `notes.md`, or `handoff.md` by hand.
- `oc_lp_project import` backs up old `notes.md`, `handoff.md`, and `preferences.md` as `*-legacy.md`, writes the current plugin-aware preferences template, and does not re-arm old shell watchers/automations. Review `preferences-legacy.md` for custom owner rules.

## Credits

Port of [TestaAnon/local-project](https://github.com/TestaAnon/local-project), reworked for OpenCode as a local, non-cloud take on Grok Build Projects.
