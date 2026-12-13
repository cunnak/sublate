/**
 * CaptureSourcesPanel.tsx —— 工作台「采集源」真实面板（Sublate Parity 批次 6 · #20）。
 * ---------------------------------------------------------------------------
 * 替换掉原来那块 M3 空态占位：这里接的是真 RPC，不是壳。
 *   - 链接解析  → download.resolve
 *   - 开始下载  → download.start（携带当前活动 task_mode 的 mode_id）
 *   - 本地导入  → fs.pick({ kind: "files" }) → import.local
 *   - 任务模式  → task_mode.list 读、task_mode.select 切（Radix Select，无原生 <select>）
 *
 * mode_id 只在拿得到时传：空串会让后端回落到「当前模式默认步骤」，
 * 等于偷偷替用户勾了一整条流水线（CapturePage 里同一条规矩）。
 */
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Download, FolderOpen, Link2 } from "lucide-react";

import { Icon } from "../components/ui/Icon";
import { Select } from "../components/ui/Select";
import { t } from "../i18n";
import { resolveUnknownError } from "../i18n/error-message";
import { callRawRpc } from "../system/rpc";
import { resolvePickedPaths } from "../system/pick-result";
import { asRecord, asRows, pickNumber, pickString, type Obj } from "../pages/business-shared";
import "../styles/dock-panels.css";

export interface CaptureSourcesPanelProps {
  /** Dockview 面板 id：根容器挂 data-dock-panel，兼容 M3 的布局检测。 */
  panelId: string;
}

interface TaskModeOption {
  id: string;
  name: string;
}

export function CaptureSourcesPanel({ panelId }: CaptureSourcesPanelProps): ReactNode {
  const [url, setUrl] = useState<string>("");
  const [modes, setModes] = useState<TaskModeOption[]>([]);
  const [activeModeId, setActiveModeId] = useState<string>("");
  const [resolved, setResolved] = useState<Obj | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [busy, setBusy] = useState<boolean>(false);
  const [message, setMessage] = useState<string>("");
  const [error, setError] = useState<string>("");

  const loadModes = useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      const raw = asRecord(await callRawRpc("task_mode.list", {}));
      const rows = asRows(raw.modes)
        .map((row) => ({ id: pickString(row, ["id"]), name: pickString(row, ["name"]) || pickString(row, ["id"]) }))
        .filter((row) => Boolean(row.id));
      setModes(rows);
      setActiveModeId(pickString(raw, ["active_id"]) || (rows[0] ? rows[0].id : ""));
      setError("");
    } catch (caught: unknown) {
      setError(resolveUnknownError(caught));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadModes();
  }, [loadModes]);

  const guard = useCallback(async (task: () => Promise<string>): Promise<void> => {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      setMessage(await task());
    } catch (caught: unknown) {
      setError(resolveUnknownError(caught));
    } finally {
      setBusy(false);
    }
  }, []);

  const parse = (): void => {
    void guard(async () => {
      const target = url.trim();
      if (!target) return t("dock.sources.needUrl");
      const payload = asRecord(await callRawRpc("download.resolve", { url: target }));
      setResolved(payload);
      return t("dock.sources.parsed");
    });
  };

  const start = (): void => {
    void guard(async () => {
      const target = url.trim();
      if (!target) return t("dock.sources.needUrl");
      if (!resolved) return t("dock.sources.needResolve");
      const params: Record<string, unknown> = {
        url: target,
        items: asRows(resolved.items).map((item) => ({
          ...item,
          bvid: pickString(item, ["bvid"]),
          title: pickString(item, ["title"]),
          part_title: pickString(item, ["part_title"]),
          duration_ms: pickNumber(item, ["duration_ms"]) ?? 0,
          page: pickNumber(item, ["page"]) ?? 1,
        })),
        up_name: pickString(resolved, ["up_name"]),
        collection_title: pickString(resolved, ["collection_title"]),
      };
      if (activeModeId) params.mode_id = activeModeId;
      const raw = asRecord(await callRawRpc("download.start", params));
      return t("dock.sources.started", { id: pickString(asRecord(raw.job), ["id"]) });
    });
  };

  const importLocal = (): void => {
    void guard(async () => {
      const picked = resolvePickedPaths(await callRawRpc("fs.pick", { kind: "files" }));
      if (!picked.length) return t("dock.sources.pickCanceled");
      const params: Record<string, unknown> = { paths: picked };
      if (activeModeId) params.mode_id = activeModeId;
      const raw = asRecord(await callRawRpc("import.local", params));
      return t("dock.sources.imported", {
        imported: asRows(raw.imported).length,
        skipped: asRows(raw.skipped).length,
        failed: asRows(raw.failed).length,
      });
    });
  };

  const selectMode = (id: string): void => {
    setActiveModeId(id);
    void guard(async () => {
      const raw = asRecord(await callRawRpc("task_mode.select", { mode_id: id }));
      const next = pickString(raw, ["active_id"]) || id;
      setActiveModeId(next);
      const found = asRows(raw.modes).find((row) => pickString(row, ["id"]) === next);
      return t("dock.sources.modeSwitched", { name: found ? pickString(found, ["name"]) || next : next });
    });
  };

  const resolvedCount = resolved ? asRows(resolved.items).length : 0;

  return (
    <div className="wb-panel" data-dock-panel={panelId}>
      <div className="wb-panel__body wb-dock-panel" data-testid="panel-capture-sources">
        <div className="wb-dock-panel__group">
          <label className="wb-field">
            <span className="wb-field__label">{t("dock.sources.url")}</span>
            <input
              className="wb-input"
              data-testid="panel-capture-url"
              value={url}
              placeholder={t("dock.sources.urlPlaceholder")}
              onChange={(event) => setUrl(event.target.value)}
            />
          </label>
          <div className="wb-dock-panel__row">
            <button type="button" className="wb-button wb-button--secondary" data-testid="panel-capture-parse" disabled={busy} onClick={parse}>
              <Icon icon={Link2} size={14} />
              <span>{t("dock.sources.parse")}</span>
            </button>
            <button type="button" className="wb-button wb-button--primary" data-testid="panel-capture-start" disabled={busy || !resolved} onClick={start}>
              <Icon icon={Download} size={14} />
              <span>{t("dock.sources.start")}</span>
            </button>
            <button type="button" className="wb-button wb-button--ghost" data-testid="panel-capture-import" disabled={busy} onClick={importLocal}>
              <Icon icon={FolderOpen} size={14} />
              <span>{t("dock.sources.importLocal")}</span>
            </button>
          </div>
          {resolved ? (
            <p className="wb-dock-panel__note" data-testid="panel-capture-resolved">
              {t("dock.sources.resolved", { title: pickString(resolved, ["title"]), count: resolvedCount })}
            </p>
          ) : null}
        </div>

        <div className="wb-dock-panel__group">
          <span className="wb-dock-panel__group-title">{t("dock.sources.mode")}</span>
          {loading ? (
            <p className="wb-dock-panel__note" data-testid="panel-capture-mode-loading">{t("dock.sources.loading")}</p>
          ) : null}
          {!loading && modes.length === 0 ? (
            <p className="wb-dock-panel__note" data-testid="panel-capture-mode-empty">{t("dock.sources.noModes")}</p>
          ) : null}
          {modes.length > 0 ? (
            <Select
              value={activeModeId}
              onValueChange={selectMode}
              options={modes.map((item) => ({ value: item.id, label: item.name }))}
              ariaLabel={t("dock.sources.mode")}
              triggerTestId="panel-capture-mode"
            />
          ) : null}
        </div>

        {message ? <p className="wb-dock-panel__note" data-testid="panel-capture-message">{message}</p> : null}
        {error ? <p className="wb-dock-panel__error" data-testid="panel-capture-error">{error}</p> : null}
      </div>
    </div>
  );
}
