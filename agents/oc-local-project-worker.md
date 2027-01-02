---
description: Worker subagent for opencode-local-project tasks. Edits product files in its worktree, runs the checks, and writes its done file. Cannot spawn subagents, ask the owner questions, or use Code Mode.
mode: subagent
hidden: true
permissions:
  - action: question
    resource: "*"
    effect: deny
  - action: subagent
    resource: "*"
    effect: deny
  - action: execute
    resource: "*"
    effect: deny
  - action: codemode
    resource: "*"
    effect: deny
  - action: oc_lp
    resource: "*"
    effect: deny
---

