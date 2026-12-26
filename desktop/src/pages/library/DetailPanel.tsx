/**
 * library/DetailPanel.tsx —— 项目详情（元信息 / 代理状态 / 素材清单）。
 * ---------------------------------------------------------------------------
 * 素材清单里 `asset.exists === false` 必须出红标「文件缺失」——那是后端逐文件
 * 探过的磁盘事实，不能只显示路径让人以为文件在。
 * 代理状态用 `library.proxy.state.*` 键，未知状态回落 none，绝不回显裸英文。
 */
import { Mic, Workflow } from "lucide-react";
import type { ReactNode } from "react";

import { normalizeDisplayPath, pathBasename, pathDirname } from "../../../shared/path-utils";
import { Icon } from "../../components/ui/Icon";
import { t } from "../../i18n";
import { asRecord, asRows, formatBytes, formatSeconds, pickNumber, pickString, tKey, type Obj } from "../business-shared";
import { stageLabel } from "../library-logic";
import { assetKindLabel } from "./asset-kind";

export interface DetailPanelProps {
  detail: Obj;
  proxy: Obj | null;
  onOpenStage: (stage: "subtitle" | "summary" | "clip") => void;
  onTranscribe: () => void;
  onRunMode: () => void;
  onSetActive: () => void;
}

/**
 * 详情面板里的路径只留末两级（父目录 / 文件名）。
 * 完整路径靠原生 title 悬停看：详情面板里路径的用处是「这是哪个文件夹」，
 * 把 C:\Users\...\project\assets 全摊开只会把右栏挤成一条竖排的省略号。
 */
function tailPath(raw: string): string {
  const full = normalizeDisplayPath(raw);
  const base = pathBasename(full);
  const parent = pathBasename(pathDirname(full));
  if (!base) return full;
  return parent ? parent + "/" + base : base;
}

/** 后端 proxy.status_payload 只产出这五种状态；其它一律按 none，绝不回显裸英文。 */
const PROXY_STATES = new Set(["none", "queued", "building", "ready", "error"]);

export function DetailPanel({ detail, proxy, onOpenStage, onTranscribe, onRunMode, onSetActive }: DetailPanelProps): ReactNode {
  const assets = asRows(detail.assets);
  const transcript = asRecord(detail.transcript);
  const proxyData: Obj = proxy ?? {};
  const rawStatus = pickString(proxyData, ["status"]);
  const stateKey = "library.proxy.state." + (PROXY_STATES.has(rawStatus) ? rawStatus : "none");
  const progress = pickNumber(proxyData, ["progress"]);
  return (
    <div className="wb-detail" data-testid="library-detail">
      {/* 内部 ID 没有人读得懂：整行不渲染，只挂在标题的悬停提示上。 */}
      <div className="wb-detail__title" title={pickString(detail, ["id"])}>{pickString(detail, ["title"]) || "—"}</div>
      <dl className="wb-detail__grid">
        {/* 本地导入的项目没有 UP 主：一行「UP 主 —」不携带任何信息，整行不渲染。 */}
        {pickString(detail, ["up_name"]) ? (
          <>
            <dt>{t("library.detail.up")}</dt>
            <dd>{pickString(detail, ["up_name"])}</dd>
          </>
        ) : null}
        <dt>{t("library.detail.stage")}</dt>
        <dd>{tKey(stageLabel(pickString(detail, ["stage"])))}</dd>
        <dt>{t("library.detail.duration")}</dt>
        <dd className="wb-mono">{formatSeconds(pickNumber(detail, ["duration_sec"]))}</dd>
        <dt>{t("library.detail.path")}</dt>
        <dd className="wb-mono" title={pickString(detail, ["root_dir", "path"])}>
          {pickString(detail, ["root_dir", "path"]) ? tailPath(pickString(detail, ["root_dir", "path"])) : "—"}
        </dd>
        <dt>{t("library.detail.transcript")}</dt>
        <dd>
          {Object.keys(transcript).length > 0
            ? t("library.detail.transcriptSegments", {
                count: pickNumber(transcript, ["segments"]) ?? 0,
                language: pickString(transcript, ["language"]) || "—",
              })
            : t("library.detail.noTranscript")}
        </dd>
        <dt>{t("library.proxy.statusLabel")}</dt>
        <dd data-testid="library-proxy-status">
          {tKey(stateKey)}
          {progress ? " · " + String(progress) + "%" : ""}
        </dd>
      </dl>
      <div className="wb-detail__actions">
        <button type="button" className="wb-button wb-button--secondary" onClick={onSetActive} data-testid="library-set-active">
          {t("library.setActive")}
        </button>
        <button type="button" className="wb-button wb-button--secondary" onClick={onTranscribe} data-testid="library-transcribe-detail">
          <Icon icon={Mic} size={15} />
          <span>{t("library.transcribe")}</span>
        </button>
        <button type="button" className="wb-button wb-button--secondary" onClick={onRunMode} data-testid="library-run-mode-detail">
          <Icon icon={Workflow} size={15} />
          <span>{t("library.runMode")}</span>
        </button>
        {/* 三个跳转是导航不是动作：幽灵键，和上面两颗真动作拉开层级。 */}
        <button type="button" className="wb-button wb-button--secondary" onClick={() => onOpenStage("subtitle")}>
          {t("library.open.subtitle")}
        </button>
        <button type="button" className="wb-button wb-button--secondary" onClick={() => onOpenStage("summary")}>
          {t("library.open.summary")}
        </button>
        <button type="button" className="wb-button wb-button--secondary" onClick={() => onOpenStage("clip")}>
          {t("library.open.clip")}
        </button>
      </div>
      <div className="wb-detail__subtitle">{t("library.detail.assets", { count: assets.length })}</div>
      <ul className="wb-asset-list">
        {assets.map((asset, index) => (
          <li
            key={pickString(asset, ["id"]) || String(index)}
            className="wb-asset-list__item wb-asset-list__item--kind"
          >
            <span className="wb-status-pill wb-asset-kind-pill" data-tone="muted" data-testid="library-asset-kind">
              {assetKindLabel(pickString(asset, ["kind"]))}
            </span>
            <span className="wb-mono" title={pickString(asset, ["path"])}>
              {pickString(asset, ["path"]) ? tailPath(pickString(asset, ["path"])) : "—"}
            </span>
            <span className="wb-mono">{formatBytes(pickNumber(asset, ["bytes"]))}</span>
            {asset.exists === false ? (
              <span className="wb-missing-badge" data-testid="library-asset-missing">
                {t("library.missing.badge.one", { count: 1 })}
              </span>
            ) : null}
          </li>
        ))}
        {assets.length === 0 ? <li className="wb-page__empty-inline">{t("library.detail.noAssets")}</li> : null}
      </ul>
    </div>
  );
}
