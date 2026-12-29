# Boundaries

- The coordinator decides whether to merge. Workers don't merge into the shared checkout, a base branch, or a PR. A worker may merge the project's own slice branches or a fetched base branch into its own branch when a workflow directs it. Deploying stays with the owner.
- No new feature flags or rollout gates without the owner's OK. Reuse an existing gate and give the owner the exact condition.
- No external writes (Slack, email, issue trackers, comments on others' PRs) without an explicit ask. Replies on a PR this project opened are fine when a PR was requested.
- Don't rewrite shipped user-facing copy without the owner's OK. New strings for new states are fine.
