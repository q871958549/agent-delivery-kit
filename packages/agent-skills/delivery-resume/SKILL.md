---
name: delivery-resume
description: Resume or hand over a development task across clients after a switch, interruption, or compaction. 接手项目、断点续做、切换客户端。
---
<!-- managed by agent-delivery-kit -->

1. Read the repository's AGENTS.md and the latest relevant task checkpoint. Identify the working tree, branch, target and acceptance criteria. If several tasks match, ask one question to disambiguate.
2. Compare HEAD, staged and unstaged changes, latest test results and live job handles. Treat historical notes as evidence, never as permission. Check the live job even if its last heartbeat expired.
3. Reuse work that still matches. Do not start a duplicate job or write while another client owns the task. For a read-only request, inspect and report without acquiring write ownership.
4. After an explicit handover, record the current owner, verified result, unresolved blockers and next action in the private task store. Never place private state, raw logs or credentials in tracked instructions.
