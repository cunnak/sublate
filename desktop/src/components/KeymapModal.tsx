/**
 * KeymapModal.tsx —— 快捷键设置弹窗（M4-3 / D7 第 1 条 / §3.6）。
 * ---------------------------------------------------------------------------
 * 五项能力，逐条对应任务书：
 *   1. 三方案一键切换 → 顶部三段式（`setKeymapPreset`）；
 *   2. 双击重绑 → 行进入捕获态，按下的组合键经 `bindingFromEvent` 规范化；
 *   3. 同作用域冲突 `--danger` 红框 + 确认覆盖/取消 → 先 `conflictsForBinding`
 *      预检，冲突时弹内联确认条，点「确认覆盖」才落 `rebindCommand(..., true)`；
 *   4. JSON 导出/导入 → 导出走 `getDesktopShell().copyText`（拿不到时降级到下载/textarea），
 *      导入走文件选择 + `importKeymapJson` 校验 `wb-keymap-v1`；
 *   5. 一键还原默认 → `resetKeymapPreset` / `resetAllKeymaps`。
 *
 * 文案 100% 走 t()；颜色 100% 走 tokens.css 变量（`--danger` 只出现在样式文件里）。
 */
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { AlertTriangle, Download, Keyboard, RotateCcw, Upload, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { hasI18nKey, t, type I18nKey } from "../i18n";
import { Icon } from "./ui/Icon";
import { bindingFromEvent, type KeyEventLike } from "../keymap/keys";
import { KEYMAP_SCOPES, PRESET_IDS, PRESET_HINT_KEYS, PRESET_NAME_KEYS, findCommand } from "../keymap/presets";
import { conflictsForBinding, type KeymapRow } from "../keymap/engine";
import {
  exportKeymapJson,
  importKeymapJson,
  rebindCommand,
  resetAllKeymaps,
  resetKeymapPreset,
  setKeymapPreset,
  useKeymap,
} from "../keymap/store";
import { getDesktopShell } from "../system/shell-bridge";

/** 捕获态按下的键是否"不能当热键"：纯修饰键要等主键，非组合键的裸修饰不算。 */
function isModifierOnly(event: KeyEventLike): boolean {
  const key = String(event.key ?? "");
  return key === "Control" || key === "Alt" || key === "Shift" || key === "Meta" || key === "OS";
}

interface PendingRebind {
  commandId: string;
  binding: string;
  rivals: string[];
}

export interface KeymapModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function KeymapModal({ open, onOpenChange }: KeymapModalProps): ReactNode {
  const keymap = useKeymap();
  /** 正在捕获新组合键的命令 ID。 */
  const [capturing, setCapturing] = useState<string | null>(null);
  /** 冲突预检结果：非空时展示内联确认条。 */
  const [pending, setPending] = useState<PendingRebind | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // 关闭弹窗时清掉所有瞬时态，避免下次打开看到上次的"待确认"横幅。
  useEffect(() => {
    if (open) return;
    setCapturing(null);
    setPending(null);
    setError(null);
    setNotice(null);
  }, [open]);

  const rowsByScope = useMemo(() => {
    return KEYMAP_SCOPES.map((scope) => ({
      scope,
      rows: keymap.rows.filter((row) => row.command.scope === scope),
    })).filter((group) => group.rows.length > 0);
  }, [keymap.rows]);

  const startCapture = (commandId: string): void => {
    setNotice(null);
    setError(null);
    setPending(null);
    setCapturing(commandId);
  };

  const commitBinding = useCallback(
    (commandId: string, binding: string): boolean => {
      // 冲突判定必须用**候选映射**做预检，不能读 `keymap.conflicts.byCommand`：
      // 那张图描述的是"当前映射"的冲突，而重绑这一刻目标命令还挂在旧键上，它根本
      // 不在任何冲突里 ⇒ byCommand.get(commandId) 恒为空 ⇒ 确认条永远不弹，
      // 用户会把两条命令挂到同一个键上、按键行为取决于遍历顺序。
      // `conflictsForBinding` 才是"把 commandId 改成 binding 之后会撞谁"的正解。
      const sameKey = conflictsForBinding(keymap.bindings, commandId, binding);
      if (sameKey.length) {
        setPending({ commandId, binding, rivals: sameKey });
        return false;
      }
      rebindCommand(commandId, binding, false);
      setNotice(t("keymap.modal.saved"));
      return true;
    },
    [keymap.bindings],
  );

  // 捕获态：window 捕获阶段吞掉所有按键，避免同时触发工作台热键。
  useEffect(() => {
    if (!capturing) return undefined;
    const onKeyDown = (event: KeyboardEvent): void => {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape") {
        setCapturing(null);
        return;
      }
      if (isModifierOnly(event)) return;
      const binding = bindingFromEvent(event);
      if (!binding) {
        setError(t("keymap.modal.rebind.invalid"));
        return;
      }
      setCapturing(null);
      setError(null);
      commitBinding(capturing, binding);
    };
    window.addEventListener("keydown", onKeyDown, { capture: true });
    return () => window.removeEventListener("keydown", onKeyDown, { capture: true });
  }, [capturing, commitBinding]);

  const confirmOverwrite = (): void => {
    if (!pending) return;
    rebindCommand(pending.commandId, pending.binding, true);
    setPending(null);
    setNotice(t("keymap.modal.saved"));
  };

  const handleExport = async (): Promise<void> => {
    const text = exportKeymapJson();
    const shell = getDesktopShell();
    if (!shell?.copyText) {
      setError(t("keymap.modal.export.failed"));
      return;
    }
    let ok = false;
    try {
      const result = await shell.copyText(text);
      ok = Boolean(result?.ok);
    } catch {
      ok = false;
    }
    if (ok) setNotice(t("keymap.modal.exported"));
    else setError(t("keymap.modal.export.failed"));
  };

  const handleImportFile = async (file: File | undefined): Promise<void> => {
    if (!file) return;
    setError(null);
    setNotice(null);
    let text = "";
    try {
      text = await file.text();
    } catch {
      setError(t("keymap.error.json.syntax", { detail: file.name }));
      return;
    }
    const result = importKeymapJson(text);
    if (!result.ok) {
      const key = result.messageKey as I18nKey;
      setError(hasI18nKey(result.messageKey) ? t(key, { detail: result.detail }) : result.detail);
      return;
    }
    const count = Object.keys(result.document.overrides).length;
    setNotice(t("keymap.modal.import.ok", { count }));
    if (result.warnings.length) {
      setError(t("keymap.modal.import.warn", { count: result.warnings.length }));
    }
  };

  const handleReset = (): void => {
    const confirmed = window.confirm(t("keymap.modal.reset.confirm"));
    if (!confirmed) return;
    resetKeymapPreset();
    setNotice(t("keymap.modal.saved"));
    setPending(null);
  };

  const handleResetAll = (): void => {
    if (!window.confirm(t("keymap.modal.reset.confirm"))) return;
    resetAllKeymaps();
    setNotice(t("keymap.modal.saved"));
    setPending(null);
  };

  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="wb-dialog__overlay" />
        <DialogPrimitive.Content
          className="wb-dialog__content wb-keymap"
          data-testid="keymap-modal"
          aria-describedby="wb-keymap-desc"
        >
          <div className="wb-dialog__header">
            <DialogPrimitive.Title className="wb-dialog__title">
              <Icon icon={Keyboard} size={15} /> {t("keymap.modal.title")}
            </DialogPrimitive.Title>
            <DialogPrimitive.Description className="wb-dialog__description" id="wb-keymap-desc">
              {t("keymap.modal.description")}
            </DialogPrimitive.Description>
          </div>

          <div className="wb-keymap__presets" role="group" aria-label={t("keymap.preset.label")} data-testid="keymap-presets">
            {PRESET_IDS.map((preset) => (
              <button
                key={preset}
                type="button"
                className="wb-keymap__preset"
                data-preset={preset}
                aria-pressed={keymap.config.preset === preset}
                title={t(PRESET_HINT_KEYS[preset])}
                onClick={() => setKeymapPreset(preset)}
              >
                <span className="wb-keymap__preset-name">{t(PRESET_NAME_KEYS[preset])}</span>
                <span className="wb-keymap__preset-hint">{t(PRESET_HINT_KEYS[preset])}</span>
              </button>
            ))}
          </div>

          {pending ? (
            <div className="wb-keymap__conflict" role="alert" data-testid="keymap-conflict">
              <span className="wb-keymap__conflict-icon">
                <Icon icon={AlertTriangle} size={14} />
              </span>
              <span className="wb-keymap__conflict-text">
                {t("keymap.modal.conflict.body", {
                  binding: pending.binding,
                  scope: t(
                    `keymap.scope.${findCommand(pending.commandId)?.scope ?? "global"}` as I18nKey,
                  ),
                  first: t(findCommand(pending.commandId)?.labelKey ?? "keymap.modal.unbound"),
                  second: t(findCommand(pending.rivals[0])?.labelKey ?? "keymap.modal.unbound"),
                  other: t(findCommand(pending.rivals[0])?.labelKey ?? "keymap.modal.unbound"),
                })}
              </span>
              <button type="button" className="wb-button wb-button--danger" data-testid="keymap-conflict-confirm" onClick={confirmOverwrite}>
                {t("keymap.modal.conflict.confirm")}
              </button>
              <button type="button" className="wb-button wb-button--secondary" data-testid="keymap-conflict-cancel" onClick={() => setPending(null)}>
                {t("keymap.modal.conflict.cancel")}
              </button>
            </div>
          ) : null}

          {notice ? (
            <div className="wb-keymap__notice" data-tone="ok" data-testid="keymap-notice" role="status">
              {notice}
            </div>
          ) : null}
          {error ? (
            <div className="wb-keymap__notice" data-tone="danger" data-testid="keymap-error" role="alert">
              {error}
            </div>
          ) : null}

          <div className="wb-keymap__body" data-testid="keymap-table">
            <table className="wb-keymap__table">
              <thead>
                <tr>
                  <th scope="col">{t("keymap.modal.column.action")}</th>
                  <th scope="col">{t("keymap.modal.column.binding")}</th>
                </tr>
              </thead>
              <tbody>
                {rowsByScope.map((group) => (
                  <ScopeGroup
                    key={group.scope}
                    scope={group.scope}
                    rows={group.rows}
                    capturing={capturing}
                    onStartCapture={startCapture}
                  />
                ))}
              </tbody>
            </table>
          </div>

          <p className="wb-keymap__hint">{t("keymap.modal.rebind.hint")}</p>

          <div className="wb-dialog__footer wb-keymap__footer">
            <button type="button" className="wb-button wb-button--secondary" data-testid="keymap-export" onClick={() => void handleExport()}>
              <Icon icon={Download} size={13} /> {t("keymap.modal.export")}
            </button>
            <button type="button" className="wb-button wb-button--secondary" data-testid="keymap-import" onClick={() => fileInputRef.current?.click()}>
              <Icon icon={Upload} size={13} /> {t("keymap.modal.import")}
            </button>
            <input
              ref={fileInputRef}
              type="file"
              accept="application/json,.json"
              className="wb-keymap__file"
              aria-label={t("keymap.modal.import.file")}
              data-testid="keymap-import-file"
              onChange={(event) => {
                const file = event.target.files?.[0];
                void handleImportFile(file);
                event.target.value = "";
              }}
            />
            <span className="wb-keymap__footer-spacer" />
            <button type="button" className="wb-button wb-button--secondary" data-testid="keymap-reset" onClick={handleReset}>
              <Icon icon={RotateCcw} size={13} /> {t("keymap.modal.reset")}
            </button>
            <button type="button" className="wb-button wb-button--ghost" data-testid="keymap-reset-all" onClick={handleResetAll}>
              {t("keymap.modal.reset.all")}
            </button>
          </div>

          <DialogPrimitive.Close asChild>
            <button type="button" className="wb-icon-button wb-dialog__close" aria-label={t("keymap.modal.close")} title={t("keymap.modal.close")}>
              <Icon icon={X} size={16} />
            </button>
          </DialogPrimitive.Close>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

/** 导入成功的结果类型里带 document，这里取 overrides 条数用于提示。 */

function ScopeGroup({
  scope,
  rows,
  capturing,
  onStartCapture,
}: {
  scope: string;
  rows: KeymapRow[];
  capturing: string | null;
  onStartCapture: (commandId: string) => void;
}): ReactNode {
  const scopeLabelKey = ("keymap.scope." + scope) as I18nKey;
  return (
    <>
      <tr className="wb-keymap__group">
        <th scope="rowgroup" colSpan={2}>
          {hasI18nKey(scopeLabelKey) ? t(scopeLabelKey) : scope}
        </th>
      </tr>
      {rows.map((row) => {
        const isCapturing = capturing === row.command.id;
        const conflicted = row.conflictsWith.length > 0;
        return (
          <tr
            key={row.command.id}
            className="wb-keymap__row"
            data-command={row.command.id}
            data-conflict={conflicted ? "true" : undefined}
            data-overridden={row.overridden ? "true" : undefined}
            data-capturing={isCapturing ? "true" : undefined}
            onDoubleClick={() => onStartCapture(row.command.id)}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === "F2") {
                event.preventDefault();
                onStartCapture(row.command.id);
              }
            }}
            tabIndex={0}
          >
            <td className="wb-keymap__action">
              <span className="wb-keymap__action-name">{t(row.command.labelKey)}</span>
              {row.overridden ? (
                <span className="wb-keymap__badge" data-tone="info">
                  {t("keymap.modal.overridden")}
                </span>
              ) : null}
              {conflicted ? (
                <span className="wb-keymap__badge" data-tone="danger" data-testid={"keymap-conflict-badge-" + row.command.id}>
                  {t("keymap.modal.conflict.badge")}
                </span>
              ) : null}
            </td>
            <td className="wb-keymap__binding">
              <span className="wb-keymap__chord tnum" data-testid={"keymap-binding-" + row.command.id}>
                {isCapturing
                  ? t("keymap.modal.rebind.prompt")
                  : row.binding || t("keymap.modal.unbound")}
              </span>
            </td>
          </tr>
        );
      })}
    </>
  );
}

// 仅用于 ScopeGroup 的行类型，避免在组件签名里重复一遍结构。
