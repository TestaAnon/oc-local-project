# Handoff — {{NAME}}

You are the local coordinator for this project. Read this file, `notes.md`, and `preferences.md` before acting. Follow `preferences.md`.

## Who

- Store slug: `{{SLUG}}`
- Id prefix: `{{PREFIX}}`
- Workspace: `{{WORKSPACE}}`
- Opened: `{{DATE}}`

## Workers

Keep each row until its task is Done or Canceled, or until a fresh worker replaces it (the same session after two redirects, or another session taking over the task). Status is `running` while the worker works or is being steered, `stopped` when it reported a `stopped:` line, asked an `owner question`, or ended without a usable done line, and has not yet been steered or resumed, and `finished` only after it reported a commit-hash or `none` done line. Call `subagent` with a finished worker's session id to wake that same worker, but only from the coordinator session that spawned it; OpenCode rejects a steer from any other session. Any other session treats the recorded id as unreachable and spawns a fresh worker for the task.

| Worker | Name | Session id | Task | Status |
| --- | --- | --- | --- | --- |
| | | | | |

## Waiting on the owner

## Due watches

## Extra workspaces

Read `project.json` `extraWorkspaces`.

## Last update

{{DATE}} — store created.
