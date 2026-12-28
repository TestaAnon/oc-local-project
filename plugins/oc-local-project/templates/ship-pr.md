# Ship a PR

Use when the owner wants the change on a pull request.

**Result.** A non-draft PR whose body matches the project's PR format, with the repo's targeted checks.

1. Work in the checkout the kickoff named (worktree or shared checkout).
2. Make the change and commit with the workspace's git identity.
3. Run targeted lint, typecheck, and tests for the touched area.
4. Push the branch and open a non-draft PR with `gh`. Body sections: `What changed`, `Safe to merge?`, `Tests`. The Safe to merge section is exactly `Pending coordinator check.`
5. Reply on every PR review thread: fix a real finding, explain a false one. A skipped fix still gets a reply.
6. Report the PR URL, commands run, and anything left red.

**Checks.** Not a draft. Every claimed test names a command that ran. Every review thread has a reply. The coordinator runs the ready check before merge.
