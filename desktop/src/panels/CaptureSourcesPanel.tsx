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
import { useCallback, useEffect, useRef, useState, type ClipboardEvent, type ReactNode } from "react";
import { Download, FolderOpen, Link2 } from "lucide-react";

import { Icon } from "../components/ui/Icon";
import { Select } from "../components/ui/Select";
import { t } from "../i18n";
import { resolveUnknownError } from "../i18n/error-message";
import { callRawRpc, hasDesktopBridge } from "../system/rpc";
import { resolvePickedPaths } from "../system/pick-result";
import { asRecord, asRows, pickNumber, pickString, type Obj } from "../pages/business-shared";
import { applyPastedText, looksLikeResolvableUrl } from "../pages/capture-logic";
import "../styles/dock-panels.css";

export interface CaptureSourcesPanelProps {
  /** Dockview 面板 id：根容器挂 data-dock-panel，兼容 M3 的布局检测。 */
  panelId: string;
}

interface TaskModeOption {
  id: string;
  name: string;
  steps?: unknown[];
}

/** 键盘输入自动解析防抖：与 D2 决策的 500ms 一致。 */
const RESOLVE_DEBOUNCE_MS = 500;

export function CaptureSourcesPanel({ panelId }: CaptureSourcesPanelProps): ReactNode {
  const [url, setUrl] = useState<string>("");
  const [modes, setModes] = useState<TaskModeOption[]>([]);
  const [activeModeId, setActiveModeId] = useState<string>("");
  const [resolved, setResolved] = useState<Obj | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [resolving, setResolving] = useState<boolean>(false);
  const [busy, setBusy] = useState<boolean>(false);
  const [message, setMessage] = useState<string>("");
  const [error, setError] = useState<string>("");

  /* 自动解析（Batch 2 D2）：代际号防乱序、已解析/在途 URL 去重、防抖与粘贴标记。 */
  const resolveReqIdRef = useRef<number>(0);
  const lastResolvedUrlRef = useRef<string>("");
  const lastAttemptedUrlRef = useRef<string>("");
  const resolvingUrlRef = useRef<string>("");
  const debounceTimerRef = useRef<number | null>(null);
  const pasteTriggeredUrlRef = useRef<string>("");

  const loadModes = useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      const raw = asRecord(await callRawRpc("task_mode.list", {}));
      const rows = asRows(raw.modes)
        .map((row) => ({
          id: pickString(row, ["id"]),
          name: pickString(row, ["name"]) || pickString(row, ["id"]),
          steps: Array.isArray(row.steps) ? row.steps : [],
        }))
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

  /** 链接解析唯一入口：只动 resolving，不占 guard 的 busy，避免锁住无关操作。 */
  const activeMode = modes.find((mode) => mode.id === activeModeId);
  const hasModeSteps = (activeMode?.steps?.length ?? 0) > 0;
  const hasModeStepsRef = useRef<boolean>(hasModeSteps);
  hasModeStepsRef.current = hasModeSteps;

  const resolveUrl = useCallback(
    async (targetUrl: string, options?: { force?: boolean }): Promise<void> => {
      const trimmed = targetUrl.trim();
      if (!trimmed) return;
      const force = options?.force === true;
      if (
        !force &&
        (trimmed === lastResolvedUrlRef.current || trimmed === resolvingUrlRef.current)
      ) {
        return;
      }
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
      const reqId = ++resolveReqIdRef.current;
      resolvingUrlRef.current = trimmed;
      lastAttemptedUrlRef.current = trimmed;
      setResolving(true);
      setError("");
      setMessage("");
      try {
        const payload = asRecord(await callRawRpc("download.resolve", { url: trimmed }));
        if (reqId !== resolveReqIdRef.current) return;
        resolvingUrlRef.current = "";
        lastResolvedUrlRef.current = trimmed;
        setResolved(payload);
        setMessage(t(hasModeStepsRef.current ? "dock.sources.parsedWithMode" : "dock.sources.parsed"));
        setResolving(false);
      } catch (caught: unknown) {
        if (reqId !== resolveReqIdRef.current) return;
        resolvingUrlRef.current = "";
        lastResolvedUrlRef.current = "";
        setError(resolveUnknownError(caught));
        setResolving(false);
      }
    },
    [],
  );

  const parse = (): void => {
    if (!url.trim()) {
      setMessage(t("dock.sources.needUrl"));
      return;
    }
    void resolveUrl(url, { force: true });
  };

  /* 键盘输入防抖自动解析：只在确实像有效链接且不同于已解析/在途 URL 时触发。 */
  useEffect(() => {
    const trimmed = url.trim();
    if (!looksLikeResolvableUrl(trimmed)) return undefined;
    if (
      trimmed === lastResolvedUrlRef.current ||
      trimmed === resolvingUrlRef.current ||
      trimmed === lastAttemptedUrlRef.current
    ) {
      return undefined;
    }
    if (!hasDesktopBridge()) return undefined;
    const timer = window.setTimeout(() => {
      debounceTimerRef.current = null;
      void resolveUrl(trimmed);
    }, RESOLVE_DEBOUNCE_MS);
    debounceTimerRef.current = timer;
    return () => {
      window.clearTimeout(timer);
      if (debounceTimerRef.current === timer) debounceTimerRef.current = null;
    };
  }, [url, resolveUrl]);

  useEffect(
    () => () => {
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
      // 卸载后作废在途解析：旧回调即使返回也不能再写状态。
      resolveReqIdRef.current += 1;
    },
    [],
  );

  /** 输入变化：文本偏离已解析/在途 URL 时立即清旧结果，杜绝错配提交。 */
  const handleUrlChange = (next: string): void => {
    setUrl(next);
    const trimmed = next.trim();
    if (pasteTriggeredUrlRef.current && trimmed === pasteTriggeredUrlRef.current) {
      pasteTriggeredUrlRef.current = "";
      return;
    }
    // 未命中也要清掉粘贴标记：全选粘贴同一 URL 时浏览器可能不派发 onChange，不能残留到后续编辑。
    pasteTriggeredUrlRef.current = "";
    // 文本已变：清掉上次尝试记录，允许新值重新走防抖；在途/已解析仍由各自 ref 拦重。
    lastAttemptedUrlRef.current = "";
    if (trimmed && (trimmed === lastResolvedUrlRef.current || trimmed === resolvingUrlRef.current)) {
      return;
    }
    const hasState =
      Boolean(resolved) ||
      Boolean(error) ||
      Boolean(message) ||
      resolving ||
      lastResolvedUrlRef.current !== "" ||
      resolvingUrlRef.current !== "";
    if (!hasState) return;
    resolveReqIdRef.current += 1;
    resolvingUrlRef.current = "";
    lastResolvedUrlRef.current = "";
    setResolving(false);
    setResolved(null);
    setError("");
    setMessage("");
  };

  /** 粘贴即解析：拼接出即将落入输入框的完整文本，命中有效链接特征立即请求。 */
  const handleUrlPaste = (event: ClipboardEvent<HTMLInputElement>): void => {
    const pasted = event.clipboardData.getData("text");
    const nextText = applyPastedText(
      url,
      pasted,
      event.currentTarget.selectionStart,
      event.currentTarget.selectionEnd,
    );
    const trimmed = nextText.trim();
    if (!looksLikeResolvableUrl(trimmed)) return;
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    resolveReqIdRef.current += 1;
    resolvingUrlRef.current = "";
    lastResolvedUrlRef.current = "";
    lastAttemptedUrlRef.current = "";
    setResolving(false);
    setResolved(null);
    setError("");
    setMessage("");
    pasteTriggeredUrlRef.current = trimmed;
    void resolveUrl(trimmed);
  };

  const start = (): void => {
    void guard(async () => {
      const target = url.trim();
      if (!target) return t("dock.sources.needUrl");
      if (!resolved || target !== lastResolvedUrlRef.current) {
        return t(hasModeSteps ? "dock.sources.needResolveWithMode" : "dock.sources.needResolve");
      }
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
      return hasModeSteps
        ? t("capture.enqueue.doneWithMode", { mode: activeMode?.name || activeModeId })
        : t("dock.sources.started", { id: pickString(asRecord(raw.job), ["id"]) });
    });
  };

  const importLocal = (): void => {
    void guard(async () => {
      const picked = resolvePickedPaths(await callRawRpc("fs.pick", { kind: "files" }));
      if (!picked.length) return t("dock.sources.pickCanceled");
      const params: Record<string, unknown> = { paths: picked };
      if (activeModeId) params.mode_id = activeModeId;
      const raw = asRecord(await callRawRpc("import.local", params));
      const counts = {
        imported: asRows(raw.imported).length,
        skipped: asRows(raw.skipped).length,
        failed: asRows(raw.failed).length,
      };
      if (asRecord(raw.pipeline).started === true) {
        const modeName = activeMode?.name.trim() || t("capture.modeLabel.custom");
        return t("dock.sources.importedWithMode", { ...counts, mode: modeName });
      }
      return t("dock.sources.imported", counts);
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
              onChange={(event) => handleUrlChange(event.target.value)}
              onPaste={handleUrlPaste}
              onKeyDown={(event) => {
                if (event.key === "Enter" && url.trim() && !busy) parse();
              }}
            />
          </label>
          <div className="wb-dock-panel__row">
            <button type="button" className="wb-button wb-button--secondary" data-testid="panel-capture-parse" disabled={!url.trim() || busy || resolving} onClick={parse}>
              <Icon icon={Link2} size={14} />
              <span>{resolving ? t("capture.parsing") : t("dock.sources.parse")}</span>
            </button>
            <button type="button" className="wb-button wb-button--primary" data-testid="panel-capture-start" disabled={busy || resolving || !resolved} onClick={start}>
              <Icon icon={Download} size={14} />
              <span>{hasModeSteps ? t("capture.enqueueAndProcess") : t("dock.sources.start")}</span>
            </button>
            <button type="button" className="wb-button wb-button--ghost" data-testid="panel-capture-import" disabled={busy} onClick={importLocal}>
              <Icon icon={FolderOpen} size={14} />
              <span>{hasModeSteps ? t("capture.import.startAndProcess") : t("dock.sources.importLocal")}</span>
            </button>
          </div>
          {resolved ? (
            <p className="wb-dock-panel__note" data-testid="panel-capture-resolved">
              {t("dock.sources.resolved", { title: pickString(resolved, ["title"]), count: resolvedCount })}
            </p>
          ) : null}
          {resolving ? (
            <p className="wb-dock-panel__note" role="status" aria-live="polite" data-testid="panel-capture-resolving">
              {t("capture.parsing")}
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
