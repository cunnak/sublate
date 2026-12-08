## Summary / 变更说明

<!-- What does this PR change and why? / 本次改动做了什么、为什么做？ -->

- Related issue: #

## Verification Evidence / 验证证据

<!-- Paste the exact commands you ran and their outputs. If something was not run, state why explicitly. -->
<!-- 请贴出实际运行过的命令与输出；未跑项请明确说明原因。 -->

```text
# pytest tests/wb -q
# ruff check ...
# python scripts/scan_privacy.py --strict
# cd desktop && npm run typecheck
```

## Hard Constraints Checklist / 硬约束自检

- [ ] One focused concern per PR (no unrelated refactors or reformatting) / 范围聚焦，不夹带无关重构或全仓格式化
- [ ] Zero TCP listeners preserved; CSP stays `connect-src 'none'` / 保持零 TCP 监听与严格 CSP
- [ ] Zero hardcoded colors outside `desktop/src/styles/tokens.css` / `tokens.css` 之外无硬编码色值
- [ ] No `publish.*` MCP tools added; never writes to `~/.bili-scribe/` / 未暴露发布类 MCP 工具，不写 `~/.bili-scribe/`
- [ ] Byte-locked vendored files and prompt files untouched / 未改动字节锁定文件与提示词
- [ ] Privacy scanner passes (`PRIVACY_VIOLATIONS=0 PASS`) / 隐私门禁通过
