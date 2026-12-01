/**
 * App.tsx —— 路由分发。
 * ---------------------------------------------------------------------------
 * #/            工作台（M3 起唯一生产主界面，默认落地 7 阶段工作台）
 * #/<stage>     工作台 + 指定阶段（capture/library/subtitle/summary/clip/merge/publish）
 * #/popout      独立 OS 副窗（?panel=jobs|history|exportQueue）
 * #/showcase    M1/M2 设计系统陈列（仅显式 hash 可达，不在主界面提供入口）
 * #/clean-feed  纯净预览副窗
 */
import { useEffect, useState } from "react";

import CleanFeed from "./CleanFeed";
import Showcase from "./Showcase";
import { TitleBar } from "./components/TitleBar";
import { PopoutHost } from "./panels/PopoutHost";
import { WorkbenchShell } from "./workspace/WorkbenchShell";

export type AppRoute = "workbench" | "showcase" | "clean-feed" | "popout";

export function readRoute(): AppRoute {
  const raw = window.location.hash.replace(/^#\/?/, "");
  const [path] = raw.split("?");
  if (path === "clean-feed") return "clean-feed";
  if (path === "showcase") return "showcase";
  if (path === "popout") return "popout";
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

  return <WorkbenchShell />;
}
