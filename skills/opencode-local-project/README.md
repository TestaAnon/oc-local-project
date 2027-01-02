# opencode-local-project

An OpenCode V2 port of [TestaAnon/local-project](https://github.com/TestaAnon/local-project) and a local, non-cloud version of Grok Build Projects tailored for OpenCode. The session that starts it becomes the coordinator of a local project: a companion OpenCode plugin keeps the store on disk, binds workspaces so later sessions pick the project up, and manages worker sessions, timers, and cleanup. All product work is delegated to plugin-managed worker sessions (OpenCode by default, or Grok Build CLI via ACP when configured).

## Installed files

- `~/.config/opencode/plugins/opencode-local-project/` — the native OpenCode plugin. It owns `state.json`, generated `notes.md` and `handoff.md`, task and worker records, attempt tokens, redirect counts, worker sessions (OpenCode parent sessions—technically top-level sessions with no `parentID`—or Grok Build CLI ACP sessions), timers/subscriptions, PR checks, cleanup, and the kickoff templates under `templates/`.
- `~/.config/opencode/skills/opencode-local-project/SKILL.md` and `README.md` — the coordinator skill (policy, judgment, and how to use the plugin tools).
- `~/.config/opencode/commands/opencode-local-project.md` — the `/opencode-local-project` command.
- `~/.config/opencode/agents/opencode-local-project.md` — the coordinator agent. Edits are denied by default, with allow rules for the store under `.local/share/opencode/local-projects/` and `~/.local/share/opencode/local-projects/`, the binding file, done files, `.gitignore`, and `.git/info/exclude`. Its prompt loads the skill for natural-language requests and when a binding file applies.
- `~/.config/opencode/agents/opencode-local-project-worker.md` — the worker subagent (`mode: subagent`). It allows edits and shell but denies `question`, `subagent`, Code Mode (`execute`/`codemode`), and the plugin's `oc_lp` tools, so a worker cannot fan out, use the coordinator tools, or stop on a user question.
- `~/.config/opencode/opencode.jsonc` — the global `instructions` array gains `.opencode/opencode-local-project.md`, so a bound workspace's binding file loads automatically in later sessions and is skipped everywhere else.

## Use

```text
/opencode-local-project new login add a redirect after login
/opencode-local-project new "Login Fix" update the workers page
/opencode-local-project login the button should be blue
/opencode-local-project
/opencode-local-project list
/opencode-local-project list archived
/opencode-local-project archive login
/opencode-local-project unarchive login
```

The command switches the session to the `opencode-local-project` agent. Stores live in `<opencode data>/local-projects/<slug>/` (`opencode debug paths` prints the data path). A session started later in a bound workspace loads `.opencode/opencode-local-project.md`, which tells it to load this skill and call `oc_lp_project` action `attach`. If the workspace folder was already open in the running OpenCode server before the binding file was created or recreated, run `/reload` (or restart OpenCode) first; only a folder opened afterward picks the file up automatically.

A store from the earlier prose-only version (no `state.json`) is listed under `legacy`; `/opencode-local-project import <slug>` migrates it, backs up old notes/handoff/preferences (`*-legacy.md`), writes the current plugin-aware `preferences.md` template, and rewrites the binding. Old shell watchers/automations are reported but not re-armed.

## How it works

The plugin's tools are gated by the `oc_lp` permission and are intended for the coordinator only:

| Tool | Purpose |
| --- | --- |
| `oc_lp_project` | Create/list/attach projects, read-only `status`, `import` a legacy prose store, archive/unarchive, owner stop/continue, add/remove extra workspaces, write bindings, set worker model/runtime. |
| `oc_lp_task` | Queue, inspect, and update tasks; accept, cancel, answer owner questions, record decisions, archive eligible Done rows to `archived.md`. |
| `oc_lp_worker` | Spawn a worker into a worktree on the OpenCode or Grok Build CLI runtime, steer/resume/answer it, or replace it after two redirects; handles attempt tokens, reports, and rollback. |
| `oc_lp_watch` | Local timers for keep-ready PR watches, subscriptions, and overnight report time. |
| `oc_lp_pr` | PR readiness check (merge tree, CI vs base including external checks, review-thread replies, conflict/issue redirects), guarded PR merge with merge-queue confirmation, and local branch merge without a PR. |
| `oc_lp_cleanup` | Remove finished worktrees/branches, prune missing registrations, report/remove stale directories, and remove dead extra workspaces. |

Key differences from a prose-only port:

- **Native sessions instead of `subagent` calls.** For the default `opencode` runtime, the plugin creates parent sessions with `ctx.session.create` (technically top-level sessions with no `parentID`, at the task repository), starts them with `ctx.session.prompt`, steers them through the same API, and interrupts them with `ctx.session.interrupt`. For the opt-in `grok-build-cli` runtime, it runs `grok agent --always-approve --no-leader stdio` in the task checkout over ACP JSON-RPC, sends prompts/steers on the same session (cancelling an active turn first), resumes via `session/load`, and closes the process on stop/archive/cancel/replace. Both runtimes share the done-file/report/wake contract. Another coordinator session can continue the same worker.
- **Plugin-owned timers instead of shell sleepers or automations.** Timers live in the OpenCode server process and wake the coordinator with `ctx.session.synthetic`. Active timers are re-armed from `state.json` when the plugin loads; a recurring slot missed while OpenCode was closed fires once late, then follows its next slot. Nothing runs while OpenCode is closed.
- **Structured state instead of hand-edited Watching rows.** `state.json` is the single source of truth; `notes.md` and `handoff.md` are generated views.
- **Stateful worker completion.** The plugin's `experimental.idle` hook (OpenCode workers) or ACP turn completion (Grok Build CLI workers) reads the worker's done file and final report, files the report under `internal/`, and wakes the coordinator with a structured `opencode-local-project wake:` message. Cancelled or replaced workers do not wake it.
- **Worktree setup is automatic.** The coordinator passes the task and repository; the plugin handles git identity, the initial commit/secret guard, worktree creation/recovery, the `coord/<TASK-ID>` branch, and the kickoff text.
- **Best-effort limits remain.** Plugin timers run while the OpenCode server runs. Worktree removal and branch deletion still follow safe git rules and ask for owner confirmation when a branch is unmerged or a worktree has uncommitted work.

## Store contents

- `state.json` — structured project, task, worker, watch, and decision state (plugin-owned).
- `project.json`, `notes.md`, `handoff.md` — generated readable summaries (do not edit by hand).
- `preferences.md` — project standing rules copied from the plugin template; edit only to add owner rules.
- `principles/workers.md`, `principles/boundaries.md` — worker rule copies that the plugin pastes into each new kickoff; edit them to customize future spawns in this project.
- `docs/`, `internal/`, `media/`, `archived.md` — owner docs, evidence, clips, old notes.

## Credits

Port of [TestaAnon/local-project](https://github.com/TestaAnon/local-project), reworked for OpenCode as a local, non-cloud take on Grok Build Projects.
