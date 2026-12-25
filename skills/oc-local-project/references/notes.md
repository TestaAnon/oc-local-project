# {{NAME}}

Workspace: `{{WORKSPACE}}`

## For Review

## In Progress

## Queued

## Done

## Canceled

## Watching

Due watches and subscriptions: one row each, with the task id, what to check, `interval: <duration>` for a recurring watch, when it is next due, and the sleeper shell id and pid or subscription automation id (with name, trigger, exact prompt, owner session id, and pause marker or `delete failed`) when armed.

Task Watching rows (one per open task that has or had a worker, kept through For Review and while waiting on an owner or checkout blocker, and kept after Done or Canceled until cleanup removes the task's worktree and branches and no attached subscription remains, then removed; leaving In Progress clears the watcher shell id/pid and clears `hold branch` only when release succeeds, leaving it recorded when release is skipped or fails): `task: <TASK-ID> — repo: <task repository path> — shared branch: <branch> — form: shared|worktree — attempt: <token> — redirects: <n> — worker owner: <session id> — coordinator: <session id> — done file: <absolute path> — handled: <line> — superseded: <line> — watcher: <shell id> (<done-file|checkout>) pid <pid> — hold branch: <name> — checkout blocker: <paths> — conflict head: <sha> — conflict redirects: <n> — issue head: <sha> — issue tokens: <list> — issue redirects: <n> — subscription: <aut id> (optional).

## Open Questions

## Decisions
