@echo off
rem S4 mounts this file at <install>\resources\videoworkbench-mcp.cmd (electron-builder extraResources lands under resources/); sidecar sits beside it at <install>\resources\sidecar\VideoWorkbenchSidecar.exe
setlocal
if not exist "%~dp0sidecar\VideoWorkbenchSidecar.exe" (echo videoworkbench-mcp: sidecar exe not found at "%~dp0sidecar\VideoWorkbenchSidecar.exe" - reinstall VideoWorkbench 1>&2 & exit /b 2)
"%~dp0sidecar\VideoWorkbenchSidecar.exe" --mcp %*
