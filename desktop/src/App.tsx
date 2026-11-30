import { useState } from "react";

import type { AppInfo } from "../shared/ipc-contract";

interface ShellVersions {
  electron: string;
  chrome: string;
  node: string;
}

const UNKNOWN_VERSION = "未检测到";

function readVersions(): ShellVersions {
  const shell = window.wbDesktop?.shell;
  return {
    electron: shell?.versions?.electron ?? "",
    chrome: shell?.versions?.chrome ?? "",
    node: shell?.versions?.node ?? "",
  };
}

function VersionRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="facts__row">
      <dt className="facts__label">{label}</dt>
      <dd className="facts__value">{value || UNKNOWN_VERSION}</dd>
    </div>
  );
}

export default function App() {
  const [versions] = useState<ShellVersions>(readVersions);
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  const loadAppInfo = async () => {
    if (!window.wbDesktop?.rpc) {
      setError("桌面桥接不可用，请在 Electron 窗口中打开");
      return;
    }
    setPending(true);
    setError("");
    try {
      const result = await window.wbDesktop.rpc("app.info");
      setInfo(result);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "读取后端信息失败");
    } finally {
      setPending(false);
    }
  };

  return (
    <main className="app" data-testid="app-info">
      <header className="app__header">
        <h1 className="app__title">VideoWorkbench</h1>
        <p className="app__subtitle">视频工作台 · 桌面端渲染脚手架</p>
      </header>

      <section className="panel">
        <h2 className="panel__title">运行环境</h2>
        <dl className="facts">
          <VersionRow label="Electron" value={versions.electron} />
          <VersionRow label="Chrome" value={versions.chrome} />
          <VersionRow label="Node" value={versions.node} />
        </dl>
      </section>

      <section className="panel">
        <h2 className="panel__title">后端信息</h2>
        <button
          type="button"
          className="button"
          data-testid="rpc-button"
          onClick={loadAppInfo}
          disabled={pending}
        >
          {pending ? "读取中" : "读取后端信息"}
        </button>

        {error ? (
          <p className="panel__error" role="alert">
            读取失败：{error}
          </p>
        ) : null}

        {info ? (
          <dl className="facts facts--backend">
            <VersionRow label="产品名称" value={info.name} />
            <VersionRow label="版本" value={info.version} />
            <VersionRow label="配置文件" value={info.config_path} />
            <VersionRow label="媒体目录" value={info.media_root} />
          </dl>
        ) : (
          <p className="panel__hint">尚未读取后端信息</p>
        )}
      </section>
    </main>
  );
}
