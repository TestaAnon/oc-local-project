# Work in a git worktree

**Use when** a worker is spawned. The kickoff replaces `<TASK-ID>`, `<WORKSPACE>`, and `<START>`.

**Result.** Product edits exist only in the chosen checkout, on branch `coord/<TASK-ID>`: the existing checkout that already holds the branch, or the worktree `<WORKSPACE>/.opencode/worktrees/<TASK-ID>`.

**Steps.** Run every command with the shell tool's `workdir` set to `<WORKSPACE>`; the `git -C "<WORKSPACE>"` forms shown below are also safe with that workdir. Quote command arguments as shown so PowerShell does not parse braces as script blocks or split paths with spaces.

`<START>` is `HEAD`, unless this task continues an open pull request. Then `<START>` is that pull request's head as a locally resolvable commit SHA or ref: fetch it in `<WORKSPACE>` before the spawn (for example `git -C "<WORKSPACE>" fetch origin "pull/<number>/head"`, then `git -C "<WORKSPACE>" rev-parse --verify "FETCH_HEAD^{commit}"`, where `<number>` is the pull request number named in the kickoff), fill `<START>` with the resulting commit SHA, and refresh it when the pull request's head has moved. The phrase "the pull request's head" alone is not a commit-ish.

`<TREE>` is `<WORKSPACE>/.opencode/worktrees/<TASK-ID>`. `<BRANCH>` is `coord/<TASK-ID>`.

1. Run `git worktree prune`, then read `git worktree list --porcelain`. When `<BRANCH>` is checked out at `<WORKSPACE>`, stop. Write the done file with `stopped: branch <BRANCH> is checked out at the shared workspace`. Do not edit `<WORKSPACE>`, and do not run `git worktree add`. When `<BRANCH>` is checked out at any other path, use that checkout's path when the path exists and `git -C "<path>" rev-parse --show-toplevel` resolves to that same path, even when the worktree is locked; do not run `git worktree add`. When `<BRANCH>` is still registered to a path that is missing or does not resolve as a worktree after the prune, stop and report `git worktree list --porcelain` and that the branch needs `git worktree unlock` or `git worktree remove` before the task can run. Do not edit `<WORKSPACE>`.
2. When `<TREE>` exists, `git -C "<WORKSPACE>" worktree list --porcelain` lists `<TREE>` as a worktree path, `git -C "<TREE>" rev-parse --show-toplevel` resolves to `<TREE>` itself, and `git -C "<TREE>" rev-parse --abbrev-ref HEAD` prints `<BRANCH>`, use `<TREE>`. Do not run `git worktree add`.
3. When `<TREE>` exists but `git -C "<WORKSPACE>" worktree list --porcelain` does not list `<TREE>` as a worktree path or `git -C "<TREE>" rev-parse --show-toplevel` does not resolve to `<TREE>` itself, it is not a valid worktree of `<WORKSPACE>`: remove it when the directory is empty, otherwise move it aside to `<TREE>.stale` (adding `-2`, `-3`, and so on when that path exists). Then continue with the steps below, which may create `<TREE>` again. When `git -C "<WORKSPACE>" worktree list --porcelain` still shows a registration for `<TREE>`, run `git -C "<WORKSPACE>" worktree unlock "<TREE>"` when that registration shows `locked`, then run `git -C "<WORKSPACE>" worktree prune` before continuing.
4. When `<TREE>` does not exist and `git show-ref --verify --quiet "refs/heads/<BRANCH>"` succeeds, run `git worktree add "<TREE>" "<BRANCH>"`.
5. When neither `<TREE>` nor `<BRANCH>` exists, check that `<START>` resolves locally with `git -C "<WORKSPACE>" rev-parse --verify "<START>^{commit}"`. When it does not resolve and the task continues an open pull request, fetch that pull request's head as described above (using the pull request number and URL named in the kickoff), use the fetched commit SHA as `<START>`, and run the check again. When it still does not resolve, stop and report that `<START>` does not resolve locally. Otherwise run `git worktree add -b "<BRANCH>" "<TREE>" "<START>"`.
6. When `<TREE>` is a valid worktree whose branch is not `<BRANCH>`, stop. Report `git -C "<TREE>" rev-parse --abbrev-ref HEAD` and `git worktree list`. Do not edit `<WORKSPACE>` itself.

Every product edit happens under the chosen checkout: the path from step 1 or step 2 when one was found, otherwise `<TREE>`. Pass absolute paths under that chosen checkout to the file tools, and set the shell tool's `workdir` to it. Report that absolute path.

If `git worktree add` fails, stop and report the command's output. Do not edit `<WORKSPACE>` itself. Do not create a second worktree for the same task.

**Checks.** The chosen checkout path exists, its branch is `coord/<TASK-ID>`, and no product edit is in `<WORKSPACE>` itself.
