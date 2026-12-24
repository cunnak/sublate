export interface ReviewReminderSource {
  pipelineId: string;
  projectId: string;
  reviewId: string;
  projectTitle: string;
  candidateCount: number;
}

export interface ReviewReminderCard {
  projectId: string;
  pipelineId: string;
  projectTitle: string;
  candidateCount: number;
  reviewIds: string[];
  signature: string;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function pickText(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

/** Parse pending review entries from task_mode.pending_reviews or pipeline result.pending_reviews. */
export function reviewItemsFromPayload(
  payload: unknown,
  fallbackPipelineId = "",
): ReviewReminderSource[] {
  const body = asRecord(payload);
  let list: unknown[] = [];
  if (Array.isArray(payload)) list = payload;
  else if (Array.isArray(body.items)) list = body.items;
  else if (Array.isArray(body.pending_reviews)) list = body.pending_reviews;
  else if (body.pending && typeof body.pending === "object") list = [body.pending];
  const out: ReviewReminderSource[] = [];
  for (const raw of list) {
    const item = asRecord(raw);
    const projectId = pickText(item.project_id, item.projectId);
    if (!projectId) continue;
    const pipelineId = pickText(item.pipeline_id, item.pipelineId, fallbackPipelineId);
    const reviewId = pickText(item.review_id, item.reviewId) || projectId;
    const count = Number(item.candidate_count ?? item.candidateCount ?? 0);
    out.push({
      pipelineId,
      projectId,
      reviewId,
      projectTitle: pickText(item.project_title, item.title),
      candidateCount: Number.isFinite(count) && count >= 0 ? Math.round(count) : 0,
    });
  }
  return out;
}

export function replacePipelineReviewItems(
  current: readonly ReviewReminderSource[],
  pipelineId: string,
  nextItems: readonly ReviewReminderSource[],
): ReviewReminderSource[] {
  if (!pipelineId) return [...nextItems];
  return [...current.filter((item) => item.pipelineId !== pipelineId), ...nextItems];
}

export function upsertReviewItems(
  current: readonly ReviewReminderSource[],
  incoming: readonly ReviewReminderSource[],
): ReviewReminderSource[] {
  const next = [...current];
  for (const item of incoming) {
    const index = next.findIndex(
      (row) => row.reviewId === item.reviewId && row.pipelineId === item.pipelineId,
    );
    if (index >= 0) next[index] = item;
    else next.push(item);
  }
  return next;
}

function groupByProject(items: readonly ReviewReminderSource[]): ReviewReminderCard[] {
  const byProject = new Map<string, ReviewReminderSource[]>();
  for (const item of items) {
    if (!item.projectId) continue;
    const bucket = byProject.get(item.projectId) ?? [];
    bucket.push(item);
    byProject.set(item.projectId, bucket);
  }
  const cards: ReviewReminderCard[] = [];
  for (const [projectId, rows] of byProject) {
    const reviewIds = Array.from(new Set(rows.map((row) => row.reviewId))).sort();
    cards.push({
      projectId,
      pipelineId: rows.map((row) => row.pipelineId).find(Boolean) ?? "",
      projectTitle: rows.map((row) => row.projectTitle).find(Boolean) ?? "",
      candidateCount: rows.reduce((sum, row) => sum + row.candidateCount, 0),
      reviewIds,
      signature: projectId + ":" + reviewIds.join("|"),
    });
  }
  return cards;
}

/** Pure event reducer shared by WaitingReviewCards and unit tests. */
export function reduceReviewEvent(
  current: readonly ReviewReminderSource[],
  eventName: string,
  payload: unknown,
): ReviewReminderSource[] {
  const body = asRecord(payload);
  if (eventName === "task_mode.pending_reviews") {
    return reviewItemsFromPayload(body);
  }
  if (eventName === "task_mode.waiting_review") {
    const incoming = reviewItemsFromPayload({ items: [body.pending] });
    return incoming.length ? upsertReviewItems(current, incoming) : [...current];
  }
  if (eventName === "job.updated") {
    const result = asRecord(body.result);
    if (!("waiting_review" in result)) return [...current];
    const pipelineId = String(body.id ?? result.pipeline_id ?? "");
    const next =
      result.waiting_review === true
        ? reviewItemsFromPayload(
            { pending_reviews: Array.isArray(result.pending_reviews) ? result.pending_reviews : [] },
            pipelineId,
          )
        : [];
    return replacePipelineReviewItems(current, pipelineId, next);
  }
  if (eventName === "job.finished") {
    const job = asRecord(body.job);
    const id = String(body.id ?? job.id ?? "");
    if (!id) return [...current];
    return current.some((row) => row.pipelineId === id)
      ? current.filter((row) => row.pipelineId !== id)
      : [...current];
  }
  return [...current];
}

export function pruneDismissedSignatures(
  items: readonly ReviewReminderSource[],
  dismissed: ReadonlySet<string>,
): Set<string> {
  const active = allReviewSignatures(items);
  const next = new Set<string>();
  for (const key of dismissed) {
    if (active.has(key)) next.add(key);
  }
  return next;
}

export function allReviewSignatures(items: readonly ReviewReminderSource[]): Set<string> {
  return new Set(groupByProject(items).map((card) => card.signature));
}

/**
 * Persistent reminder cards: deduplicated per project, suppressed for the current
 * project in Clip stage, and filtered by acknowledged/dismissed signatures.
 */
export function buildVisibleReviewCards(
  items: readonly ReviewReminderSource[],
  dismissedSignatures: ReadonlySet<string>,
  stage: string,
  activeProjectId: string,
): ReviewReminderCard[] {
  return groupByProject(items).filter((card) => {
    if (dismissedSignatures.has(card.signature)) return false;
    if (stage === "clip" && activeProjectId && card.projectId === activeProjectId) return false;
    return true;
  });
}
