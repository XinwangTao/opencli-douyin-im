@echo off
rem dy.cmd - "dy" shim. Forwards everything to tools\dy.ps1 and keeps the exit code.
rem Usage:  dy inbox --unread
rem         dy members GROUP --limit 5 --json
pwsh -NoProfile -File "%~dp0dy.ps1" %*
exit /b %ERRORLEVEL%
