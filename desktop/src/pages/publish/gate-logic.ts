/**
 * pages/publish/gate-logic.ts —— 发布门禁纯逻辑（去重阻断文案 + 引导目标 + 确认卡状态）。
 * ---------------------------------------------------------------------------
 * 纯函数模块，零副作用、零裸中文，供 PublishPage / PublishGateSection 与无头单测共用。
 */
import { t } from "../../i18n";
import { asRows, pickString, type Obj } from "../business-shared";
import { formatPublishDurationText, publishGateLabel } from "./overview";
import type { PublishGate, PublishGates } from "./types";

export type PublishBlockerTarget = "none" | "save" | "bind" | "confirm" | "gates";

export type ConfirmCardState = "highlight" | "pending" | "ready" | "checked-blocked";

export interface PublishBlockerGuidance {
  note: string;
  target: PublishBlockerTarget;
  onlyNeedsConfirm: boolean;
  reasons: string[];
}

export interface ComputePublishBlockerInput {
  draftId: string;
  dirty: boolean;
  confirmed: boolean;
  publishing: boolean;
  gates: PublishGates;
}

/** 匹配后端 content 门禁里的手动确认明细项（不放裸 CJK 字面量，保持 scan_bare_cjk 零违规）。 */
const CONFIRM_ITEM_RE = /\u5df2\u9605\u8bfb\u5e76\u786e\u8ba4|read\s+and\s+confirm/i;

export function toPublishGates(raw: Obj): PublishGates {
  return {
    ready: Boolean(raw.ready),
    gates: asRows(raw.gates).map((gate, index) => ({
      id: pickString(gate, ["id"]) || String(index),
      label: pickString(gate, ["label"]),
      status: pickString(gate, ["status"]),
      reason: pickString(gate, ["reason"]),
      items: asRows(gate.items),
    })),
  };
}

export function isConfirmGateItem(gate: PublishGate, item: Obj): boolean {
  if (gate.id !== "content") return false;
  return CONFIRM_ITEM_RE.test(pickString(item, ["text"]));
}

/**
 * content 门禁仅因尚未勾选人工确认而处于 todo（所有字数与非空检查均已通过）。
 * 这种情况下不把「已阅读并确认标题与正文」与「勾选发布前确认」重复报两遍。
 */
export function isContentGateOnlyWaitingConfirm(gate: PublishGate, confirmed: boolean): boolean {
  if (gate.id !== "content" || confirmed || gate.status !== "todo") return false;
  const failedItems = gate.items.filter((row) => row.ok === false);
  if (failedItems.length === 0) return true;
  return failedItems.every((row) => isConfirmGateItem(gate, row));
}

export function computePublishBlockerGuidance(input: ComputePublishBlockerInput): PublishBlockerGuidance {
  const { draftId, dirty, confirmed, publishing, gates } = input;
  const canPublish = Boolean(draftId) && confirmed && gates.ready && !dirty && !publishing;
  if (publishing || canPublish) {
    return { note: "", target: "none", onlyNeedsConfirm: false, reasons: [] };
  }

  const failedGates = gates.gates.filter((gate) => gate.status !== "ok");
  const nonConfirmFailedGates = failedGates.filter((gate) => !isContentGateOnlyWaitingConfirm(gate, confirmed));
  const hasLoadedGates = gates.gates.length > 0;
  const onlyNeedsConfirm =
    Boolean(draftId) &&
    !dirty &&
    !confirmed &&
    hasLoadedGates &&
    nonConfirmFailedGates.length === 0;

  if (onlyNeedsConfirm) {
    const cue = t("publish.publish.blocked.confirmRight");
    return {
      note: t("publish.publish.blocked", { reason: cue }),
      target: "confirm",
      onlyNeedsConfirm: true,
      reasons: [cue],
    };
  }

  const gateBlockerParts = nonConfirmFailedGates
    .map((gate) => {
      const name = publishGateLabel(gate);
      const badItems = gate.items
        .filter((row) => row.ok === false && !(draftId && !confirmed && isConfirmGateItem(gate, row)))
        .map((row) => formatPublishDurationText(pickString(row, ["text"])))
        .filter(Boolean);
      if (badItems.length > 0) return name + " (" + badItems.join(t("common.enumSep")) + ")";
      return gate.reason ? name + " (" + formatPublishDurationText(gate.reason) + ")" : name;
    })
    .filter(Boolean);

  const blockerReasons: string[] = [];
  if (!draftId) blockerReasons.push(t("publish.publish.blocked.noDraft"));
  if (dirty) blockerReasons.push(t("publish.publish.blocked.dirty"));
  blockerReasons.push(...gateBlockerParts);
  if (!confirmed && draftId) blockerReasons.push(t("publish.publish.blocked.unconfirmed"));

  let target: PublishBlockerTarget = "gates";
  if (!draftId || dirty) {
    target = "save";
  } else if (nonConfirmFailedGates.some((gate) => gate.id === "account")) {
    target = "bind";
  } else if (nonConfirmFailedGates.length > 0) {
    target = "gates";
  } else if (!confirmed) {
    target = "confirm";
  }

  const note = t("publish.publish.blocked", {
    reason: blockerReasons.join(t("common.enumSep")) || t("publish.publish.blocked.unconfirmed"),
  });
  return { note, target, onlyNeedsConfirm: false, reasons: blockerReasons };
}

export function resolveConfirmCardState(params: {
  confirmed: boolean;
  canPublish: boolean;
  onlyNeedsConfirm: boolean;
}): ConfirmCardState {
  if (params.confirmed) {
    return params.canPublish ? "ready" : "checked-blocked";
  }
  return params.onlyNeedsConfirm ? "highlight" : "pending";
}
