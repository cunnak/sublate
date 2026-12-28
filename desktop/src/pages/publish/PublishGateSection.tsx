/**
 * pages/publish/PublishGateSection.tsx —— 发布门禁卡片（统一 4 项计数 + 全宽主 CTA）。
 * ---------------------------------------------------------------------------
 * - 标题栏右侧显示统一进度（`done/total 已通过`，把人工确认纳入总计数，消除
 *   「3 行全绿却禁用按钮」的语义矛盾）+ 低干扰「查看明细」切换；
 * - 上半区：未通过真实阻塞（展开）+ 已通过自动检查（紧凑稳态，不复述顶部字数，勾选不跳变）；
 * - 下半区（推底对齐左栏）：高对比度人工确认卡 + 全页唯一的全宽主「发布」按钮（`publish-submit`）。
 */
import { useState, type ReactNode, type RefObject } from "react";
import { AlertCircle, Check, ChevronDown, ChevronRight, Send, X, type LucideIcon } from "lucide-react";

import { Icon } from "../../components/ui/Icon";
import { t } from "../../i18n";
import { PageSection, pickString } from "../business-shared";
import { isConfirmGateItem, isContentGateOnlyWaitingConfirm, resolveConfirmCardState, type ConfirmCardState } from "./gate-logic";
import { formatPublishDurationText, publishGateLabel } from "./overview";
import type { PublishGate, PublishGates } from "./types";

export interface PublishGateSectionProps {
  gates: PublishGates;
  confirmed: boolean;
  canPublish: boolean;
  onlyNeedsConfirm: boolean;
  dirty?: boolean;
  onPublish?: () => void;
  confirmAttention?: boolean;
  gatesAttention?: boolean;
  onConfirmedChange: (checked: boolean) => void;
  confirmCardRef?: RefObject<HTMLLabelElement | null>;
  confirmInputRef?: RefObject<HTMLInputElement | null>;
  gatesListRef?: RefObject<HTMLUListElement | null>;
}

function gateStatusLabel(status: string): string {
  if (status === "ok") return t("publish.gate.ok");
  if (status === "blocked") return t("publish.gate.blocked");
  if (status === "todo") return t("publish.gate.todo");
  return status || "-";
}

function gateStatusIcon(status: string): LucideIcon {
  if (status === "ok") return Check;
  if (status === "blocked") return X;
  return AlertCircle;
}

function confirmCardHint(state: ConfirmCardState): string {
  if (state === "highlight") return t("publish.confirm.hint.highlight");
  if (state === "ready") return t("publish.confirm.hint.ready");
  if (state === "checked-blocked") return t("publish.confirm.hint.checkedBlocked");
  return t("publish.confirm.hint.pending");
}

function summarizeAutoGate(gate: PublishGate): string {
  if (gate.id === "content") return t("publish.gate.contentSummaryOk");
  const parts = gate.items
    .filter((item) => !isConfirmGateItem(gate, item))
    .map((item) => formatPublishDurationText(pickString(item, ["text"])))
    .filter(Boolean);
  return parts.join(" · ");
}

export function PublishGateSection({
  gates,
  confirmed,
  canPublish,
  onlyNeedsConfirm,
  dirty = false,
  onPublish,
  confirmAttention = false,
  gatesAttention = false,
  onConfirmedChange,
  confirmCardRef,
  confirmInputRef,
  gatesListRef,
}: PublishGateSectionProps): ReactNode {
  /** 原始详细清单默认收起；上方紧凑摘要始终稳态不跳变。 */
  const [passedOpen, setPassedOpen] = useState<boolean>(false);

  const realFailedGates = gates.gates.filter(
    (gate) => gate.status !== "ok" && !isContentGateOnlyWaitingConfirm(gate, confirmed),
  );
  const autoPassedGates = gates.gates.filter(
    (gate) => gate.status === "ok" || isContentGateOnlyWaitingConfirm(gate, confirmed),
  );
  const passedGates = gates.gates.filter((gate) => gate.status === "ok");
  const confirmCardState = resolveConfirmCardState({ confirmed, canPublish, onlyNeedsConfirm });

  // 统一把「自动检查组 + 1 项人工确认」计入总进度（如 3/4 -> 4/4），消除「全绿却禁用」的认知冲突。
  const totalChecks = gates.gates.length + (gates.gates.length > 0 ? 1 : 0);
  const doneChecks = autoPassedGates.length + (confirmed && gates.gates.length > 0 ? 1 : 0);
  const progressTone = totalChecks > 0 && doneChecks === totalChecks ? "ok" : realFailedGates.length > 0 ? "danger" : "warn";

  const renderFailedGate = (gate: PublishGate): ReactNode => {
    const visibleItems = gate.items.filter((item) => !isConfirmGateItem(gate, item));
    return (
      <li key={gate.id} className="wb-gate wb-gate--failed" data-status={gate.status}>
        <div className="wb-gate__head">
          <span className="wb-gate__label">{publishGateLabel(gate)}</span>
          <span
            className="wb-gate__status"
            data-tone={gate.status === "blocked" ? "danger" : "warn"}
          >
            <Icon icon={gateStatusIcon(gate.status)} size={12} />
            {gateStatusLabel(gate.status)}
          </span>
        </div>
        {gate.reason && (visibleItems.length === 0 || !visibleItems.some((row) => row.ok === false)) ? (
          <div className="wb-gate__reason">{formatPublishDurationText(gate.reason)}</div>
        ) : null}
        {visibleItems.length > 0 ? (
          <ul className="wb-gate__items">
            {visibleItems.map((item, index) => (
              <li key={String(index)} data-ok={item.ok ? "true" : "false"}>
                <span className="wb-gate__mark" aria-hidden="true">
                  <Icon icon={item.ok ? Check : X} size={12} />
                </span>
                {formatPublishDurationText(pickString(item, ["text"]))}
              </li>
            ))}
          </ul>
        ) : null}
      </li>
    );
  };

  const renderAutoSummaryRow = (gate: PublishGate): ReactNode => {
    const detail = summarizeAutoGate(gate);
    return (
      <li key={gate.id} className="wb-gate-summary-row" data-status="ok">
        <span className="wb-gate-summary-row__mark" aria-hidden="true">
          <Icon icon={Check} size={13} />
        </span>
        <span className="wb-gate-summary-row__label">{publishGateLabel(gate)}</span>
        {detail ? (
          <span className="wb-gate-summary-row__detail" title={detail}>
            {detail}
          </span>
        ) : null}
      </li>
    );
  };

  const renderDetailGate = (gate: PublishGate): ReactNode => (
    <li key={gate.id} className="wb-gate" data-status={gate.status}>
      <div className="wb-gate__head">
        <span className="wb-gate__label">{publishGateLabel(gate)}</span>
        <span className="wb-gate__status" data-tone="ok">
          <Icon icon={Check} size={12} />
          {t("publish.gate.ok")}
        </span>
      </div>
      <ul className="wb-gate__items">
        {gate.items
          .filter((item) => !isConfirmGateItem(gate, item))
          .map((item, index) => (
            <li key={String(index)} data-ok={item.ok ? "true" : "false"}>
              <span className="wb-gate__mark" aria-hidden="true">
                <Icon icon={item.ok ? Check : X} size={12} />
              </span>
              {formatPublishDurationText(pickString(item, ["text"]))}
            </li>
          ))}
      </ul>
    </li>
  );

  const headerActions = (
    <div className="wb-publish-gate-head-actions">
      {totalChecks > 0 ? (
        <span className="wb-publish-gate-progress" data-tone={progressTone} data-testid="publish-gate-progress">
          {t("publish.gates.progress", { done: doneChecks, total: totalChecks })}
        </span>
      ) : null}
      {passedGates.length > 0 ? (
        <button
          type="button"
          className="wb-gate-passed__summary"
          aria-expanded={passedOpen}
          data-testid="publish-gates-passed-toggle"
          onClick={() => setPassedOpen((open) => !open)}
        >
          <span>{t("publish.gates.details")}</span>
          {passedOpen ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
        </button>
      ) : null}
    </div>
  );

  const confirmBadgeTone = confirmCardState === "ready" ? "ok" : confirmCardState === "highlight" ? "warn" : "muted";
  const confirmBadgeText = confirmCardState === "ready"
    ? t("publish.gate.confirmed")
    : confirmed
      ? t("publish.gate.todo")
      : t("publish.gate.pendingConfirm");

  return (
    <PageSection
      title={t("publish.checklist.title")}
      actions={headerActions}
      className="wb-publish-gate-section"
      testId="publish-checklist-section"
    >
      <div className="wb-publish-gate-stack">
        <ul
          ref={gatesListRef}
          tabIndex={-1}
          className="wb-gate-list wb-gate-list--stable"
          data-testid="publish-gates"
          data-attention={gatesAttention ? "true" : undefined}
        >
          {realFailedGates.map(renderFailedGate)}
          {autoPassedGates.map(renderAutoSummaryRow)}
          {gates.gates.length === 0 ? <li className="wb-page__empty-inline">{t("publish.checklist.empty")}</li> : null}
          <li className="wb-gate-confirm-row">
            <label
              ref={confirmCardRef}
              className="wb-publish-confirm-card"
              data-state={confirmCardState}
              data-attention={confirmAttention ? "true" : undefined}
              data-testid="publish-confirm-card"
            >
              <input
                ref={confirmInputRef}
                type="checkbox"
                className="wb-publish-confirm-card__input"
                data-testid="publish-confirm"
                checked={confirmed}
                onChange={(event) => onConfirmedChange(event.target.checked)}
              />
              <span className="wb-publish-confirm-card__title">{t("publish.confirm")}</span>
              <span className="wb-publish-confirm-card__badge" data-tone={confirmBadgeTone}>
                {confirmBadgeText}
              </span>
            </label>
          </li>
        </ul>

        {passedGates.length > 0 ? (
          <>{passedOpen ? (
            <ul className="wb-gate-list wb-gate-list--details" data-testid="publish-gates-passed">
              {passedGates.map(renderDetailGate)}
            </ul>
          ) : null}</>
        ) : null}

        <div className="wb-publish-gate-footer">
          <span
            className="wb-publish-gate-footer__hint"
            data-state={confirmCardState}
            data-testid="publish-confirm-hint"
          >
            {confirmCardHint(confirmCardState)}
          </span>
          {onPublish ? (
            <button
              type="button"
              className="wb-button wb-button--primary wb-publish-gate-submit"
              data-testid="publish-submit"
              disabled={!canPublish}
              title={dirty ? t("publish.draft.dirtyBlock") : undefined}
              onClick={onPublish}
            >
              <Icon icon={Send} size={14} />
              <span>{t("publish.publish")}</span>
            </button>
          ) : null}
        </div>
      </div>
    </PageSection>
  );
}
