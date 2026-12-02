/**
 * pick-result.ts —— `fs.pick` 返回值的唯一拆解入口（D17.3）。
 * ---------------------------------------------------------------------------
 * `fs.pick` 现在由 Electron 主进程弹系统对话框，返回
 * `{ path: string; paths?: string[] }`：
 *   - 单选（`file` / `audio` / `subtitle`）与选目录（`dir`）：`paths` 是单元素数组，
 *     `path` 同值；
 *   - 多选（`files`）：`paths` 是全部绝对路径，`path` 是它们以 `|` 拼接（旧调用点兼容）；
 *   - 取消：`{ path: "", paths: [] }`。
 *
 * 三个页面（新建采集 / 合并导出 / 总结台）共用这里的拆解，避免各自写一份
 * 「先看 paths 再 split("|")」的分叉逻辑。**路径拼接/拆分一律走契约给的格式，
 * 不做盘符或反斜杠正则**（P3 跨平台判据）。
 */

/** 把 `fs.pick` 的原始返回值折成去重后的路径数组（空数组 = 用户取消）。 */
export function resolvePickedPaths(result: unknown): string[] {
  const payload = result && typeof result === "object" ? (result as Record<string, unknown>) : {};
  const fromArray = Array.isArray(payload.paths)
    ? payload.paths.filter((item): item is string => typeof item === "string")
    : [];
  const rawPath = typeof payload.path === "string" ? payload.path : "";
  const candidates = fromArray.length ? fromArray : rawPath.split("|");
  const seen = new Set<string>();
  const picked: string[] = [];
  for (const item of candidates) {
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    picked.push(trimmed);
  }
  return picked;
}
