/**
 * merge/MergeHistory.tsx —— 合并历史表 + 成片回执 + 进度条。
 * ---------------------------------------------------------------------------
 * 打开成片目录只走 `merge.reveal_output({ merge_id })`：后端用它自己存下的
 * `output_path` 授权。表里显示的 `output_path` 在快速→精确降级后会带 `_precise`
 * 后缀，和磁盘名不一定同形，所以**显示用 output_path、打开用 merge_id**，
 * 绝不把 output_path 塞给 fs.reveal。
 */
import { FolderOpen } from "lucide-react";
import type { ReactNode } from "react";

import { t } from "../../i18n";
import { formatMergeTimestamp, type JobProgressText, type MergeHistoryRow } from "../merge-logic";
import { formatBytes } from "../business-shared";
import { statusLabel, tKey } from "./types";

function modeText(mode: string): string {
  const key = "merge.mode." + mode;
  const label = tKey(key);
  return label === key ? mode || "—" : label;
}

function bytesText(raw: string): string {
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? formatBytes(value) : "—";
}

export interface MergeHistoryProps {
  rows: MergeHistoryRow[];
  onReveal: (mergeId: string) => void;
}

export function MergeHistory({ rows, onReveal }: MergeHistoryProps): ReactNode {
  return (
    <table className="wb-table wb-history-table" data-testid="merge-history-table">
      <thead>
        <tr>
          <th>{t("merge.history.col.time")}</th>
          <th>{t("merge.history.col.name")}</th>
          <th>{t("merge.history.col.mode")}</th>
          <th>{t("merge.history.col.status")}</th>
          <th>{t("merge.history.col.size")}</th>
          <th>{t("merge.history.col.exists")}</th>
          <th className="wb-history-table__actions" scope="col" aria-label={t("merge.history.openDir")} />
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.id} data-testid="merge-history-row" data-merge-id={row.id}>
            <td className="tnum">{formatMergeTimestamp(row.createdAt) || "—"}</td>
            <td title={row.outputPath || row.name}>
              {row.name || row.outputPath || "—"}
              {row.fallbackUsed ? (
                <span className="wb-mode-reason" data-testid="merge-history-fallback">
                  {" "}
                  {t("merge.fallback.precise")}
                </span>
              ) : null}
            </td>
            <td>{modeText(row.mode)}</td>
            <td>{tKey(statusLabel(row.status))}</td>
            <td className="tnum">{bytesText(row.bytesText)}</td>
            <td>
              {row.exists ? (
                <span>{t("merge.history.exists")}</span>
              ) : (
                <span className="wb-missing-badge">{t("merge.history.missing")}</span>
              )}
            </td>
            <td className="wb-history-table__actions">
              <button
                type="button"
                className="wb-icon-btn"
                aria-label={t("merge.history.openDir")}
                title={t("merge.history.openDir")}
                data-testid="merge-history-reveal"
                onClick={() => onReveal(row.id)}
              >
                <FolderOpen size={13} />
              </button>
            </td>
          </tr>
        ))}
        {rows.length === 0 ? (
          <tr>
            <td colSpan={7} className="wb-page__empty-inline">
              {t("merge.history.empty")}
            </td>
          </tr>
        ) : null}
      </tbody>
    </table>
  );
}

export interface MergeOutputProps {
  outputPath: string;
  mergeId: string;
  fallbackUsed: boolean;
  exists: boolean;
  onReveal: (mergeId: string) => void;
}

/** 合并回执：成片路径 + 打开目录 + 降级提示。 */
export function MergeOutput({ outputPath, mergeId, fallbackUsed, exists, onReveal }: MergeOutputProps): ReactNode {
  return (
    <div className="wb-merge-done" data-testid="merge-output">
      <span className="wb-page__meta">{t("merge.output.dir")}</span>
      <span className="wb-merge-done__path" title={outputPath}>
        {outputPath || "—"}
      </span>
      <button
        type="button"
        className="wb-button wb-button--ghost"
        data-testid="merge-output-open"
        disabled={!mergeId}
        onClick={() => onReveal(mergeId)}
      >
        <FolderOpen size={13} /> {t("merge.output.open")}
      </button>
      {!exists ? <span className="wb-missing-badge">{t("merge.output.missing")}</span> : null}
      {fallbackUsed ? <span className="wb-mode-reason">{t("merge.fallback.precise")}</span> : null}
    </div>
  );
}

export interface MergeProgressProps {
  progress: JobProgressText;
  jobId: string;
}

/** 当前合并任务：阶段文案 + 百分比 + 进度条（失败时整条转红）。 */
export function MergeProgress({ progress, jobId }: MergeProgressProps): ReactNode {
  const percent = Math.max(0, Math.min(100, progress.percent));
  return (
    <div className="wb-progress-line" data-failed={progress.failed ? "true" : "false"} data-testid="merge-progress">
      <span className="tnum" title={jobId || undefined}>{t("merge.job")}</span>
      <span className="wb-progress-line__bar">
        <span className="wb-progress-line__fill" style={{ width: percent + "%" }} />
      </span>
      <span>{tKey(progress.stageText)}</span>
      <span className="tnum" data-testid="merge-progress-percent">
        {t("merge.progress.percent", { percent: progress.percent })}
      </span>
    </div>
  );
}
