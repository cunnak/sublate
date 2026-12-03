import { useEffect, useRef, useState } from "react";

import { t } from "./i18n";
import {
  getCleanFeedBridge,
  requestCloseCleanFeed,
  type CleanFeedSyncState,
} from "./system/shell-bridge";
import "./styles/clean-feed.css";

const EMPTY_STATE: CleanFeedSyncState = {
  playing: false,
  currentTime: 0,
  duration: 0,
  videoUrl: "",
  subtitle: undefined,
  safeArea: false,
};

function subtitleText(value: CleanFeedSyncState["subtitle"]): string {
  return typeof value === "string" ? value : "";
}

/**
 * #/clean-feed：副屏净画。零导航、零滚动条，只显示视频 + 字幕 + 可选安全区。
 * 主进程通过 window.wbDesktop.cleanFeed.onSync 推送播放状态；Esc / 双击退出。
 */
export default function CleanFeed() {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [state, setState] = useState<CleanFeedSyncState>(EMPTY_STATE);

  useEffect(() => {
    document.documentElement.dataset.route = "clean-feed";
    return () => {
      document.documentElement.dataset.route = "showcase";
    };
  }, []);

  useEffect(() => {
    const bridge = getCleanFeedBridge();
    if (!bridge?.onSync) return;
    let off: (() => void) | void;
    try {
      off = bridge.onSync((next) => {
        setState((previous) => ({
          ...previous,
          ...next,
          subtitle: next.subtitle === undefined ? previous.subtitle : next.subtitle,
          safeArea: next.safeArea === undefined ? previous.safeArea : next.safeArea,
        }));
      });
    } catch {
      return;
    }
    return () => {
      if (typeof off === "function") off();
    };
  }, []);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    if (state.videoUrl && video.getAttribute("src") !== state.videoUrl) {
      video.src = state.videoUrl;
      video.load();
    }
    if (!state.videoUrl) return;
    if (Math.abs(video.currentTime - state.currentTime) > 0.05) {
      try {
        video.currentTime = state.currentTime;
      } catch {
        /* 元数据未就绪时等下一次同步 */
      }
    }
    if (state.playing) {
      void video.play().catch(() => undefined);
    } else {
      video.pause();
    }
  }, [state.videoUrl, state.currentTime, state.playing]);

  useEffect(() => {
    if (!state.safeArea) return;
    const canvas = canvasRef.current;
    const container = canvas?.parentElement;
    if (!canvas || !container) return;

    const draw = (): void => {
      const rect = container.getBoundingClientRect();
      const cssWidth = Math.max(1, rect.width);
      const cssHeight = Math.max(1, rect.height);
      const dpr = window.devicePixelRatio || 1;
      const pixelWidth = Math.max(1, Math.round(cssWidth * dpr));
      const pixelHeight = Math.max(1, Math.round(cssHeight * dpr));
      if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
      if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
      const context = canvas.getContext("2d");
      if (!context) return;
      context.setTransform(dpr, 0, 0, dpr, 0, 0);
      context.clearRect(0, 0, cssWidth, cssHeight);
      const stroke = getComputedStyle(canvas).color;
      if (!stroke) return;
      context.strokeStyle = stroke;
      context.fillStyle = stroke;
      context.lineWidth = 1;
      context.setLineDash([8, 6]);

      const drawFrame = (ratio: number, label: string): void => {
        const width = cssWidth * ratio;
        const height = cssHeight * ratio;
        const x = Math.round((cssWidth - width) / 2) + 0.5;
        const y = Math.round((cssHeight - height) / 2) + 0.5;
        context.strokeRect(x, y, Math.round(width), Math.round(height));
        context.setLineDash([]);
        const fontFamily = getComputedStyle(document.documentElement).getPropertyValue("--font-mono");
        context.font = `12px ${fontFamily}`;
        context.fillText(label, x + 6, y + 16);
        context.setLineDash([8, 6]);
      };

      drawFrame(0.9, "90%");
      drawFrame(0.8, "80%");
      context.setLineDash([]);
    };

    draw();
    const observer = new ResizeObserver(draw);
    observer.observe(container);
    window.addEventListener("resize", draw);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", draw);
    };
  }, [state.safeArea]);

  const closeNow = (): void => {
    requestCloseCleanFeed();
    window.setTimeout(() => {
      try {
        window.close();
      } catch {
        /* 浏览器窗口不能由脚本关闭时走 hash 回退 */
      }
    }, 30);
    window.setTimeout(() => {
      if (!window.closed) window.location.hash = "#/";
    }, 260);
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeNow();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
    // closeNow 只依赖稳定桥接，不需要每次重绑
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const text = subtitleText(state.subtitle);

  return (
    <div
      className="clean-feed"
      data-testid="clean-feed-view"
      onDoubleClick={(event) => {
        event.preventDefault();
        closeNow();
      }}
    >
      <video
        ref={videoRef}
        className="clean-feed__video"
        data-testid="clean-feed-video"
        playsInline
      />
      {text ? (
        <div className="clean-feed__subtitle" data-testid="clean-feed-subtitle">
          <span>{text}</span>
        </div>
      ) : null}
      {state.safeArea ? (
        <canvas ref={canvasRef} className="clean-feed__safe-area" data-testid="clean-feed-safe-area" />
      ) : null}
      {!state.videoUrl ? (
        <div className="clean-feed__waiting" data-testid="clean-feed-waiting">
          {t("cleanFeed.waiting")}
        </div>
      ) : null}
    </div>
  );
}
