/**
 * LaunchSplash.tsx —— Sublate（扬弃 · Aufhebung）构成主义片头启动动画（方案 2 + 选项 A）。
 * ---------------------------------------------------------------------------
 * 编排（~1.48s）：
 * - 顶部电影片头标头 + 实时滚动 24fps 帧码（00:00:00:01 -> 00:00:00:24）
 * - 中央 Sublate 辩证三元图标逐原语拼装（正题左楔 / 反题右楔对撞 → 强调色切缝闪现 → 合题棱尖拔升）
 * - 右侧构成主义字标（SUBLATE / NEGATE · PRESERVE · ELEVATE）
 * - 收尾：强调色水平剪辑切线横扫 → 上下快门幕布干脆拉开露出工作台
 *
 * 安全隔离：
 * - 仅在普通交互启动（runMode === "app"、非 webdriver、未开减弱动效、开关开启）时播放一次；
 * - 任意点击或按 Esc / Space 立即跳过，绝不阻塞工作流或 E2E / 冒烟测试。
 */
import { useCallback, useEffect, useState, type ReactNode } from "react";

import { t } from "../i18n";
import { getDesktopShell } from "../system/shell-bridge";
import { SublateMark } from "./SublateMark";

export const SPLASH_STORAGE_KEY = "wb.desktop.splash";
const REDUCED_MOTION_KEY = "wb.desktop.reducedMotion";
const TOTAL_FRAMES = 24;
const FRAME_STEP_MS = 32;
const COMPLETE_MS = 1520;

let hasPlayedThisSession = false;

export function readSplashEnabled(): boolean {
  try {
    return window.localStorage.getItem(SPLASH_STORAGE_KEY) !== "off";
  } catch {
    return true;
  }
}

export function writeSplashEnabled(enabled: boolean): void {
  try {
    window.localStorage.setItem(SPLASH_STORAGE_KEY, enabled ? "on" : "off");
  } catch {
    /* 仅当前会话生效 */
  }
}

function isReducedMotionPreferred(): boolean {
  try {
    if (window.localStorage.getItem(REDUCED_MOTION_KEY) === "on") return true;
  } catch {
    /* ignore */
  }
  if (typeof document !== "undefined" && document.documentElement.dataset.motion === "reduced") {
    return true;
  }
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  }
  return false;
}

function shouldAutoPlaySplash(): boolean {
  if (hasPlayedThisSession) return false;
  if (typeof window === "undefined") return false;
  if (typeof navigator !== "undefined" && navigator.webdriver === true) return false;
  if (!readSplashEnabled()) return false;
  if (isReducedMotionPreferred()) return false;
  return true;
}

export interface LaunchSplashProps {
  /** 手动重播模式（例如设置页点“预览启动动画”）：跳过会话去重与减弱动效限制。 */
  forcePlay?: boolean;
  onDone?: () => void;
}

export function LaunchSplash({ forcePlay = false, onDone }: LaunchSplashProps): ReactNode {
  const [visible, setVisible] = useState<boolean>(() => {
    if (forcePlay) return true;
    const play = shouldAutoPlaySplash();
    if (play) hasPlayedThisSession = true;
    return play;
  });
  const [frame, setFrame] = useState<number>(1);
  const [version, setVersion] = useState<string>("1.0.0");

  const dismiss = useCallback(() => {
    setVisible(false);
    onDone?.();
  }, [onDone]);

  useEffect(() => {
    if (!visible) return;
    let cancelled = false;

    const shell = getDesktopShell();
    if (shell?.getWindowState) {
      void shell
        .getWindowState()
        .then((snapshot) => {
          if (cancelled) return;
          if (snapshot?.app?.version) setVersion(snapshot.app.version);
          if (!forcePlay && snapshot?.app?.runMode && snapshot.app.runMode !== "app") {
            dismiss();
          }
        })
        .catch(() => undefined);
    }

    const frameTimer = window.setInterval(() => {
      setFrame((prev) => {
        if (prev >= TOTAL_FRAMES) {
          window.clearInterval(frameTimer);
          return TOTAL_FRAMES;
        }
        return prev + 1;
      });
    }, FRAME_STEP_MS);

    const endTimer = window.setTimeout(() => {
      if (!cancelled) dismiss();
    }, COMPLETE_MS);

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape" || event.key === " " || event.key === "Enter") {
        event.preventDefault();
        dismiss();
      }
    };
    window.addEventListener("keydown", onKeyDown);

    return () => {
      cancelled = true;
      window.clearInterval(frameTimer);
      window.clearTimeout(endTimer);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [visible, forcePlay, dismiss]);

  if (!visible) return null;

  const tc = `00:00:00:${String(frame).padStart(2, "0")}`;

  return (
    <div
      className="wb-splash"
      role="presentation"
      data-testid="wb-launch-splash"
      onClick={dismiss}
      title={t("splash.skipHint")}
    >
      <div className="wb-splash__curtain wb-splash__curtain--top" aria-hidden="true" />
      <div className="wb-splash__curtain wb-splash__curtain--bottom" aria-hidden="true" />
      <div className="wb-splash__razor" aria-hidden="true" />

      <div className="wb-splash__slate">
        <div className="wb-splash__meta wb-mono">
          <span>REEL 01 // AUFHEBUNG</span>
          <span className="wb-splash__tc">{tc}</span>
        </div>

        <div className="wb-splash__center">
          <div className="wb-splash__emblem">
            <SublateMark size={92} variant="tile" animated />
          </div>
          <div className="wb-splash__lockup">
            <div className="wb-splash__wordmark">{t("app.name").toUpperCase()}</div>
            <div className="wb-splash__motto wb-mono">NEGATE · PRESERVE · ELEVATE</div>
          </div>
        </div>

        <div className="wb-splash__meta wb-splash__meta--foot wb-mono">
          <span>LOCAL-FIRST · ZERO TELEMETRY</span>
          <span>
            v{version} · {t("splash.skipHint")}
          </span>
        </div>
      </div>
    </div>
  );
}
