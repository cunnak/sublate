# VideoWorkbench Desktop (M0)

This directory is the new Electron desktop shell. It is a dual-track addition: the existing pywebview entry and `video_workbench/web/` remain untouched.

## Commands

```powershell
cd desktop
npm install
npm run build
npm run typecheck
npm run smoke        # builds electron main, launches hidden Electron window, validates app.info + wb-media 206/403
npm run smoke:hold   # keeps a window/sidecar alive for orphan-process inspection
```

## Python sidecar

The Electron main process starts `video_workbench.desktop --sidecar-pipe <name>`. By default it uses the local development interpreter:

```text
C:\Users\b1596\Desktop\视频内容总结\.venv\Scripts\python.exe
```

Override it with `WB_PYTHON_EXE` when running on another machine (for example `WB_PYTHON_EXE=C:\path\to\python.exe`). The packaged build must supply its own sidecar executable at M6; this development default is not a packaged deployment path.

## Architecture invariants

- No TCP/HTTP/WS listener: all backend traffic goes through the Windows Named Pipe; the renderer CSP keeps `connect-src 'none'`.
- `wb-media://` is read-only and only serves paths under an allow-listed root or an explicitly imported file.
- `https://` remote content and fonts must not be loaded by the renderer.
