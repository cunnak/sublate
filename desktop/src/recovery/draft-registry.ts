/**
 * recovery/draft-registry.ts —— 草稿摘要的轻量登记处。
 * ---------------------------------------------------------------------------
 * 历史栈与自动保存都需要知道“当前字幕/片段大概是什么状态”，但两者都不应该
 * 直接耦合具体面板。面板在数据变化时登记一个只读摘要；快照只存摘要，不存完整
 * 业务对象，避免把恢复文件变成第二份数据库。
 */

export interface DraftSummary {
  projectId: string;
  count: number;
  updatedAt: number;
}

let subtitleDraft: DraftSummary | null = null;
let clipDraft: DraftSummary | null = null;

export function publishSubtitleDraft(projectId: string, count: number): void {
  subtitleDraft = { projectId, count: Math.max(0, Math.trunc(count)), updatedAt: Date.now() };
}

export function readSubtitleDraft(): DraftSummary | null {
  return subtitleDraft ? { ...subtitleDraft } : null;
}

export function publishClipDraft(projectId: string, count: number): void {
  clipDraft = { projectId, count: Math.max(0, Math.trunc(count)), updatedAt: Date.now() };
}

export function readClipDraft(): DraftSummary | null {
  return clipDraft ? { ...clipDraft } : null;
}

export function resetDraftRegistryForTests(): void {
  subtitleDraft = null;
  clipDraft = null;
}
