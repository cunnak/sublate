/**
 * pages/clip/ClipExportPresetBar.tsx —— 切片台顶部的共享导出规格预设条。
 * --------------------------------------------------------------------------
 * 与处理模式的 clip.export 步骤同源：同一批 clip.export_preset.* RPC、同一份 18 项字段。
 * 选预设只把 18 项同步进切片台状态；预设本身只在显式保存 / 更新 / 删除时才写盘。
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";

import type { ClipExportPreset, ClipExportPresetConfig } from "../../../shared/ipc-contract";
import { Select } from "../../components/ui/Select";
import { t } from "../../i18n";
import { resolveUnknownError } from "../../i18n/error-message";
import { callRpc } from "../../system/rpc";
import {
  CLIP_EXPORT_PRESET_KEYS,
  coerceClipExportField,
  findClipExportPreset,
} from "../capture-logic";

export interface ClipExportPresetBarProps {
  /** 切片台当前导出参数的 18 项快照（由 ClipPage 用真实 state 拼出）。 */
  value: ClipExportPresetConfig;
  /** 选中预设：把 18 项同步填进切片台状态。 */
  onApply: (config: ClipExportPresetConfig) => void;
  onMessage: (message: string) => void;
  onError: (message: string) => void;
}

type PresetFailureKey = "clip.preset.saveFailed" | "clip.preset.deleteFailed";

export function ClipExportPresetBar({
  value,
  onApply,
  onMessage,
  onError,
}: ClipExportPresetBarProps): ReactNode {
  const [presets, setPresets] = useState<ClipExportPreset[]>([]);
  const [presetId, setPresetId] = useState<string>("");
  const [naming, setNaming] = useState<boolean>(false);
  const [name, setName] = useState<string>("");
  const [deleteArmed, setDeleteArmed] = useState<boolean>(false);
  const [busy, setBusy] = useState<boolean>(false);
  const [status, setStatus] = useState<{ tone: "ok" | "danger"; text: string } | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const result = await callRpc("clip.export_preset.list");
        if (!cancelled) setPresets(Array.isArray(result?.presets) ? result.presets : []);
      } catch (caught: unknown) {
        if (!cancelled) onError(resolveUnknownError(caught));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [onError]);

  const selected = useMemo(() => findClipExportPreset(presets, presetId), [presets, presetId]);

  /** 与所选预设逐项比对；没选预设时恒为 false。 */
  const tweaked = useMemo(() => {
    if (!selected || !selected.config) return false;
    for (const key of CLIP_EXPORT_PRESET_KEYS) {
      if (coerceClipExportField(key, value[key]) !== coerceClipExportField(key, selected.config[key])) {
        return true;
      }
    }
    return false;
  }, [selected, value]);

  const runAction = useCallback(
    (task: () => Promise<void>, failureKey: PresetFailureKey): void => {
      setBusy(true);
      void task()
        .catch((caught: unknown) => {
          const message = resolveUnknownError(caught);
          onError(message);
          setStatus({ tone: "danger", text: t(failureKey, { message }) });
        })
        .finally(() => setBusy(false));
    },
    [onError],
  );

  const handleSelect = (nextId: string): void => {
    setPresetId(nextId);
    setDeleteArmed(false);
    setStatus(null);
    const hit = findClipExportPreset(presets, nextId);
    if (hit) onApply(hit.config);
  };

  const handleSaveNew = (): void => {
    const clean = name.trim();
    if (!clean) return;
    runAction(async () => {
      const result = await callRpc("clip.export_preset.save", { name: clean, desc: "", config: value });
      setPresets(result.presets);
      setPresetId(result.preset.id);
      setName("");
      setNaming(false);
      setStatus({ tone: "ok", text: t("clip.preset.saved", { name: result.preset.name }) });
      onMessage(t("clip.preset.saved", { name: result.preset.name }));
    }, "clip.preset.saveFailed");
  };

  const handleUpdate = (): void => {
    if (!selected || selected.builtin) return;
    const target = selected;
    runAction(async () => {
      const result = await callRpc("clip.export_preset.save", {
        id: target.id,
        name: target.name,
        desc: target.desc,
        config: value,
      });
      setPresets(result.presets);
      setPresetId(result.preset.id);
      setStatus({ tone: "ok", text: t("clip.preset.saved", { name: result.preset.name }) });
      onMessage(t("clip.preset.saved", { name: result.preset.name }));
    }, "clip.preset.saveFailed");
  };

  const handleDelete = (): void => {
    if (!selected || selected.builtin) return;
    const target = selected;
    runAction(async () => {
      const result = await callRpc("clip.export_preset.delete", { id: target.id });
      setPresets(result.presets);
      setPresetId("");
      setDeleteArmed(false);
      const migrated = Array.isArray(result.migrated_modes) ? result.migrated_modes.length : 0;
      const text = migrated > 0
        ? t("clip.preset.migrated", { count: migrated })
        : t("clip.preset.deleted", { name: target.name });
      setStatus({ tone: "ok", text });
      onMessage(text);
    }, "clip.preset.deleteFailed");
  };

  /** 次行只在真有事时才展开：正在命名 / 绑了自定义预设 / 已微调。 */
  const showSecondary = naming || tweaked || Boolean(selected && !selected.builtin);

  return (
    <div className="wb-clip-preset-bar" data-testid="clip-export-preset-bar">
      <div className="wb-clip-preset-bar__head">
        <span className="wb-clip-preset-bar__title">{t("clip.preset.label")}</span>
        {naming ? null : (
          <button
            type="button"
            className="wb-button wb-button--secondary"
            data-testid="clip-export-preset-save-new"
            disabled={busy}
            onClick={() => {
              setNaming(true);
              setDeleteArmed(false);
              setStatus(null);
            }}
          >
            {t("clip.preset.saveNew")}
          </button>
        )}
      </div>
      <div className="wb-clip-preset-bar__control">
        <Select
          value={presetId}
          onValueChange={handleSelect}
          options={[
            { value: "", label: t("clip.preset.free") },
            ...presets.map((item) => ({ value: item.id, label: item.name })),
          ]}
          ariaLabel={t("clip.preset.label")}
          title={selected ? selected.name : t("clip.preset.free")}
          triggerTestId="clip-export-preset-select"
          disabled={busy}
        />
      </div>
      {showSecondary ? (
      <div className="wb-clip-preset-bar__actions">
        {naming ? (
          <>
            <input
              className="wb-input"
              data-testid="clip-export-preset-name"
              aria-label={t("clip.preset.nameLabel")}
              placeholder={t("clip.preset.namePlaceholder")}
              value={name}
              maxLength={40}
              onChange={(event) => setName(event.target.value)}
            />
            <button
              type="button"
              className="wb-button wb-button--secondary"
              data-testid="clip-export-preset-save"
              disabled={busy || !name.trim()}
              onClick={handleSaveNew}
            >
              {t("clip.preset.confirmSave")}
            </button>
            <button
              type="button"
              className="wb-button wb-button--ghost"
              data-testid="clip-export-preset-save-cancel"
              disabled={busy}
              onClick={() => {
                setNaming(false);
                setName("");
              }}
            >
              {t("clip.preset.cancel")}
            </button>
          </>
        ) : null}
        {selected && !selected.builtin ? (
          <>
            <button
              type="button"
              className="wb-button wb-button--ghost"
              data-testid="clip-export-preset-update"
              disabled={busy}
              onClick={handleUpdate}
            >
              {t("clip.preset.update")}
            </button>
            {deleteArmed ? (
              <span className="wb-clip-preset-bar__confirm" data-testid="clip-export-preset-delete-confirm">
                <span className="wb-field__hint">{t("clip.preset.deleteConfirm", { name: selected.name })}</span>
                <button
                  type="button"
                  className="wb-button wb-button--danger"
                  data-testid="clip-export-preset-delete-yes"
                  disabled={busy}
                  onClick={handleDelete}
                >
                  {t("clip.preset.deleteYes")}
                </button>
                <button
                  type="button"
                  className="wb-button wb-button--ghost"
                  data-testid="clip-export-preset-delete-no"
                  disabled={busy}
                  onClick={() => setDeleteArmed(false)}
                >
                  {t("clip.preset.deleteNo")}
                </button>
              </span>
            ) : (
              <button
                type="button"
                className="wb-button wb-button--ghost wb-button--ghost-danger"
                data-testid="clip-export-preset-delete"
                disabled={busy}
                onClick={() => setDeleteArmed(true)}
              >
                {t("clip.preset.delete")}
              </button>
            )}
          </>
        ) : null}
        {tweaked ? (
          <p className="wb-clip-hint" data-testid="clip-export-preset-tweaked">{t("clip.preset.tweaked")}</p>
        ) : null}
      </div>
      ) : null}
      {status ? (
        <p
          className="wb-clip-hint"
          data-testid="clip-export-preset-status"
          data-tone={status.tone}
          role={status.tone === "danger" ? "alert" : "status"}
          onClick={() => setStatus(null)}
        >
          {status.text}
        </p>
      ) : null}
    </div>
  );
}
