/**
 * drop-generation.ts —— 拖放请求的代际守卫（Post-M6 热修，延续 D17.3 第 5 条）。
 * ---------------------------------------------------------------------------
 * 为什么单独成文件：字幕台与切片台的拖放接收点都要在 RPC 返回后写 message / error /
 * select / reload。两个请求重叠时（连续拖入 a.srt 与 b.srt），先发的慢请求可能后到，
 * 把已经写好的新结果覆盖回旧值。这里给每个请求发一张带代际号的票：只有票号仍等于
 * 最新代际号时才允许写回。
 *
 * 与 `summary-drop.ts` 里那套 `LightRequest` 语义相同，但刻意不复用：那边的名字绑在
 * 「轻量总结」这条业务上，把它借给另外两个页面会让后来的人以为三个页面共用一套状态机。
 * 这里只放不依赖 React / DOM 的纯函数，UI 侧只做 setState。
 */

export interface DropRequest {
  /** 本次请求的代际号，从 1 起严格递增。 */
  seq: number;
}

/** 领一张新票：代际号总是比当前最新值大 1。 */
export function beginDropRequest(currentSeq: number): DropRequest {
  return { seq: Math.trunc(currentSeq) + 1 };
}

/** 这张票是不是仍是最新的：晚到的旧请求据此放弃写回。 */
export function isLatestDropRequest(request: DropRequest, latestSeq: number): boolean {
  return request.seq === latestSeq;
}

/**
 * 只有票仍最新时才执行写入。返回 true 表示这次写入被接受。
 * 用于 setMessage / setError / select / refresh / reload 这类「晚到就绝不能落」的写回。
 */
export function applyIfLatestDrop<T>(
  request: DropRequest,
  latestSeq: number,
  value: T,
  write: (value: T) => void,
): boolean {
  if (!isLatestDropRequest(request, latestSeq)) return false;
  write(value);
  return true;
}
