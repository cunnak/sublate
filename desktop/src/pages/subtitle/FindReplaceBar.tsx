/**
 * FindReplaceBar.tsx —— 字幕查找/替换条（Sublate Parity B2 · #9 F1）。
 * ---------------------------------------------------------------------------
 * 走后端既有语义编辑入口 subtitle.op 的 replace 分支：
 *   pattern / replacement / regex / case_sensitive / segment_ids
 * 前端只负责收集参数与展示命中数，替换规则（含正则与大小写）全在后端一处实现，
 * 不在渲染层再写一遍 —— 两份实现必然漂开。
 *
 * 范围二选一：全部 / 选中段。选「选中段」但没有勾选时按钮禁用，
 * 而不是悄悄退化成「全部替换」（那是不可撤销的破坏性差异）。
 */
import { useRef, useState, type ReactNode } from "react";
import { Replace } from "lucide-react";

import { Icon } from "../../components/ui/Icon";
import { t } from "../../i18n";
import { resolveUnknownError } from "../../i18n/error-message";
import { callRawRpc } from "../../system/rpc";
import { recordSubtitleSnapshotCommand, type SubtitleSnapshotRow } from "../../history/store";
import { asRecord, asRows, pickNumber } from "../business-shared";

export interface FindReplaceBarProps {
  projectId: string;
  selectedIds: string[];
  /**
   * 替换前的完整段表快照（已 serializeSegment）。历史面板要靠 before/after
   * 两侧才能撤销替换；后端虽然会把替换后的全表回给我们，但**替换前那一份
   * 只有调用方手里有**，所以必须由上层传进来。
   */
  beforeSegments: readonly SubtitleSnapshotRow[];
  disabled?: boolean;
  /** hits = 后端报告的替换命中数；0 也是合法结果（要如实告诉用户没命中）。 */
  onApplied: (hits: number) => void;
  onError: (message: string) => void;
  /** 执行替换前先 await 的前置动作（如先落盘未保存的字幕编辑）；抛错则中止替换并走 onError。 */
  beforeApply?: () => Promise<void>;
}

export function FindReplaceBar({
  projectId,
  selectedIds,
  beforeSegments,
  disabled = false,
  onApplied,
  onError,
  beforeApply,
}: FindReplaceBarProps): ReactNode {
  const [pattern, setPattern] = useState<string>("");
  const [replacement, setReplacement] = useState<string>("");
  const [regex, setRegex] = useState<boolean>(false);
  const [caseSensitive, setCaseSensitive] = useState<boolean>(false);
  const [onlySelected, setOnlySelected] = useState<boolean>(false);
  const [busy, setBusy] = useState<boolean>(false);
  const projectIdRef = useRef(projectId);
  projectIdRef.current = projectId;

  const blocked =
    disabled || !projectId || busy || !pattern.trim() || (onlySelected && !selectedIds.length);

  const apply = (): void => {
    if (blocked) return;
    const ownerProjectId = projectIdRef.current;
    setBusy(true);
    void (async () => {
      try {
        if (beforeApply) await beforeApply();
        if (projectIdRef.current !== ownerProjectId) return;
        const payload: Record<string, unknown> = {
          project_id: ownerProjectId,
          op: "replace",
          pattern,
          replacement,
          regex,
          case_sensitive: caseSensitive,
        };
        // 只在「选中段」时带 segment_ids：后端把缺省当全量，
        // 这里显式传空数组反而会把语义压成「一段都不替换」。
        if (onlySelected) payload.segment_ids = selectedIds;
        const raw = asRecord(await callRawRpc("subtitle.op", payload));
        if (projectIdRef.current !== ownerProjectId) return;
        const hits = pickNumber(raw, ["hits"]) ?? 0;
        // subtitle.op 会把替换后的完整段表放在 segments 里；替换前那份由上层传。
        // 只有真替换成功（hits > 0 且后端回了新表）才记历史，空命中不占撤销栈。
        const after = asRows(raw.segments);
        if (hits > 0 && after.length) {
          recordSubtitleSnapshotCommand({
            projectId: ownerProjectId,
            label: t("subtitle.history.replace"),
            summary: t("subtitle.history.summary", {
              before: beforeSegments.length,
              after: after.length,
            }),
            before: beforeSegments,
            after,
          });
        }
        onApplied(hits);
      } catch (caught) {
        if (projectIdRef.current !== ownerProjectId) return;
        onError(resolveUnknownError(caught));
      } finally {
        setBusy(false);
      }
    })();
  };

  return (
    <div className="wb-find-bar" data-testid="subtitle-find-bar">
      <input
        className="wb-input"
        value={pattern}
        placeholder={t("subtitle.find.placeholder")}
        aria-label={t("subtitle.find.placeholder")}
        onChange={(event) => setPattern(event.target.value)}
        data-testid="subtitle-find-pattern"
        autoFocus
      />
      <input
        className="wb-input"
        value={replacement}
        placeholder={t("subtitle.find.replacement")}
        aria-label={t("subtitle.find.replacement")}
        onChange={(event) => setReplacement(event.target.value)}
        data-testid="subtitle-find-replacement"
      />
      <label className="wb-check">
        <input
          type="checkbox"
          checked={regex}
          onChange={(event) => setRegex(event.target.checked)}
          data-testid="subtitle-find-regex"
        />
        <span>{t("subtitle.find.regex")}</span>
      </label>
      <label className="wb-check">
        <input
          type="checkbox"
          checked={caseSensitive}
          onChange={(event) => setCaseSensitive(event.target.checked)}
          data-testid="subtitle-find-case"
        />
        <span>{t("subtitle.find.case")}</span>
      </label>
      <label className="wb-check">
        <input
          type="checkbox"
          checked={onlySelected}
          onChange={(event) => setOnlySelected(event.target.checked)}
          data-testid="subtitle-find-scope"
        />
        <span>{t("subtitle.find.scopeSelected", { count: selectedIds.length })}</span>
      </label>
      <button
        type="button"
        className="wb-button wb-button--secondary"
        disabled={blocked}
        onClick={apply}
        data-testid="subtitle-find-apply"
      >
        <Icon icon={Replace} size={15} />
        <span>{t("subtitle.find.apply")}</span>
      </button>
    </div>
  );
}
