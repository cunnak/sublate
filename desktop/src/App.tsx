/**
 * App.tsx —— 路由分发。
 * ---------------------------------------------------------------------------
 * #/            工作台（M3 起唯一生产主界面，D17.1 起为 6 阶段工作台）
 * #/<stage>     工作台 + 指定阶段（capture/library/subtitle/summary/clip/merge；#/publish 兼容归一 summary）
 * #/popout      独立 OS 副窗（?panel=jobs|history|exportQueue）
 * #/showcase    M1/M2 设计系统陈列（仅显式 hash 可达，不在主界面提供入口）
 * #/clean-feed  纯净预览副窗
 *
 * ActiveProjectProvider 挂在这一层而不是 WorkbenchShell 内部：
 * WorkbenchShell 自身在函数体顶部就要 `useActiveProject()`（命令面板、素材库回调、
 * 命令总线都要用项目上下文），provider 若写在它的 return JSX 里，hook 就落在了
 * provider 之上，首次 render 必抛「useActiveProject 必须在 ActiveProjectProvider
 * 内使用」并把整棵树卸载成白屏。挂在这里 provider 在 WorkbenchShell 之外，
 * hook 自然在作用域内；且只有 `workbench` 分支需要它，其余三条路由（clean-feed /
 * popout / showcase）保持原样不包 provider。
 */
import { useEffect, useState } from "react";

import CleanFeed from "./CleanFeed";
import Showcase from "./Showcase";
import { OnboardPage } from "./pages/OnboardPage";
import { RouteAbout } from "./pages/RouteAbout";
import { SettingsPage } from "./pages/settings/SettingsPage";
import { TitleBar } from "./components/TitleBar";
import { LaunchSplash } from "./components/LaunchSplash";
import { GlobalEditContextMenu } from "./components/ui/GlobalEditContextMenu";
import { WaitingReviewCards } from "./components/WaitingReviewCards";
import { t, useLocale } from "./i18n";
import { PopoutHost } from "./panels/PopoutHost";
import { callRawRpc, hasDesktopBridge } from "./system/rpc";
import { asRecord } from "./pages/business-shared";
import {
  ACTIVE_PROJECT_CHANGED_EVENT,
  ActiveProjectProvider,
  readActiveProjectId,
  storeActiveProjectId,
} from "./workspace/active-project";
import { readStageFromHash } from "./workspace/stages";
import { WorkbenchShell } from "./workspace/WorkbenchShell";

export type AppRoute = "workbench" | "showcase" | "clean-feed" | "popout" | "settings" | "about" | "onboard";

export function readRoute(): AppRoute {
  const raw = window.location.hash.replace(/^#\/?/, "");
  const [path] = raw.split("?");
  if (path === "clean-feed") return "clean-feed";
  if (path === "showcase") return "showcase";
  if (path === "popout") return "popout";
  if (path === "settings") return "settings";
  if (path === "about") return "about";
  if (path === "onboard") return "onboard";
  return "workbench";
}

export default function App() {
  /**
   * S3-C1：根组件订阅语言。setLocale 触发整棵 React 树重绘（t() 重新查表），
   * 但**不换 key、不卸载子树** —— 播放器进度、输入框草稿、面板分割树都要原样留着。
   */
  useLocale();
  const [route, setRoute] = useState<AppRoute>(readRoute);
  const [hash, setHash] = useState<string>(() => window.location.hash);
  const [activeProjectId, setActiveProjectId] = useState<string>(() => readActiveProjectId());

  useEffect(() => {
    const onActiveProjectChange = (event: Event): void => {
      const detail = (event as CustomEvent<{ projectId?: unknown }>).detail;
      setActiveProjectId(typeof detail?.projectId === "string" ? detail.projectId : readActiveProjectId());
    };
    window.addEventListener(ACTIVE_PROJECT_CHANGED_EVENT, onActiveProjectChange);
    return () => window.removeEventListener(ACTIVE_PROJECT_CHANGED_EVENT, onActiveProjectChange);
  }, []);

  useEffect(() => {
    const onHashChange = (): void => {
      setRoute(readRoute());
      setHash(window.location.hash);
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  useEffect(() => {
    document.documentElement.dataset.route = route;
  }, [route]);

  // Clicking a "Waiting for clip review" system notification jumps straight to that project in Clip.
  useEffect(() => {
    const bridge = typeof window !== "undefined" ? window.wbDesktop : undefined;
    if (!bridge || typeof bridge.onEvent !== "function") return undefined;
    return bridge.onEvent((event) => {
      if (event.name !== "app.notification-click") return;
      const payload = asRecord(event.payload);
      const projectId = typeof payload.projectId === "string" ? payload.projectId : "";
      if (payload.action !== "clip_review" || !projectId) return;
      storeActiveProjectId(projectId);
      window.dispatchEvent(new CustomEvent("wb:open-clip-review", { detail: { projectId } }));
      window.location.hash = "#/clip";
    });
  }, []);

  /**
   * 首启自动进向导。
   *
   * 只在工作台路由上判断：陈列页（#/showcase）、纯净副窗、Popout 都是显式入口，
   * 把人拽去向导等于把它们弄坏；smoke 的壳探针也是走 #/showcase 与裸 index.html。
   * first_run 由后端给（app.onboard 的附加键，读 cfg.ui.onboarded 的反面），
   * 走完或跳过向导都会把它写成 false，所以这里不需要另存标记。
   */
  useEffect(() => {
    if (route !== "workbench" || !hasDesktopBridge()) return;
    let cancelled = false;
    void callRawRpc("app.onboard", { runtime: "electron" })
      .then((raw) => {
        if (cancelled) return;
        if (asRecord(raw).first_run === true) window.location.hash = "#/onboard";
      })
      .catch(() => {
        /* 体检读不到就不打扰，用户还能从设置页手动打开向导 */
      });
    return () => {
      cancelled = true;
    };
  }, [route]);

  const renderRouteView = () => {
    if (route === "clean-feed") {
      return <CleanFeed />;
    }

    if (route === "popout") {
      return <PopoutHost />;
    }

    if (route === "showcase") {
      return (
        <div className="app-shell">
          <TitleBar />
          <div className="app-shell__content">
            <Showcase />
          </div>
        </div>
      );
    }

    if (route === "settings") {
      return (
        <div className="app-shell">
          <TitleBar context={t("settings.title")} />
          <div className="app-shell__content">
            <SettingsPage />
          </div>
        </div>
      );
    }

    if (route === "about") {
      return (
        <div className="app-shell">
          <TitleBar context={t("about.title")} />
          <div className="app-shell__content">
            <RouteAbout />
          </div>
        </div>
      );
    }

    if (route === "onboard") {
      return (
        <div className="app-shell">
          <LaunchSplash />
          <TitleBar context={t("onboard.wizard.title")} />
          <div className="app-shell__content">
            <OnboardPage />
          </div>
        </div>
      );
    }

    // 只有工作台需要「当前激活项目」上下文；其余路由不包 provider，避免在
    // 纯净副窗 / Popout / 陈列页里多跑一份 `library.list` 拉取与事件订阅。
    return (
      <ActiveProjectProvider>
        <LaunchSplash />
        <WorkbenchShell />
      </ActiveProjectProvider>
    );
  };

  const showReviewReminders =
    route === "workbench" || route === "settings" || route === "about";

  const openClipReviewFromReminder = (projectId: string): void => {
    storeActiveProjectId(projectId);
    window.dispatchEvent(new CustomEvent("wb:open-clip-review", { detail: { projectId } }));
    window.location.hash = "#/clip";
  };

  return (
    <>
      <GlobalEditContextMenu />
      {renderRouteView()}
      {showReviewReminders ? (
        <WaitingReviewCards
          stage={route === "workbench" ? readStageFromHash(hash) : ""}
          activeProjectId={route === "workbench" ? activeProjectId : ""}
          onOpenClipReview={openClipReviewFromReminder}
        />
      ) : null}
    </>
  );
}
