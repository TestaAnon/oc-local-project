# oc-local-project

A local, non-cloud version of the Grok Build Projects workflow for OpenCode V2 (tested on 2.6.7+). The session that starts it becomes the coordinator of a local project: it keeps a persistent store on disk, binds the workspace so later sessions pick the project up, and delegates product work to background worker subagents.

This release is **plugin-first**. The deterministic parts — task state, attempt tokens, redirects, worker sessions, timers, subscriptions, PR checks, archive/stop, cleanup, worktree setup, and rollback — live in a native OpenCode plugin (`plugins/oc-local-project`). The skill, agent, command, and templates hold policy and judgment.

## What it provides

- **Coordinator and workers:** the coordinator plans, steers, verifies, and decides merges. Workers are child sessions created by the plugin with the `oc-local-project-worker` agent, which denies `question`, `subagent`, Code Mode, and the coordinator-only `oc_lp` tools.
- **Persistent shared store:** `state.json` is the source of truth under `<opencode data>/local-projects/<slug>/`; `project.json`, `notes.md`, and `handoff.md` are generated readable views. `preferences.md` holds owner rules; `docs/`, `internal/`, and `media/` hold owner docs, evidence, and clips.
- **Workspace binding:** `.opencode/oc-local-project.md` in the workspace and each extra workspace, plus exclude lines in each repository's `info/exclude`. A later session in a bound workspace loads the skill and attaches to the store.
- **Automatic worker lifecycle:** `oc_lp_worker spawn` checks the repository's git identity and initial commit, creates or reuses the `coord/<TASK-ID>` worktree, allocates the attempt token and worker name, builds the kickoff, creates the child session, and starts it. The plugin's `experimental.idle` hook reads the worker's done file and final report, files the report under `internal/`, and wakes the coordinator with a structured `oc-local-project wake:` message.
- **Safe steering:** `oc_lp_worker steer` handles corrective steers, owner answers, and resumptions. It moves the old report aside, supersedes only the done line it had already handled (a newer unhandled line stays), increments redirects, and replaces the worker after two redirects. Missing worker sessions fall back to a fresh worker on resume/answer. Failures leave state unchanged.
- **Owner questions and stop/continue:** `stopped: owner:` results are recorded as questions and block steering until answered. `oc_lp_project` actions `stop` and `continue` pause/resume watches and subscriptions, interrupt and resume workers, and preserve owner questions.
- **Archive and unarchive:** archive marks the store archived, pauses activity, interrupts workers except tasks waiting on an owner question, keeps those questions, removes bindings, and marks archive-stopped tasks. Unarchive restores bindings and subscriptions, keeps `owner stop` when it was in effect, and resumes archive-stopped tasks.
- **Local timers instead of shell watchers or automations:** keep-ready PR watches, recurring/cron/one-off subscriptions, and overnight report times are stored in `state.json` and scheduled by the plugin inside the OpenCode server. The plugin wakes the coordinator with `ctx.session.synthetic`. Timers run only while OpenCode runs; active timers are re-armed when the plugin loads, and a recurring slot missed during downtime fires once late and then continues at its next slot.
- **PR readiness and merge support:** `oc_lp_pr` checks PR state, fetches base/head, runs `git merge-tree`, compares failing jobs with the base branch, walks unresolved review threads (with comment pagination) for a PR-author reply, steers once per new failure token/head, replaces after two redirects, and reports merge and CI status separately. `merge` runs the check again and merges only when ready. The coordinator still decides whether to merge.
- **Cleanup:** `oc_lp_cleanup` removes finished worktrees, unlocks and prunes missing registrations, deletes only merged `coord/` and `hold/` branches for Done/Canceled tasks unless the owner confirms otherwise, reports/removes stale recovery directories with owner agreement, and removes dead or foreign extra workspaces while protecting active tasks.
- **Owner-approved memory and git identity:** standing rules live in the store's `preferences.md`; the plugin sets a local git identity when missing and guards initial commits against committing pre-existing files or secrets without owner agreement.

## Repository layout

```text
plugins/oc-local-project/
  index.ts                 plugin entry: tool registration, idle hook, timer scheduler
  service.ts               project/task/worker/watch/PR/cleanup operations
  state.ts                 state schema, generated docs, binding files
  gitops.ts                git/gh subprocess helpers, worktree and identity logic
  schedule.ts              duration, cron, and trigger scheduling
  kickoff.ts               kickoff and steer prompt builders
  util.ts                  paths, slug rules, atomic writes, file lock
  templates/               preferences, workers, boundaries, ship-pr templates
  tests/                   bun tests for core state flows and scheduling
skills/oc-local-project/
  SKILL.md                 coordinator policy and tool usage
  README.md                installed-files and design notes
agents/oc-local-project.md          coordinator agent
agents/oc-local-project-worker.md   worker subagent
commands/oc-local-project.md        /oc-local-project command
```

## Install

Requires OpenCode V2 (tested on 2.6.7+), `git`, and `gh` (authenticated) for PR workflows.

1. Copy the files into your OpenCode config directory (`~/.config/opencode` on POSIX, `C:\Users\<you>\.config\opencode` on Windows). Create the `plugins`, `skills`, `agents`, and `commands` directories if needed.

PowerShell:

```powershell
$src = (Get-Location).Path
$dst = Join-Path $HOME '.config\opencode'
New-Item -ItemType Directory -Force -Path (Join-Path $dst 'plugins'), (Join-Path $dst 'skills'), (Join-Path $dst 'agents'), (Join-Path $dst 'commands') | Out-Null
if (Test-Path (Join-Path $dst 'plugins\oc-local-project')) { Remove-Item -Recurse -Force (Join-Path $dst 'plugins\oc-local-project') }
if (Test-Path (Join-Path $dst 'skills\oc-local-project')) { Remove-Item -Recurse -Force (Join-Path $dst 'skills\oc-local-project') }
Copy-Item -Recurse -Force (Join-Path $src 'plugins\oc-local-project') (Join-Path $dst 'plugins')
Copy-Item -Recurse -Force (Join-Path $src 'skills\oc-local-project') (Join-Path $dst 'skills')
Copy-Item -Force (Join-Path $src 'agents\*.md') (Join-Path $dst 'agents')
Copy-Item -Force (Join-Path $src 'commands\oc-local-project.md') (Join-Path $dst 'commands')
```

POSIX shell:

```sh
dst="${XDG_CONFIG_HOME:-$HOME/.config}/opencode"
mkdir -p "$dst/plugins" "$dst/skills" "$dst/agents" "$dst/commands"
rm -rf "$dst/plugins/oc-local-project" "$dst/skills/oc-local-project"
cp -R plugins/oc-local-project "$dst/plugins/"
cp -R skills/oc-local-project "$dst/skills/"
cp agents/*.md "$dst/agents/"
cp commands/oc-local-project.md "$dst/commands/"
```

2. Add the binding-file instruction entry to `~/.config/opencode/opencode.jsonc` (or `opencode.json`), preserving your other settings:

```json
{
  "instructions": [".opencode/oc-local-project.md"]
}
```

3. Restart OpenCode (or reload it) so the plugin loads. Check with `opencode plugin list` (it should list `oc-local-project`) and `opencode debug agents` (both `oc-local-project` and `oc-local-project-worker` should appear). Then use `/oc-local-project`.

### Upgrading from the earlier prose-only version

The earlier version had a `skills/oc-local-project/references/` tree and no plugin. Replace the old skill with this one (the PowerShell and POSIX snippets above delete the old skill directory first so stale `references/` files do not remain), copy the plugin directory, and keep the newer agent files (the worker agent now also denies `oc_lp`).

Old stores have `project.json`, `notes.md`, `handoff.md`, `preferences.md`, `principles/`, and `workflows/` but no `state.json`. The plugin lists them under `legacy` instead of silently ignoring them, and refuses to overwrite one with `new`. Migrate each one with:

```text
/oc-local-project import <slug>
```

Import backs up old `notes.md`, `handoff.md`, and `preferences.md` as `notes-legacy.md`, `handoff-legacy.md`, and `preferences-legacy.md`, writes the current plugin-aware `preferences.md` template (so the old prose rules do not conflict with the plugin workflow), replaces the old `principles/` copies with the current templates, parses tasks/workers/decisions/owner questions into `state.json`, regenerates the readable files, and rewrites the workspace binding to the plugin format. Review `preferences-legacy.md` for custom owner rules and copy any still wanted into `preferences.md`. Old shell watchers and OpenCode automations are reported but not re-armed; future worker completions are handled by the plugin's idle hook. If a legacy binding points at a removed skill path and you do not want to import the store, remove or replace that `.opencode/oc-local-project.md` manually. After creating/restoring a binding in an already-open folder, run `/reload` or restart OpenCode.

## Usage

```text
/oc-local-project new login add a redirect after login
/oc-local-project new "Login Fix" update the workers page
/oc-local-project login the button should be blue
/oc-local-project
/oc-local-project list
/oc-local-project list archived
/oc-local-project import login
/oc-local-project archive login
/oc-local-project unarchive login
```

Stores live in `<opencode data>/local-projects/<slug>/` (`opencode debug paths` prints the data path). The command switches the session to the `oc-local-project` agent, which enforces no-edit coordination; a session opened later in a bound workspace loads `.opencode/oc-local-project.md`, which tells it to load this skill and call `oc_lp_project` action `attach`. If the workspace folder was already open in the running server before the binding file existed, run `/reload` or restart OpenCode first.

### Coordinator tools

| Tool | Actions |
| --- | --- |
| `oc_lp_project` | `list`, `create`, `attach`, `status` (read-only), `import` (migrate legacy store), `archive`, `unarchive`, `stop`, `continue`, `add_workspace`, `remove_workspace`, `write_bindings` |
| `oc_lp_task` | `list`, `get`, `create`, `update`, `set_status`, `answer`, `add_decision` |
| `oc_lp_worker` | `spawn`, `steer`, `replace`, `result` |
| `oc_lp_watch` | `list`, `add_pr`, `add_subscription`, `pause`, `resume`, `remove`, `set_report`, `clear_report` |
| `oc_lp_pr` | `sync`, `merge` |
| `oc_lp_cleanup` | remove finished worktrees/branches, prune registrations, handle stale dirs and extra workspaces |

All tools are registered with `options.permission = "oc_lp"`; the worker agent denies that action.

## Development and tests

The plugin source runs inside OpenCode's bundled Bun runtime with only Node built-ins and `@opencode/plugin`. To run the repository tests with a local Bun:

```sh
cd plugins/oc-local-project
bun test --timeout 30000
```

The tests create temporary git repositories and fake OpenCode session contexts; they cover project creation, legacy-store import, binding ownership, spawn/finish/steer/replace cycles, model inheritance/replacement, failed steer/replacement rollback, owner questions and answers, stop/continue, archive/unarchive (including stop-then-archive), timer retry/expiry, initial-commit approval, cleanup, and schedule parsing (including star-prefixed day fields and leap-day cron).

## Notes and limits

- This is a local-only adaptation. Cloud VMs, cloud store sync, multiplayer/team projects, and hosted notification connectors are intentionally out of scope.
- Timers live inside the OpenCode server process. Nothing runs while OpenCode is closed; when the plugin loads again, armed timers are re-armed and a recurring slot that fell due during downtime fires once late before returning to its schedule. A failed synthetic delivery is retried about once a minute without losing a one-off or report wake.
- PR checks and merges require an authenticated `gh` CLI and a GitHub remote. `gh pr checks` needs a `gh` version that supports `--json`. CI comparison uses same-workflow job results from the base branch's run on the exact fetched base commit; draft PRs, pending checks, and `no checks reported` do not count as ready unless `allowNoChecks: true` is passed deliberately for a repository with no CI. Merge re-reads the PR state/head and uses `--match-head-commit` pinned to the checked head, and requires the task to be in For Review.
- Worker isolation relies on the plugin-created worktree, the `oc-local-project-worker` agent permissions, and the worker kickoff rules. The worker agent denies `question`, `subagent`, `execute`, `codemode`, and `oc_lp`. A worker spawned without an explicit `model` uses its agent's configured model or inherits the coordinator session's model; the effective model is stored for replacements.
- Subscription intervals have a one-minute minimum; PR keep-ready intervals default to 15 minutes. Cron schedules support five fields (minute, hour, day-of-month, month, day-of-week) with optional IANA time zone; an `expires` deadline is itself a timer, and a leap-day cron is found up to eight years ahead.
- The plugin stores state in `state.json` with ownership-tokened file locking, a heartbeat for long operations, and atomic writes; do not edit `state.json`, `notes.md`, or `handoff.md` by hand.

## Credits

Port of [TestaAnon/local-project](https://github.com/TestaAnon/local-project), reworked for OpenCode as a local, non-cloud take on Grok Build Projects.
