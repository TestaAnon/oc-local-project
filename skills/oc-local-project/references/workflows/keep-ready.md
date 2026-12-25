# Keep a PR ready

**Use when** the owner asks to keep a pull request ready until they merge it.

**Result.** One Watching row, one sleeper armed, and a ready check on each tick. The watch is best effort and may end if the OpenCode server stops; say so when the owner asks for it.

**Steps.**

1. Add a Watching row: the pull request, the task id, the interval (use 15 minutes when the owner named none, recorded as for example `every 15 minutes`), the next due time, and the sleeper shell id and pid when armed.
2. Arm the sleeper the way the Watches section of `preferences.md` describes: a background shell that sleeps until due and exits, started with `shell({command, background: true})`. Record the returned shell id and pid on the Watching row. When a completion notice arrives, act only when the notice's shell id equals the active sleeper shell id recorded on the row; otherwise send nothing and leave the row unchanged. When it matches, first compute the next due time from the recorded interval, arm the next sleeper while the watch is still wanted, and record its shell id and pid on the Watching row; then follow `workflows/ready.md` for this pull request and update the row with the tick's result, steering the recorded worker when a thread or a conflict needs it. Arming before calling `ready.md` keeps the watch alive when `ready.md` ends its invocation after a conflict steer.
3. On a tick, follow `workflows/ready.md`. One steer per topic to the recorded worker.
4. Stop the watch and clear the row, removing its due entry from `handoff.md`, when the owner says to stop, when the pull request has merged or closed, or when its task row is Done, Canceled, or missing. Stop the sleeper process using its recorded pid when one was recorded (`Stop-Process -Id <pid> -ErrorAction SilentlyContinue` on PowerShell or `kill <pid>` on another shell), and ignore any late completion notice from its shell id.

**Checks.** One watch row exists for this pull request with its interval, next due time, and sleeper shell id and pid. One sleeper is armed, including after a conflict steer from `ready.md`. The coordinator did not merge this pull request, because the owner asked to merge it. The owner has been told the watch is best effort and may end if the server stops. A stopped or superseded sleeper's late completion notice is ignored.
