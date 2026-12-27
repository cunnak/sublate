/**
 * useSubtitleDrop.ts —— 字幕台整窗拖入（含代际票号防竞态）。
 */
import { useEffect, useRef, type MutableRefObject } from "react";

import { pathBasename } from "../../../shared/path-utils";
import type { DropHandled } from "../../components/DropZone";
import { t } from "../../i18n";
import { resolveUnknownError } from "../../i18n/error-message";
import { callRawRpc } from "../../system/rpc";
import {
  applyIfLatestDrop,
  beginDropRequest,
  buildSubtitleLightParams,
  droppedSubtitlePaths,
  firstDroppedSubtitlePath,
  readSubtitlePrepared,
  shouldReloadAfterSubtitleDrop,
  subtitleDropTitle,
} from "../subtitle-drop";

interface UseSubtitleDropInput {
  projectIdRef: MutableRefObject<string>;
  select: (id: string) => void;
  refresh: () => void;
  reload: () => void;
  setMessage: (msg: string) => void;
  setError: (err: string) => void;
}

export function useSubtitleDrop({
  projectIdRef,
  select,
  refresh,
  reload,
  setMessage,
  setError,
}: UseSubtitleDropInput): (handled: DropHandled) => void {
  /**
   * 拖入字幕的请求代际号。连续拖两份时先发的慢请求可能后到，把新结果覆盖回旧值，
   * 所以每次拖放先领票，写回前再核票（见 subtitle-drop.ts）。
   */
  const dropSeqRef = useRef(0);

  /** 卸载即作废在飞票号，避免切页后迟到响应劫持全局激活项目。 */
  useEffect(() => () => { dropSeqRef.current += 1; }, []);

  return (handled: DropHandled): void => {
    const dropped = droppedSubtitlePaths(handled);
    const path = firstDroppedSubtitlePath(handled);
    const params = buildSubtitleLightParams(path);
    if (!params) return;
    const droppedTotal = dropped.length;
    const droppedName =
      String(handled?.filtered?.accepted?.find((file) => String(file?.name ?? "").trim())?.name ?? "").trim() ||
      pathBasename(path);

    const request = beginDropRequest(dropSeqRef.current);
    dropSeqRef.current = request.seq;
    setMessage(t("subtitle.drop.loading"));
    setError("");

    void callRawRpc("summary.light.prepare", params)
      .then((raw) => {
        const prepared = readSubtitlePrepared(raw);
        if (!prepared) {
          applyIfLatestDrop(request, dropSeqRef.current, t("subtitle.drop.noProject"), (text) => {
            setMessage("");
            setError(text);
          });
          return;
        }
        applyIfLatestDrop(request, dropSeqRef.current, prepared, (value) => {
          select(value.projectId);
          refresh();
          if (shouldReloadAfterSubtitleDrop(value.projectId, projectIdRef.current)) reload();
          setError("");
          const title = subtitleDropTitle(value, droppedName) || t("subtitle.drop.untitled");
          setMessage(
            droppedTotal > 1
              ? t("subtitle.drop.loadedMulti", { title, count: value.segments, total: droppedTotal })
              : t("subtitle.drop.loaded", { title, count: value.segments }),
          );
        });
      })
      .catch((caught: unknown) => {
        applyIfLatestDrop(request, dropSeqRef.current, resolveUnknownError(caught), (text) => {
          setMessage("");
          setError(t("subtitle.drop.failed", { message: text }));
        });
      });
  };
}
