/**
 * pages/publish/PublishGateSection.tsx —— 发布门禁卡片（行动优先层级）。
 * ---------------------------------------------------------------------------
 * 卡片顺序：
 *   1. 未通过 / 待检查的门禁项（`publish-gates`）；
 *   2. 高对比度发布前确认动作卡（`publish-confirm-card` / `publish-confirm`），
 *      永远在折叠的「已通过 N 项」上方，避免新用户找不到解锁「发布」的勾选框；
 *   3. 已通过的门禁摘要抽屉（`publish-gates-passed-toggle` / `publish-gates-passed`），默认收起。
 */
import { useState, type ReactNode, type RefObject } from "react";
import { AlertCircle, Check, ChevronDown, ChevronRight, X, type LucideIcon } from "lucide-react";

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

/** 状态不只靠颜色：每种状态配一颗不同的 12px 图标，色盲用户也能分辨。 */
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

export function PublishGateSection({
  gates,
  confirmed,
  canPublish,
  onlyNeedsConfirm,
  confirmAttention = false,
  gatesAttention = false,
  onConfirmedChange,
  confirmCardRef,
  confirmInputRef,
  gatesListRef,
}: PublishGateSectionProps): ReactNode {
  /** 门禁「已通过」项默认折叠；异常与行动项永远直接展开。 */
  const [passedOpen, setPassedOpen] = useState<boolean>(false);
  const failedGates = gates.gates.filter((gate) => gate.status !== "ok");
  const passedGates = gates.gates.filter((gate) => gate.status === "ok");
  const confirmCardState = resolveConfirmCardState({ confirmed, canPublish, onlyNeedsConfirm });

  const renderGate = (gate: PublishGate): ReactNode => {
    const confirmOnly = isContentGateOnlyWaitingConfirm(gate, confirmed);
    return (
      <li
        key={gate.id}
        className="wb-gate"
        data-status={gate.status}
        data-confirm-only={confirmOnly ? "true" : undefined}
      >
        <div className="wb-gate__head">
          <span className="wb-gate__label">{publishGateLabel(gate)}</span>
          <span
            className="wb-gate__status"
            data-tone={gate.status === "ok" ? "ok" : gate.status === "blocked" ? "danger" : "warn"}
          >
            <Icon icon={gateStatusIcon(gate.status)} size={12} />
            {gateStatusLabel(gate.status)}
          </span>
        </div>
        {gate.reason &&
        !confirmOnly &&
        (gate.items.length === 0 ||
          (gate.status !== "ok" && !gate.items.some((row) => row.ok === false))) ? (
          <div className="wb-gate__reason">{formatPublishDurationText(gate.reason)}</div>
        ) : null}
        <ul className="wb-gate__items">
          {gate.items.map((item, index) => {
            const isPendingConfirm = !item.ok && isConfirmGateItem(gate, item);
            const itemIcon = item.ok ? Check : isPendingConfirm ? AlertCircle : X;
            return (
              <li
                key={String(index)}
                data-ok={item.ok ? "true" : "false"}
                data-pending={isPendingConfirm ? "true" : undefined}
              >
                <span className="wb-gate__mark" aria-hidden="true">
                  <Icon icon={itemIcon} size={12} />
                </span>
                {formatPublishDurationText(pickString(item, ["text"]))}
              </li>
            );
          })}
        </ul>
      </li>
    );
  };

  return (
    <PageSection title={t("publish.checklist.title")} testId="publish-checklist-section">
      <ul
        ref={gatesListRef}
        className="wb-gate-list"
        data-testid="publish-gates"
        data-attention={gatesAttention ? "true" : undefined}
      >
        {failedGates.map(renderGate)}
        {gates.gates.length === 0 ? <li className="wb-page__empty-inline">{t("publish.checklist.empty")}</li> : null}
      </ul>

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
        <span className="wb-publish-confirm-card__body">
          <span className="wb-publish-confirm-card__title">{t("publish.confirm")}</span>
          <span className="wb-publish-confirm-card__hint" data-testid="publish-confirm-hint">
            {confirmCardHint(confirmCardState)}
          </span>
        </span>
      </label>

      {passedGates.length > 0 ? (
        <div className="wb-gate-passed" data-open={passedOpen ? "true" : "false"}>
          <button
            type="button"
            className="wb-gate-passed__summary"
            aria-expanded={passedOpen}
            data-testid="publish-gates-passed-toggle"
            onClick={() => setPassedOpen((open) => !open)}
          >
            <span>
              {failedGates.length === 0
                ? t("publish.gates.allPassed", { count: passedGates.length })
                : t("publish.gates.passed", { count: passedGates.length })}
            </span>
            {passedOpen ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
          </button>
          {passedOpen ? (
            <ul className="wb-gate-list" data-testid="publish-gates-passed">
              {passedGates.map(renderGate)}
            </ul>
          ) : null}
        </div>
      ) : null}
    </PageSection>
  );
}
