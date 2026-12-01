import { useEffect, useState } from "react";

import CleanFeed from "./CleanFeed";
import Showcase from "./Showcase";
import { TitleBar } from "./components/TitleBar";

type AppRoute = "showcase" | "clean-feed";

function readRoute(): AppRoute {
  const raw = window.location.hash.replace(/^#\/?/, "");
  const [path] = raw.split("?");
  return path === "clean-feed" ? "clean-feed" : "showcase";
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

  return (
    <div className="app-shell">
      <TitleBar />
      <div className="app-shell__content">
        <Showcase />
      </div>
    </div>
  );
}
