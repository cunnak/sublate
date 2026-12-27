/**
 * useClipDrop.ts —— 切片台整窗拖入（复用 import.local + 代际票号防竞态）。
 */
import { useEffect, useRef, type MutableRefObject } from "react";

import type { DropHandled } from "../../components/DropZone";
import { t } from "../../i18n";
import { resolveUnknownError } from "../../i18n/error-message";
import { callRawRpc } from "../../system/rpc";
import {
  applyIfLatestDrop,
  beginDropRequest,
  buildClipImportParams,
  collectClipDropPaths,
  readClipImportOutcome,
  shouldReloadAfterClipDrop,
} from "../clip-drop";

interface UseClipDropInput {
  projectIdRef: MutableRefObject<string>;
  select: (id: string) => void;
  refresh: () => void;
  reload: () => void;
  pushMessage: (text: string, tone?: "info" | "success") => void;
  setError: (err: string) => void;
}

export function useClipDrop({
  projectIdRef,
  select,
  refresh,
  reload,
  pushMessage,
  setError,
}: UseClipDropInput): (handled: DropHandled) => void {
  const dropSeqRef = useRef(0);

  useEffect(() => () => { dropSeqRef.current += 1; }, []);

  return (handled: DropHandled): void => {
    const params = buildClipImportParams(collectClipDropPaths(handled));
    if (!params) return;

    const request = beginDropRequest(dropSeqRef.current);
    dropSeqRef.current = request.seq;
    pushMessage(t("clip.drop.importing"), "info");
    setError("");

    void callRawRpc("import.local", params)
      .then((raw) => {
        const outcome = readClipImportOutcome(raw);
        applyIfLatestDrop(request, dropSeqRef.current, outcome, (value) => {
          if (value.status === "noProject") {
            setError(t("clip.drop.noProject"));
            return;
          }
          select(value.targetId);
          refresh();
          if (shouldReloadAfterClipDrop(value.targetId, projectIdRef.current)) reload();
          setError("");
          if (value.status === "reused") {
            pushMessage(
              value.failed > 0
                ? t("clip.drop.reusedPartial", { failed: value.failed })
                : t("clip.drop.reused"),
            );
            return;
          }
          pushMessage(
            value.failed > 0
              ? t("clip.drop.partial", { count: value.imported, failed: value.failed })
              : t("clip.drop.imported", { count: value.imported }),
          );
        });
      })
      .catch((caught: unknown) => {
        applyIfLatestDrop(request, dropSeqRef.current, resolveUnknownError(caught), (text) => {
          setError(t("clip.drop.failed", { message: text }));
        });
      });
  };
}
