/**
 * CaptureModeBar.tsx —— 采集页的两条「共用配置带」：处理模式 + 输出目录。
 * ---------------------------------------------------------------------------
 * 从 `CapturePage.tsx` 抽出来的（原先这两段直接长在页面里，页面因此涨到一千多行）。
 * 抽出的边界刻意选在「纯展示 + 回调」这一层：
 *   - 组件不持有任何状态，也不发 RPC；
 *   - 模式切换、打开配置器、选目录、恢复默认全部由页面传回调进来。
 *
 * 这样切 Tab 不丢状态这件事仍然只由页面持有（两条入口共用同一份 state），
 * 组件本身无状态也就不会在切 Tab 时被重置。
 */
import type { ReactNode } from "react";
import { FolderOpen, HelpCircle, Plus, Settings2 } from "lucide-react";

import { Icon } from "../../components/ui/Icon";
import { Select } from "../../components/ui/Select";
import { t } from "../../i18n";
import { PageSection } from "../business-shared";
import type { TaskModeMode } from "../../../shared/ipc-contract";
import { localizeTaskModeName } from "../../i18n/catalog-labels";

export interface CaptureModeBarProps {
  /** 输出目录那一行（CaptureOutDirBar）插在这里：两张卡并成一张「采集设置」。 */
  children?: ReactNode;
  modes: TaskModeMode[];
  modeId: string;
  modesLoading: boolean;
  modeError: string;
  modeDirty: boolean;
  /** 步骤摘要（页面用纯函数算好的那句）。 */
  summary: string;
  onSelectMode: (id: string) => void;
  onConfigure: () => void;
  onCreateMode: () => void;
  onReload: () => void;
}

export function CaptureModeBar(props: CaptureModeBarProps): ReactNode {
  const { modes, modeId, modesLoading, modeError, modeDirty, summary } = props;
  return (
    <PageSection title={t("capture.settings.title")} testId="capture-settings-section">
      <div className="wb-capture-settings">
      <div className="wb-capture-settings__row" data-testid="capture-mode-section">
        <span className="wb-field__label">
          {t("capture.mode.label")}
          {/* 「一个模块都不选时只把源视频入库」这句话原来常驻在控件右侧，占一整行宽度；
              收成标题旁一颗 ? 悬停说明。 */}
          <span
            className="wb-page__section-info"
            role="img"
            aria-label={t("capture.mode.summary.empty")}
            title={t("capture.mode.summary.empty")}
          >
            <Icon icon={HelpCircle} size={13} />
          </span>
        </span>
        <span className="wb-capture-settings__control">
          <Select
            value={modeId}
            onValueChange={props.onSelectMode}
            options={modes.map((mode) => ({
              value: String(mode.id ?? ""),
              label: localizeTaskModeName(mode, String(mode.name || mode.id || "")) + (mode.builtin ? t("capture.mode.builtin") : ""),
            }))}
            placeholder={
              modesLoading
                ? t("capture.mode.loading")
                : modes.length
                  ? t("common.selectPlaceholder")
                  : modeError
                    ? t("capture.mode.loadFailed")
                    : t("capture.mode.empty")
            }
            disabled={modesLoading || modes.length === 0}
            ariaLabel={t("capture.mode.label")}
            triggerTestId="capture-mode-select"
          />
        <button
          type="button"
          className="wb-button wb-button--secondary"
          data-testid="capture-mode-configure"
          disabled={modes.length === 0}
          onClick={props.onConfigure}
        >
          <Icon icon={Settings2} size={15} />
          <span>{t("capture.mode.configure")}</span>
        </button>
        <button
          type="button"
          className="wb-button wb-button--secondary"
          data-testid="capture-mode-create"
          disabled={modesLoading || modes.length === 0}
          onClick={props.onCreateMode}
        >
          <Icon icon={Plus} size={15} />
          <span>{t("capture.mode.create")}</span>
        </button>
        <span className="wb-capture-mode__summary" data-testid="capture-mode-summary">
          {summary}
        </span>
        {modeDirty ? (
          <span className="wb-status-pill" data-tone="warn">
            {t("capture.mode.dirty")}
          </span>
        ) : null}
        {modeError ? (
          <button
            type="button"
            className="wb-button wb-button--ghost"
            data-testid="capture-mode-retry"
            onClick={props.onReload}
          >
            {modeError + t("capture.mode.retry")}
          </button>
        ) : null}
        </span>
      </div>
      {props.children}
      </div>
    </PageSection>
  );
}

export interface CaptureOutDirBarProps {
  outDir: string;
  busy: boolean;
  onPick: () => void;
  onReset: () => void;
}

export function CaptureOutDirBar(props: CaptureOutDirBarProps): ReactNode {
  const { outDir, busy } = props;
  return (
    <div className="wb-capture-settings__row" data-testid="capture-outdir-section">
      <span className="wb-field__label">{t("capture.outDir.label")}</span>
      <span className="wb-capture-settings__control">
        <input
          className="wb-input"
          data-testid="capture-outdir"
          readOnly
          value={outDir}
          title={outDir ? outDir + " — " + t("capture.outDir.hint") : t("capture.outDir.hint")}
          placeholder={t("capture.outDir.placeholder")}
        />
        <button
          type="button"
          className="wb-button wb-button--secondary"
          data-testid="capture-outdir-pick"
          disabled={busy}
          onClick={props.onPick}
        >
          <Icon icon={FolderOpen} size={15} />
          <span>{t("capture.outDir.pick")}</span>
        </button>
        <button
          type="button"
          className="wb-button wb-button--secondary"
          data-testid="capture-outdir-reset"
          disabled={!outDir}
          onClick={props.onReset}
        >
          <span>{t("capture.outDir.reset")}</span>
        </button>
      </span>
    </div>
  );
}
