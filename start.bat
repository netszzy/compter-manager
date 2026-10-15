@echo off
rem Launch the multi-agent audit console window (PowerShell 7 only).
start "" "C:\Program Files\PowerShell\7\pwsh.exe" -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "%~dp0scripts\start.ps1"
