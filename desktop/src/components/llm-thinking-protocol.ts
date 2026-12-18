/**
 * llm-thinking-protocol.ts —— 关思考协议的取值 → 可读标签词条。
 * ---------------------------------------------------------------------------
 * 取值集合逐字对齐 `video_workbench/config.py` 的 `THINKING_PROTOCOLS`；
 * 界面上一律显示映射后的词条，**不许把 `enable_thinking` 这类内部枚举裸显给用户**。
 * 后端若加了新取值，这里没有映射就回落到「其他协议」，原值只留在 tooltip 里。
 */
import type { I18nKey } from "../i18n";

/** 与 `config.THINKING_PROTOCOLS` 同序；多一个都不行，后端会 strict 校验打回。 */
export const THINKING_PROTOCOL_VALUES = [
  "auto",
  "enable_thinking",
  "chat_template",
  "reasoning_effort",
  "reasoning_budget",
] as const;

export type ThinkingProtocolValue = (typeof THINKING_PROTOCOL_VALUES)[number];

const LABEL_KEYS: Record<string, I18nKey> = {
  auto: "llm.toolkit.thinkingProtocol.auto",
  enable_thinking: "llm.toolkit.thinkingProtocol.enableThinking",
  chat_template: "llm.toolkit.thinkingProtocol.chatTemplate",
  reasoning_effort: "llm.toolkit.thinkingProtocol.reasoningEffort",
  reasoning_budget: "llm.toolkit.thinkingProtocol.reasoningBudget",
};

/** 取值 → 词条 key；未知取值回落到 `unknown`，不裸显英文枚举。 */
export function thinkingProtocolLabelKey(value: string): I18nKey {
  return LABEL_KEYS[value] ?? "llm.toolkit.thinkingProtocol.unknown";
}

/** 取值是否在后端白名单里（未知值仍可显示，但不该被当成合法选项写回去）。 */
export function isKnownThinkingProtocol(value: string): value is ThinkingProtocolValue {
  return Object.prototype.hasOwnProperty.call(LABEL_KEYS, value);
}
