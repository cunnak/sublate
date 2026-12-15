/**
 * pages/summary/reveal.tsx —— 「在文件夹中显示」。
 * ---------------------------------------------------------------------------
 * 只吃一个绝对路径（root_dir），不传 project_id：fs.reveal 的契约里没有那个参数，
 * 传了也只会被 Pydantic 丢掉。路径为空时整块不渲染。
 */
import { useState, type ReactNode } from "react";

import { t } from "../../i18n";
import { resolveUnknownError } from "../../i18n/error-message";
import { callRawRpc } from "../../system/rpc";

export function ExportReveal({ rootDir }: { rootDir: string }): ReactNode {
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  if (!rootDir) return null;
  const reveal = (): void => {
    void (async () => {
      setError("");
      try {
        await callRawRpc("fs.reveal", { path: rootDir });
        setMessage(t("summary.export.revealed"));
      } catch (caught) {
        setError(resolveUnknownError(caught));
      }
    })();
  };
  return (
    <div className="wb-export-reveal">
      <button type="button" className="wb-button wb-button--secondary" data-testid="summary-export-reveal" onClick={reveal}>
        {t("summary.export.reveal")}
      </button>
      {message ? <span>{message}</span> : null}
      {error ? <span>{error}</span> : null}
    </div>
  );
}
