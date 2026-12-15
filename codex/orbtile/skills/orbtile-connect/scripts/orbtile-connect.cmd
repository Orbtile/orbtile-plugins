:; # Cross-platform Orbtile hook wrapper for macOS, Linux, WSL and Windows (one file, two shells). Source: shared/orbtile-connect.cmd.
:; # sh reads the next line (cmd skips lines starting with ":" as labels); cmd runs the lines after it.
:; exec sh "$(dirname "$0")/orbtile-connect.sh" "$@"; exit 0
@echo off
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0orbtile-connect.ps1" %*
exit /b 0
