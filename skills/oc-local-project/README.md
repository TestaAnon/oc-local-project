# oc-local-project

An OpenCode port of [TestaAnon/local-project](https://github.com/TestaAnon/local-project) and a local, non-cloud version of Grok Build Projects tailored for OpenCode. The session that starts it becomes the coordinator of a local project: it keeps a store on disk, binds the workspace so later sessions pick the project up, and delegates all product work to background worker subagents.

## Installed files

- `~/.config/opencode/skills/oc-local-project/SKILL.md` and `references/` — the skill and its store templates.
- `~/.config/opencode/commands/oc-local-project.md` — the `/oc-local-project` command.
- `~/.config/opencode/agents/oc-local-project.md` — the coordinator agent. Edits are denied by default, with allow rules for the store under `.local/share/opencode/local-projects/` and `~/.local/share/opencode/local-projects/`, the `.opencode/oc-local-project.md` binding file, `.opencode/local-project-done/` files, `.gitignore`, and `.git/info/exclude` (with absolute-path forms for workspaces outside the session directory). Shell stays available for git, `gh`, and background watchers. The agent's prompt loads the skill for natural-language requests.
- `~/.config/opencode/agents/oc-local-project-worker.md` — the worker subagent (`mode: subagent`). It allows edits and shell but denies `subagent`, `question`, and Code Mode (`execute`), so a worker cannot fan out, use cross-session tools, or stop on a user question.
- `~/.config/opencode/opencode.jsonc` — the global `instructions` array gained `.opencode/oc-local-project.md`, so a bound workspace's binding file loads automatically in later sessions and is skipped everywhere else.

## Use

```text
/oc-local-project new login add a redirect after login
/oc-local-project new "Login Fix" update the workers page
/oc-local-project login the button should be blue
/oc-local-project
/oc-local-project list
/oc-local-project archive login
```

The command switches the session to the `oc-local-project` agent. Stores live in `<opencode data>/local-projects/<slug>/` (`opencode debug paths` prints the data path). A session started later in a bound workspace loads `.opencode/oc-local-project.md` and follows the store; the binding file also refreshes the store's workflow and principle copies from the installed skill on each turn. If the workspace folder was already open in the running OpenCode server before the binding file was created or recreated, run `/reload` (or restart OpenCode) first; only a folder opened afterward picks the file up automatically. For enforced no-edit coordination there, start it with the `oc-local-project` agent or run `/oc-local-project <slug>`.

## How it differs from the Grok original

- Workers are OpenCode child sessions started with `subagent({agent: "oc-local-project-worker", description, prompt})`; a steer passes the recorded `sessionID` back to `subagent`. Only the coordinator session that spawned a worker can steer or wake it; a later session loading the binding file interrupts the old worker, moves the old report aside, and starts a fresh worker using the task's recorded form (`worktree` reuses the `coord/<TASK-ID>` branch, `shared` edits the shared checkout directly). Only after the spawn succeeds does it stop the old watcher, supersede the done line, and arm a new watcher; on spawn failure it restores the report and leaves recorded state unchanged. It skips tasks waiting on an unanswered owner question; a dirty shared-checkout conflict keeps its done file and handled line, records the new coordinator, and arms a checkout watcher until the checkout is clean. The worker agent denies `subagent`, `question`, and Code Mode (`execute`), so the one-level rule is enforced and a worker cannot stall on a user question.
- There is no per-spawn worktree or working-directory flag, so isolation is the manual `git worktree add` procedure in `workflows/worktree.md` under `<workspace>/.opencode/worktrees/<TASK-ID>`.
- Done-file watchers and watch sleepers are ordinary `shell({background: true})` calls that exit when their condition is met, and OpenCode's completion notice starts the coordinator turn. v2.6.7 exposes `cancel` only with experimental `full_codemode`, so the workflows stop watcher and sleeper shells by their recorded PIDs (`Stop-Process` or `kill`) and ignore late notices, and stop a replaced worker session with Code Mode `tools.opencode.session.interrupt`. Watchers are best effort: a planned server restart may keep and reattach them, while a crash or shutdown ends them.
- Recurring subscriptions follow `workflows/subscriptions.md`: the coordinator creates local OpenCode prompt automations with `tools.automation.create` targeting its own session and records them as Watching rows. Automations persist in OpenCode's local database, wake the coordinator when due, and use no cloud scheduler.
- `workflows/cleanup.md` removes finished worktrees and merged `coord/` or `hold/` branches on request and prunes dead or foreign `extraWorkspaces` entries.
- The binding file is `.opencode/oc-local-project.md`, loaded through the global `instructions` entry rather than `.grok/rules/`.
- The self-patching migrations for older Grok store copies were dropped; a store is created from the current templates and the templates are copied over the store's workflow and principle files each turn.
