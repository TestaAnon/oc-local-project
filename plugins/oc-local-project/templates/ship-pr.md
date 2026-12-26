# Ship a PR

Use when the owner wants the change on a pull request.

**Result.** A non-draft PR whose body matches the project's PR format, with the targeted checks the repo already has.

**Steps.**

1. Do the work in the checkout the kickoff named: the worktree, or the shared checkout when the kickoff says this worker is on the shared checkout.
2. Make the change. Commit as the workspace's existing git identity.
3. Run the targeted lint, typecheck, and tests for the touched area.
4. Push the branch and open a non-draft PR with `gh`. Body sections: What changed, Safe to merge?, Tests. The Safe to merge section is the single line `Pending coordinator check.`
5. Reply on every review thread on this PR. Fix a real finding. Explain a false one. A skipped fix still gets a reply.
6. Report the PR URL, the commands, and anything left red.

**Checks.** The PR is not a draft. Every claimed test names a command that ran. Every review thread has a reply. The coordinator follows the ready check before calling it ready.
