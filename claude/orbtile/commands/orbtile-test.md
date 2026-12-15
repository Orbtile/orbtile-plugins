---
description: Send a test event from Claude Code to the running Orbtile desktop app
allowed-tools: Bash(bash "${CLAUDE_PLUGIN_ROOT}/scripts/orbtile-connect.sh" claude --test-event)
---
Sending a test event to the locally running Orbtile app:

!`bash "${CLAUDE_PLUGIN_ROOT}/scripts/orbtile-connect.sh" claude --test-event`

Tell the user whether the test event succeeded or failed using only the line above.
