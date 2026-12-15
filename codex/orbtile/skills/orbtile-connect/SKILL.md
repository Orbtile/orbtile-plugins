---
name: orbtile-connect
description: Check whether the Orbtile desktop app is reachable from Codex and send a live test event.
---

# Orbtile connection check and test event

Run the read-only status check or send a live test event from this skill's folder.

## Status check

On macOS, Linux, and WSL2:

```
sh scripts/orbtile-connect.sh codex status
```

On Windows (PowerShell):

```
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\orbtile-connect.ps1 codex status
```

## Send a test event

On macOS, Linux, and WSL2:

```
sh scripts/orbtile-connect.sh codex --test-event
```

On Windows (PowerShell):

```
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\orbtile-connect.ps1 codex --test-event
```

Report the result in a few short lines using only what the script outputs. Never print tokens or secrets.
