---
description: Check Orbtile live hook discovery and deduplication status for Claude Code
allowed-tools: Bash(bash "${CLAUDE_PLUGIN_ROOT}/scripts/orbtile-connect.sh" claude status)
---
Local Orbtile connection check (reads local files on this computer only):

!`bash "${CLAUDE_PLUGIN_ROOT}/scripts/orbtile-connect.sh" claude status`

Summarize the result in a few short lines using only what the check returned. Do not print tokens or secret values.
