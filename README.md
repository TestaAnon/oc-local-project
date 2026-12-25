# oc-local-project

A local, non-cloud version of the Grok Build Projects workflow tailored for OpenCode V2. The session that starts it becomes the coordinator of a local project: it keeps a persistent store on disk, binds the workspace so later sessions pick the project up, and delegates product work to background worker subagents.

This is a port of [TestaAnon/local-project](https://github.com/TestaAnon/local-project) with OpenCode-native capabilities and safety rules developed through repeated audits.

## What it provides

- **Coordinator and workers:** the coordinator plans, steers, verifies, and decides merges. Parallel background worker subagents do the edits, run checks, and write done files. Workers are restricted from creating more subagents, asking the owner questions, or using Code Mode.
- **Persistent shared store:** `preferences.md`, `notes.md` (task board), `workflows/`, `principles/`, `docs/`, `internal/`, and `media/`, kept in the OpenCode data directory under `local-projects/<slug>/`.
- **Workspace binding:** writes `.opencode/oc-local-project.md` into the project workspace (and into extra workspaces) so later sessions load the store automatically through the global `instructions` entry.
- **Worktree isolation:** each worktree task gets `coord/<TASK-ID>` under `<workspace>/.opencode/worktrees/<TASK-ID>`, with recovery for prunable, locked, or invalid worktree entries.
- **Attempt tokens and redirect tracking:** every worker attempt gets a token, reports start with `done: <token> <line>`, stale results are filed separately, corrective steers are send-first and accepted-only, and workers are replaced after two redirects.
- **Owner-blocked work and takeover:** workers escalate decisions with `stopped: owner: <question>`. A different coordinator session can take over foreign In Progress tasks safely, skipping unanswered owner questions and preserving checkout-blocked state.
- **Archive, unarchive, stop, and continue:** archive pauses and cleans up activity, preserves owner questions, and marks only tasks it stopped. Unarchive and continue re-home and resume subscriptions with returned-status checks, re-arm shell sleepers and the overnight report sleeper, and resume stopped tasks.
- **Local subscriptions and watches:** recurring or scheduled project work uses OpenCode prompt automations stored locally (project-scoped), with prompt labels, pause-cause markers, delete-failure retention, and missed-timer handling. Shell sleepers cover keep-ready PR watches and one-off reports.
- **PR and CI follow-up:** `ready.md`, `keep-ready.md`, and `ship-pr.md` cover PR state checks, conflict redirect tracking, failing checks versus base, unresolved review threads with PR-author replies and pagination, and merge authority.
- **Cleanup:** removes finished worktrees, merged `coord/` and `hold/` branches, task Watching rows, and dead or foreign extra workspaces with active-task protection.
- **Owner-approved memory and git identity:** standing rules are recorded with the owner's words; repositories get a local git identity and a careful initial-commit flow that filters secrets.

## Repository layout

```text
skills/oc-local-project/      skill, README, and reference templates
  SKILL.md
  references/
    seed-preferences.md
    session-rule.md
    handoff.md
    notes.md
    principles/
    workflows/
agents/oc-local-project.md          coordinator agent
agents/oc-local-project-worker.md   worker subagent
commands/oc-local-project.md        /oc-local-project command
```

## Install

Requires OpenCode V2 (tested on 2.6.7), git, and `gh` for PR workflows.

1. Copy the files into your OpenCode config directory (`~/.config/opencode` on POSIX, `C:\Users\<you>\.config\opencode` on Windows):

PowerShell:

```powershell
$dst = Join-Path $HOME '.config\opencode'
New-Item -ItemType Directory -Force -Path (Join-Path $dst 'skills'), (Join-Path $dst 'agents'), (Join-Path $dst 'commands') | Out-Null
Copy-Item -Recurse -Force '.\skills\oc-local-project' (Join-Path $dst 'skills')
Copy-Item -Force '.\agents\*.md' (Join-Path $dst 'agents')
Copy-Item -Force '.\commands\oc-local-project.md' (Join-Path $dst 'commands')
```

POSIX shell:

```sh
dst="${XDG_CONFIG_HOME:-$HOME/.config}/opencode"
mkdir -p "$dst/skills" "$dst/agents" "$dst/commands"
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

3. Reload OpenCode (`/reload` or restart). Then use `/oc-local-project`.

## Usage

```text
/oc-local-project new login add a redirect after login
/oc-local-project new "Login Fix" update the workers page
/oc-local-project login the button should be blue
/oc-local-project
/oc-local-project list
/oc-local-project list archived
/oc-local-project archive login
/oc-local-project unarchive login
```

Stores live in `<opencode data>/local-projects/<slug>/` (`opencode debug paths` prints the data path). The command switches the session to the `oc-local-project` agent, which enforces no-edit coordination; a session opened later in a bound workspace loads `.opencode/oc-local-project.md` and follows the store. If the workspace folder was already open in the running server before the binding file existed, run `/reload` or restart OpenCode first.

## Notes and limits

- This is a local-only adaptation. Cloud VMs, cloud store sync, multiplayer/team projects, and hosted notification connectors are intentionally out of scope.
- Watch sleepers and watcher shells are best effort and last while the OpenCode server runs; they are stopped by recorded PID and late notices are ignored by shell id. `cancel` requires experimental `full_codemode` in OpenCode 2.6.7, so the workflows use PIDs and `tools.opencode.session.interrupt` instead.
- Automations are owned by the OpenCode project of the session that creates them. Create and manage subscriptions from a session in the workspace; relocating or changing projects requires deleting and recreating them from the owning session.
- Subagent steering is restricted by OpenCode to the coordinator session that spawned the worker. Later sessions take over tasks by interrupting the old worker and spawning a fresh worker with the recorded form and repository.
- Worker shell and edit confinement relies on the worker agent prompt and KICKOFF instructions; worktree isolation is enforced by the worker following `workflows/worktree.md`, not by a per-subagent working-directory parameter (OpenCode 2.6.7 has none).
- PR, CI, and merge steps require an authenticated `gh` CLI.

## Credits

Port of [TestaAnon/local-project](https://github.com/TestaAnon/local-project), reworked for OpenCode as a local, non-cloud take on Grok Build Projects.
