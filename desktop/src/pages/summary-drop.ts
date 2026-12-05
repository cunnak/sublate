/**
 * summary-drop.ts —— 总结台「拖入本地字幕」的纯逻辑层（Post-M6 热修，延续 D17.3）。
 * ---------------------------------------------------------------------------
 * 为什么单独成文件：拖放接收点必须常驻在 `SummaryPage`（父组件）上，而「要不要切模式、
 * 切哪个子视图、prepare 发什么参数、异步结果还该不该写回」这些判断要能在不起 Electron
 * 的单测里直接跑。这里只放不依赖 React / DOM 的纯函数，UI 侧只做 setState。
 */
export interface PendingSummaryDrop {
  /** 本地字幕的绝对路径（`fs.probe_drop` 给的，不是用户输入）。 */
  path: string;
  /** 展示用文件名，准备结果缺标题时顶替。 */
  name: string;
  /** 单调递增的请求号：重渲染 / 重挂载靠它判重。 */
  seq: number;
}

/** `DropHandled.filtered.accepted` 的结构子集，避免这里耦合 React 组件模块。 */
export interface SummaryDropLike {
  filtered: { accepted: Array<{ path: string; name: string }> };
}

/**
 * 从一次整窗拖放里取出要准备的第一条本地字幕。
 * 没有任何带路径的接受项时返回 `null` —— 调用方据此**不切换**模式与子视图
 * （拖进来一个被拒的文件不该把用户从项目总结弹走）。
 */
export function nextPendingSummaryDrop(handled: SummaryDropLike, seq: number): PendingSummaryDrop | null {
  const file = handled.filtered.accepted[0];
  const path = String(file?.path ?? "").trim();
  if (!path) return null;
  return { path, name: String(file?.name ?? ""), seq };
}

/** 这条请求是否已经消费过：`null` 或 seq 不大于已消费号都算已消费。 */
export function isPendingSummaryDropConsumed(
  pending: PendingSummaryDrop | null,
  consumedSeq: number,
): boolean {
  if (!pending) return true;
  return pending.seq <= consumedSeq;
}

export interface LightPrepareInput {
  url?: string;
  lang?: string;
  path?: string;
  use_auto_subtitle?: boolean;
}

/**
 * `summary.light.prepare` 的参数。本地字幕只发 `path`：后端 `_light_prepare` 拿到
 * `url` 时会先 probe 它，并把 `info["title"]` 当成项目标题 —— 输入框里残留的上一个
 * 链接会把本地字幕的项目名带偏；`lang` 只在 URL 分支被消费，对文件无效。
 */
export function buildLightPrepareParams(input: LightPrepareInput): LightPrepareInput {
  const path = String(input.path ?? "").trim();
  if (path) return { path };
  const params: LightPrepareInput = {};
  const url = String(input.url ?? "").trim();
  if (url) params.url = url;
  const lang = String(input.lang ?? "").trim();
  if (lang) params.lang = lang;
  if (input.use_auto_subtitle === true) params.use_auto_subtitle = true;
  return params;
}

/* ===========================================================================
 * 请求代际守卫
 * ---------------------------------------------------------------------------
 * 轻量总结的每一次 RPC 都会写 prepared / probe / message / error / busy 这一组状态。
 * 两个请求重叠时（连续拖入 a.srt 与 b.srt），先发的慢请求可能后到，把已经写好的新
 * 结果覆盖回旧值，还会在 finally 里把仍是「正在跑」的 busy 提前清零。
 * 这里给每个请求发一张带代际号的票：只有票号仍等于最新代际号时才允许写回。
 * =========================================================================== */

export interface LightRequest {
  /** 本次请求的代际号，从 1 起严格递增。 */
  seq: number;
}

/** 领一张新票：代际号总是比当前最新值大 1。 */
export function beginLightRequest(currentSeq: number): LightRequest {
  return { seq: Math.trunc(currentSeq) + 1 };
}

/** 这张票是不是仍是最新的：晚到的旧请求据此放弃写回。 */
export function isLatestLightRequest(request: LightRequest, latestSeq: number): boolean {
  return request.seq === latestSeq;
}

/**
 * 只有票仍最新时才执行写入。返回 true 表示这次写入被接受。
 * 用于 setPrepared / setProbe / setMessage / setError / setBusy(false) 这类
 * 「晚到就绝不能落」的写回。
 */
export function applyIfLatest<T>(
  request: LightRequest,
  latestSeq: number,
  value: T,
  write: (value: T) => void,
): boolean {
  if (!isLatestLightRequest(request, latestSeq)) return false;
  write(value);
  return true;
}

/* ===========================================================================
 * 本地字幕接管
 * =========================================================================== */

export interface LocalSubtitleTakeover {
  prepared: null;
  probe: null;
  track: "";
}

/**
 * 本地字幕接管轻量总结时的状态复位。
 * 只清 prepared 是不够的：用户先前解析过一个 B 站链接，界面上方会继续挂着那张
 * 「解析结果」卡片与字幕轨下拉，下方同时出现本地字幕的「已准备素材」卡片，自相矛盾。
 * 用户取消选文件时不调用它（那时什么都没接管）。
 */
export function localSubtitleTakeover(): LocalSubtitleTakeover {
  return { prepared: null, probe: null, track: "" };
}
