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
import { RouteAbout } from "./pages/RouteAbout";
import { SettingsPage } from "./pages/settings/SettingsPage";
import { TitleBar } from "./components/TitleBar";
import { t } from "./i18n";
import { PopoutHost } from "./panels/PopoutHost";
import { ActiveProjectProvider } from "./workspace/active-project";
import { WorkbenchShell } from "./workspace/WorkbenchShell";

export type AppRoute = "workbench" | "showcase" | "clean-feed" | "popout" | "settings" | "about";

export function readRoute(): AppRoute {
  const raw = window.location.hash.replace(/^#\/?/, "");
  const [path] = raw.split("?");
  if (path === "clean-feed") return "clean-feed";
  if (path === "showcase") return "showcase";
  if (path === "popout") return "popout";
  if (path === "settings") return "settings";
  if (path === "about") return "about";
  return "workbench";
}

export default function App() {
  const [route, setRoute] = useState<AppRoute>(readRoute);

  useEffect(() => {
    const onHashChange = (): void => setRoute(readRoute());
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  useEffect(() => {
    document.documentElement.dataset.route = route;
  }, [route]);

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

  // 只有工作台需要「当前激活项目」上下文；其余路由不包 provider，避免在
  // 纯净副窗 / Popout / 陈列页里多跑一份 `library.list` 拉取与事件订阅。
  return (
    <ActiveProjectProvider>
      <WorkbenchShell />
    </ActiveProjectProvider>
  );
}
