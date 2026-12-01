/**
 * use-menu-feedback.tsx —— 右键菜单动作的结果反馈（唯一出口）。
 * ---------------------------------------------------------------------------
 * 五类菜单里的 OS 动作全是异步的，结果只有三种：成功、失败（带原因）、
 * 能力不可用（旧 preload）。这三种都必须有可见反馈，否则用户点了没反应会当成 bug。
 *
 * 反馈用面板内联的临时提示条而不是全局 Toast：右键菜单的上下文就在这一格里，
 * 提示跑到底部角落反而会让人找不到是哪个操作报的错。
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

import { t } from "../i18n";
import type { OsActionResult } from "../system/os-actions";

export interface MenuFeedback {
  /** 渲染用节点；无提示时返回 null。 */
  node: ReactNode;
  /** 供菜单 `onResult` 直接传进去。 */
  report: (result: OsActionResult, successText?: string) => void;
  /** 主动报一条文案（非 OS 动作的失败，如 RPC 报错）。 */
  reportText: (text: string, tone?: "ok" | "danger") => void;
  clear: () => void;
}

interface FeedbackState {
  text: string;
  tone: "ok" | "danger" | "muted";
}

export function useMenuFeedback(timeoutMs = 3200): MenuFeedback {
  const [state, setState] = useState<FeedbackState | null>(null);
  const timer = useRef<number | null>(null);

  const clear = useCallback((): void => {
    if (timer.current !== null) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
    setState(null);
  }, []);

  const schedule = useCallback(
    (next: FeedbackState): void => {
      if (timer.current !== null) window.clearTimeout(timer.current);
      setState(next);
      timer.current = window.setTimeout(() => {
        timer.current = null;
        setState(null);
      }, timeoutMs);
    },
    [timeoutMs],
  );

  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    },
    [],
  );

  const report = useCallback(
    (result: OsActionResult, successText?: string): void => {
      if (result.status === "ok") {
        // 成功时只在调用方给了文案才提示（"已复制到剪贴板"这类有信息量）。
        if (successText) schedule({ text: successText, tone: "ok" });
        return;
      }
      if (result.status === "unavailable") {
        schedule({ text: t("menu.action.unavailable"), tone: "muted" });
        return;
      }
      schedule({ text: t("menu.action.failed", { message: result.message }), tone: "danger" });
    },
    [schedule],
  );

  const reportText = useCallback(
    (text: string, tone: "ok" | "danger" = "ok"): void => {
      schedule({ text, tone });
    },
    [schedule],
  );

  const node = state ? (
    <div className="wb-menu-feedback" data-tone={state.tone} data-testid="menu-feedback" role="status">
      {state.text}
    </div>
  ) : null;

  return { node, report, reportText, clear };
}
