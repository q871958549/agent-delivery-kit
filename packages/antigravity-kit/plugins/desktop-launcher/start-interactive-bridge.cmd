@echo off
title Desktop App Launcher - Interactive Desktop Bridge
echo Launching Desktop App Launcher interactive bridge on http://127.0.0.1:17865/mcp ...
echo Keep this window open (or minimize it) so Antigravity can launch Windows GUI apps into your interactive desktop.
python -u "%~dp0server\desktop_mcp.py" --http --port 17865
pause
