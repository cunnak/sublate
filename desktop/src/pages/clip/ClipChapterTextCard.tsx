/**
 * pages/clip/ClipChapterTextCard.tsx —— 「封面与文案」Tab 里的 B 站章节空降简介卡片（Q6）。
 * ---------------------------------------------------------------------------
 * 后端 `clip.chapters.text` 是同步只读：不导出、不落盘、不改库，三种范围各算各的时间轴。
 * 前端只负责选范围、把 `text` 摆进一个等宽可读文本框、给「一键复制」。
 *
 * 范围切换用 `.wb-segmented`（与总结台 / 采集台同一套），不新造控件。
 * 「已勾选合并」在勾选为 0 时禁用；「当前大章」在没有选中候选时禁用——
 * 后端对空 `candidate_id` 会**静默回落到全片**，与其给一份看着像「当前大章」
 * 的全片数据，不如不让点。
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { RefreshCw } from "lucide-react";

import { Icon } from "../../components/ui/Icon";
import { useRefreshSpin } from "../../components/ui/useRefreshSpin";
import { t, type I18nKey } from "../../i18n";
import { resolveUnknownError } from "../../i18n/error-message";
import { copyTextToClipboard } from "../../system/os-actions";
import { callRawRpc } from "../../system/rpc";
import { asRecord, PageSection } from "../business-shared";
import { BILIBILI_CHAPTER_MAX_COUNT, toClipChaptersText, type ClipChaptersText } from "./clip-logic";

type Scope = "project" | "candidate" | "merged";

const SCOPES: Array<{ value: Scope; labelKey: I18nKey }> = [
  { value: "project", labelKey: "clip.chapters.scope.project" },
  { value: "candidate", labelKey: "clip.chapters.scope.candidate" },
  { value: "merged", labelKey: "clip.chapters.scope.merged" },
];

/** 「已复制」反馈停留多久；天天点的操作即时响应，反馈别拖太久。 */
const COPIED_FLASH_MS = 1600;

export interface ClipChapterTextCardProps {
  projectId: string;
  /** 当前选中的候选；空串 = 没有选中。 */
  candidateId: string;
  /** 多选勾选清单；长度 0 时「已勾选合并」不可用。 */
  checkedIds: readonly string[];
  onError: (message: string) => void;
  onCompacted?: (info: {
    scope: Scope;
    deletedIds: string[];
    survivorCandidateId: string;
    survivorCandidateIds: string[];
  }) => void;
}

export function ClipChapterTextCard({
  projectId,
  candidateId,
  checkedIds,
  onError,
  onCompacted,
}: ClipChapterTextCardProps): ReactNode {
  const [scope, setScopeState] = useState<Scope>("project");
  const setScope = (next: Scope): void => {
    setCompactNote("");
    setScopeState(next);
  };
  const [data, setData] = useState<ClipChaptersText | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [failed, setFailed] = useState<string>("");
  const [copied, setCopied] = useState<boolean>(false);
  const [compactBusy, setCompactBusy] = useState<boolean>(false);
  const [compactNote, setCompactNote] = useState<string>("");
  const preserveCompactNoteRef = useRef<boolean>(false);
  const loadSeqRef = useRef<number>(0);
  const projectIdRef = useRef<string>(projectId);
  projectIdRef.current = projectId;
  const scopeRef = useRef<Scope>(scope);
  scopeRef.current = scope;
  const copiedTimerRef = useRef<number | null>(null);
  const refreshSpin = useRefreshSpin();
  const [clipTick, setClipTick] = useState<number>(0);

  useEffect(() => {
    const bridge = window.wbDesktop;
    if (!bridge || typeof bridge.onEvent !== "function") return undefined;
    const off = bridge.onEvent((event) => {
      if (event.name !== "clip.updated") return;
      const pid = String(asRecord(event.payload).project_id ?? "");
      if (pid && pid === projectId) setClipTick((value) => value + 1);
    });
    return typeof off === "function" ? off : undefined;
  }, [projectId]);

  const mergedAvailable = checkedIds.length > 0;
  const candidateAvailable = Boolean(candidateId);

  /** 范围变得不可用就退回全片：留着「当前大章」会静默拿到全片数据。 */
  useEffect(() => {
    if (scope === "merged" && !mergedAvailable) setScope("project");
    else if (scope === "candidate" && !candidateAvailable) setScope("project");
  }, [scope, mergedAvailable, candidateAvailable]);

  useEffect(() => () => {
    if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
  }, []);

  const load = useCallback(async (
    overrideCandidateId?: string,
    overrideCheckedIds?: readonly string[],
  ): Promise<void> => {
    const seq = ++loadSeqRef.current;
    const ownerProjectId = projectIdRef.current;
    if (!projectId) {
      setData(null);
      setFailed("");
      setLoading(false);
      return;
    }
    const targetScope = scopeRef.current;
    setLoading(true);
    try {
      const params: Record<string, unknown> = { project_id: projectId };
      const effCandidateId = overrideCandidateId ?? candidateId;
      const effCheckedIds = overrideCheckedIds ?? checkedIds;
      if (targetScope === "merged") params.candidate_ids = [...effCheckedIds];
      else if (targetScope === "candidate") params.candidate_id = effCandidateId;
      const nextData = toClipChaptersText(asRecord(await callRawRpc("clip.chapters.text", params)));
      if (seq !== loadSeqRef.current || ownerProjectId !== projectIdRef.current) return;
      setData(nextData);
      setFailed("");
    } catch (caught: unknown) {
      if (seq !== loadSeqRef.current || ownerProjectId !== projectIdRef.current) return;
      setData(null);
      setFailed(resolveUnknownError(caught));
    } finally {
      if (seq === loadSeqRef.current && ownerProjectId === projectIdRef.current) setLoading(false);
    }
  }, [projectId, candidateId, checkedIds, scope, clipTick]);

  useEffect(() => { void load(); }, [load]);

  useEffect(() => {
    if (preserveCompactNoteRef.current) {
      preserveCompactNoteRef.current = false;
      return;
    }
    setCompactNote("");
  }, [projectId, candidateId, scope]);

  /**
   * 成功只在按钮自身给反馈（「已复制」），不推顶部提示条：那条会把整个三栏工作区
   * 下推 43px，而且换到别的 Tab 还挂在那儿。失败才走 onError，因为那时按钮上没东西可看。
   */
  const compactChapters = useCallback((): void => {
    if (compactBusy || !projectId) return;
    const ownerProjectId = projectIdRef.current;
    void (async () => {
      setCompactBusy(true);
      try {
        const params: Record<string, unknown> = { project_id: projectId };
        if (scope === "merged") params.candidate_ids = [...checkedIds];
        else if (scope === "candidate") params.candidate_id = candidateId;
        const raw = asRecord(await callRawRpc("clip.chapters.compact", params));
        if (projectIdRef.current !== ownerProjectId) return;
        const mergedPairs = Number(raw.merged_pairs ?? 0);
        const remainingOver = Number(raw.remaining_over_limit ?? 0);
        const deletedIds = Array.isArray(raw.deleted_ids) ? raw.deleted_ids.map(String) : [];
        const survivorCandidateId = String(raw.survivor_candidate_id ?? "");
        const survivorCandidateIds = Array.isArray(raw.survivor_candidate_ids)
          ? raw.survivor_candidate_ids.map(String)
          : [];
        const nextCandidateId = scope === "candidate" && survivorCandidateId
          ? survivorCandidateId
          : candidateId;
        if (scope === "candidate" && nextCandidateId !== candidateId) {
          preserveCompactNoteRef.current = true;
        }
        if (scopeRef.current === scope) onCompacted?.({ scope, deletedIds, survivorCandidateId, survivorCandidateIds });
        const nextCheckedIds = scope === "merged"
          ? (survivorCandidateIds.length > 0
              ? survivorCandidateIds
              : checkedIds.filter((id) => !deletedIds.includes(id)))
          : checkedIds;
        if (scopeRef.current === scope) await load(nextCandidateId, nextCheckedIds);
        setCompactNote(
          remainingOver > 0
            ? t("clip.chapters.compactPartial", { merged: mergedPairs, remaining: remainingOver })
            : t("clip.chapters.compactDone", { merged: mergedPairs })
        );
      } catch (caught: unknown) {
        if (projectIdRef.current !== ownerProjectId) return;
        onError(resolveUnknownError(caught));
      } finally {
        setCompactBusy(false);
      }
    })();
  }, [compactBusy, projectId, scope, checkedIds, candidateId, load, onError, onCompacted]);

  const copy = useCallback((): void => {
    const text = data?.text ?? "";
    if (!text) return;
    void (async () => {
      const result = await copyTextToClipboard(text);
      if (result.status !== "ok") {
        onError(t("clip.chapters.copyFailed", {
          message: result.status === "failed" ? result.message : result.status,
        }));
        return;
      }
      setCopied(true);
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = window.setTimeout(() => {
        setCopied(false);
        copiedTimerRef.current = null;
      }, COPIED_FLASH_MS);
    })();
  }, [data, onError]);

  const rows = data?.rows ?? [];
  const text = data?.text ?? "";
  const truncatedCount = data?.truncatedCount ?? 0;
  const shortGapCount = data?.shortGapCount ?? 0;
  const overLimitCount = data?.overLimitCount ?? 0;
  const maxCount = data?.maxCount ?? BILIBILI_CHAPTER_MAX_COUNT;
  // 按窄栏等宽字符折行估算可见行数：中文宽字符记 2 列、ASCII 记 1 列，单行约容 30 列；
  // 上限 5 行保住 1280×800 发布 Tab 底部按钮不溢出，避免 2 章折成 4 行时末行露半截。
  const visualRows = text
    ? text.split("\n").reduce((total, line) => {
        let cols = 0;
        for (const ch of line) cols += ch.charCodeAt(0) > 0x7f ? 2 : 1;
        return total + Math.max(1, Math.ceil(cols / 30));
      }, 0)
    : rows.length;
  const textareaRows = Math.min(5, Math.max(3, visualRows));

  return (
    <PageSection title={t("clip.chapters.title")} info={t("clip.chapters.hint")} testId="clip-chapters-section">
      <div className="wb-clip-stack">
        <div className="wb-segmented" role="group" aria-label={t("clip.chapters.title")} data-testid="clip-chapters-scope">
          {SCOPES.map((item) => (
            <button
              key={item.value}
              type="button"
              aria-pressed={scope === item.value}
              className="wb-segmented__item"
              data-testid={"clip-chapters-scope-" + item.value}
              disabled={
                (item.value === "merged" && !mergedAvailable)
                || (item.value === "candidate" && !candidateAvailable)
              }
              onClick={() => setScope(item.value)}
            >
              {t(item.labelKey)}
            </button>
          ))}
        </div>

        {loading ? <p className="wb-clip-hint" data-testid="clip-chapters-loading">{t("clip.chapters.loading")}</p> : null}
        {failed ? (
          <p className="wb-clip-hint" data-testid="clip-chapters-error">
            {t("clip.chapters.failed", { message: failed })}
          </p>
        ) : null}

        {!loading && !failed && rows.length === 0 ? (
          <p className="wb-clip-hint" data-testid="clip-chapters-empty">{t("clip.chapters.empty")}</p>
        ) : null}

        {rows.length > 0 ? (
          <textarea
            className="wb-input wb-clip-chapters__text"
            data-testid="clip-chapters-text"
            readOnly
            rows={textareaRows}
            value={text}
          />
        ) : null}

        {truncatedCount > 0 ? (
          <p className="wb-clip-chapters__warn" data-testid="clip-chapters-truncated-warn">
            {t("clip.chapters.truncatedHint", { count: truncatedCount })}
          </p>
        ) : null}
        {shortGapCount > 0 ? (
          <p className="wb-clip-chapters__warn" data-testid="clip-chapters-gap-warn">
            {t("clip.chapters.shortGapHint", { count: shortGapCount })}
          </p>
        ) : null}
        {overLimitCount > 0 ? (
          <>
            <p className="wb-clip-chapters__warn" data-testid="clip-chapters-overlimit-warn">
              {t("clip.chapters.overLimitWarn", { current: rows.length, max: maxCount, over: overLimitCount })}
            </p>
            <div className="wb-clip-actions">
              <button
                type="button"
                className="wb-button wb-button--secondary"
                data-testid="clip-chapters-compact"
                disabled={compactBusy || !projectId || loading}
                onClick={compactChapters}
              >
                {compactBusy ? t("clip.chapters.compacting") : t("clip.chapters.compact", { max: maxCount })}
              </button>
            </div>
          </>
        ) : null}
        {compactNote ? (
          <p className="wb-clip-hint" data-testid="clip-chapters-compact-note">{compactNote}</p>
        ) : null}

        <div className="wb-clip-actions">
          <button
            type="button"
            className="wb-button wb-button--secondary"
            data-testid="clip-chapters-copy"
            disabled={!text}
            onClick={copy}
          >
            {copied ? t("clip.chapters.copiedShort") : t("clip.chapters.copy")}
          </button>
          <button
            type="button"
            className="wb-button wb-button--ghost"
            data-testid="clip-chapters-refresh"
            disabled={!projectId || loading}
            onClick={() => refreshSpin.trigger(() => { void load(); })}
          >
            <Icon icon={RefreshCw} size={14} className={refreshSpin.spinClassName} />
            <span>{t("clip.chapters.refresh")}</span>
          </button>
          {rows.length > 0 ? (
            <span className="wb-clip-hint" data-testid="clip-chapters-count">
              {t("clip.chapters.count", { count: rows.length })}
            </span>
          ) : null}
        </div>
      </div>
    </PageSection>
  );
}
