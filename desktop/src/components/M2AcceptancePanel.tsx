import { Bell, Monitor, MonitorPlay, Volume2 } from "lucide-react";
import { useEffect, useState } from "react";

import type { DisplayInfo } from "../../shared/ipc-contract";
import {
  setMicaEnabled,
  setSoundMode,
  useDesktopShellPrefs,
  type SoundMode,
} from "../system/desktop-prefs";
import {
  callSilently,
  getCleanFeedBridge,
  getDesktopShell,
  type MockJobState,
} from "../system/shell-bridge";
import { playNotificationChime } from "../system/sound";
import { Icon } from "./ui/Icon";
import { Select } from "./ui/Select";

type DemoJobState = "idle" | MockJobState;

const SOUND_OPTIONS: Array<{ value: SoundMode; label: string; hint: string }> = [
  { value: "all", label: "全部提醒", hint: "前台与后台都响" },
  { value: "background", label: "仅后台", hint: "窗口在前台时静默" },
  { value: "muted", label: "静音", hint: "不播放提示音" },
];

function formatTimecode(seconds: number): string {
  const safe = Math.max(0, seconds);
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const whole = Math.floor(safe % 60);
  const millis = Math.round((safe - Math.floor(safe)) * 1000);
  const pad = (value: number, size = 2): string => String(value).padStart(size, "0");
  return `${pad(hours)}:${pad(minutes)}:${pad(whole)}.${pad(millis, 3)}`;
}

const JOB_LABEL: Record<DemoJobState, string> = {
  idle: "尚未模拟",
  progress: "模拟任务进行中 50%",
  completed: "模拟任务已完成",
  failed: "模拟任务失败",
  canceled: "模拟任务已取消",
};

export function M2AcceptancePanel() {
  const prefs = useDesktopShellPrefs();
  const [job, setJob] = useState<{ state: DemoJobState; progress: number; at: string }>({
    state: "idle",
    progress: 0,
    at: "",
  });
  const [jobNote, setJobNote] = useState("等待模拟");
  const [cleanFeedOpen, setCleanFeedOpen] = useState(false);
  const [cleanFeedNote, setCleanFeedNote] = useState("未启动");
  const [timeSec, setTimeSec] = useState(0);
  const [syncNote, setSyncNote] = useState("尚未同步");
  const [syncCostMs, setSyncCostMs] = useState<number | null>(null);
  const [displays, setDisplays] = useState<DisplayInfo[]>([]);
  const [displayId, setDisplayId] = useState("");

  useEffect(() => {
    const shell = getDesktopShell();
    if (!shell?.getDisplays) return;
    let alive = true;
    const apply = (list: DisplayInfo[]): void => {
      if (!alive) return;
      setDisplays(list);
      setDisplayId((current) => (current && list.some((display) => String(display.id) === current) ? current : ""));
    };
    void shell.getDisplays().then(apply).catch(() => undefined);
    const unsubscribe = shell.onDisplaysChanged?.(apply);
    return () => {
      alive = false;
      unsubscribe?.();
    };
  }, []);

  const effectiveDisplayId =
    displayId || String((displays.find((display) => !display.primary) ?? displays[0])?.id ?? "");
  const displayOptions = displays.map((display) => ({
    value: String(display.id),
    label: `${display.primary ? "主屏" : "副屏"} · ${display.label} (${display.bounds.width}×${display.bounds.height})`,
  }));

  const simulateJob = (state: MockJobState): void => {
    const progress = state === "progress" ? 0.5 : state === "completed" ? 1 : 0.62;
    setJob({ state, progress, at: new Date().toLocaleTimeString("zh-CN", { hour12: false }) });
    const shell = getDesktopShell();
    if (shell?.mockJob) {
      callSilently(() => shell.mockJob?.({ state, progress, jobId: "m2-showcase-demo" }));
      setJobNote("已送入主进程任务栏/闪烁/通知门控链路");
    } else {
      setJobNote("主进程测试钩子未接入，仅页面内演示");
    }
  };

  const startCleanFeed = (): void => {
    const requestedDisplayId = Number(effectiveDisplayId);
    const openOptions = {
      safeArea: true,
      alwaysOnTop: true,
      ...(Number.isInteger(requestedDisplayId) && requestedDisplayId > 0 ? { displayId: requestedDisplayId } : {}),
    };
    const cleanFeed = getCleanFeedBridge();
    if (cleanFeed?.open) {
      callSilently(() => cleanFeed.open?.(openOptions));
      setCleanFeedOpen(true);
      setCleanFeedNote("已请求副屏净画窗口");
      return;
    }
    const shell = getDesktopShell();
    if (shell?.openCleanFeed) {
      callSilently(() => shell.openCleanFeed?.(openOptions));
      setCleanFeedOpen(true);
      setCleanFeedNote("已请求副屏净画窗口");
      return;
    }
    if (!window.wbDesktop) {
      const popup = window.open(
        `${window.location.pathname}#/clean-feed`,
        "wb-clean-feed",
        "width=960,height=540",
      );
      setCleanFeedOpen(Boolean(popup));
      setCleanFeedNote(popup ? "浏览器窗口预览（无桌面桥接）" : "浏览器拦截了弹出窗口");
      return;
    }
    setCleanFeedNote("主进程尚未接入 openCleanFeed");
  };

  const closeCleanFeed = (): void => {
    const cleanFeed = getCleanFeedBridge();
    if (cleanFeed?.close) {
      callSilently(() => cleanFeed.close?.());
    } else {
      const shell = getDesktopShell();
      if (shell?.closeCleanFeed) callSilently(() => shell.closeCleanFeed?.());
    }
    setCleanFeedOpen(false);
    setCleanFeedNote("已请求关闭");
  };

  const syncTimecode = (): void => {
    const startedAt = performance.now();
    const payload = {
      playing: false,
      currentTime: timeSec,
      duration: 120,
      videoUrl: "",
      safeArea: true,
    };
    const cleanFeed = getCleanFeedBridge();
    if (cleanFeed?.sync) {
      callSilently(() => cleanFeed.sync?.(payload));
      setSyncNote(`已推送 ${formatTimecode(timeSec)}`);
    } else {
      setSyncNote("桥接未接入，仅本地演示时间码");
    }
    setSyncCostMs(Math.round((performance.now() - startedAt) * 100) / 100);
  };

  return (
    <section className="showcase__section" data-testid="m2-acceptance-panel">
      <h2 className="showcase__section-title">M2 外壳验收</h2>
      <p className="showcase__section-hint">
        验收控制区：模拟任务、Mica、提示音三档与 Clean Feed 时间码同步。机器断言与真窗人工验收分开记录。
      </p>
      <div className="m2-grid">
        <article className="m2-card" data-testid="m2-job-card">
          <div className="m2-card__head">
            <Icon icon={Monitor} size={15} />
            <h3 className="m2-card__title">模拟任务</h3>
          </div>
          <p className="m2-card__hint">送入真实任务栏进度、后台闪烁与通知门控链路。</p>
          <div className="m2-card__actions">
            <button
              type="button"
              className="wb-button wb-button--secondary"
              data-testid="m2-job-50"
              onClick={() => simulateJob("progress")}
            >
              50%
            </button>
            <button
              type="button"
              className="wb-button wb-button--secondary"
              data-testid="m2-job-complete"
              onClick={() => simulateJob("completed")}
            >
              完成
            </button>
            <button
              type="button"
              className="wb-button wb-button--danger"
              data-testid="m2-job-fail"
              onClick={() => simulateJob("failed")}
            >
              失败
            </button>
          </div>
          <div
            className="m2-progress"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(job.progress * 100)}
            data-state={job.state}
            data-testid="m2-job-progress"
          >
            <span className="m2-progress__fill" style={{ width: `${Math.round(job.progress * 100)}%` }} />
          </div>
          <span className="m2-card__status" data-testid="m2-job-status">
            {JOB_LABEL[job.state]}
            {job.at ? ` · ${job.at}` : ""} · {jobNote}
          </span>
        </article>

        <article className="m2-card" data-testid="m2-mica-card">
          <div className="m2-card__head">
            <Icon icon={MonitorPlay} size={15} />
            <h3 className="m2-card__title">Mica 材质</h3>
          </div>
          <p className="m2-card__hint">开启后 :root 写入 data-mica="on"，并存 app.desktop_prefs.put。</p>
          <label className="m2-switch">
            <input
              type="checkbox"
              checked={prefs.micaEnabled}
              data-testid="m2-mica-toggle"
              onChange={(event) => setMicaEnabled(event.target.checked)}
            />
            <span>启用 Mica</span>
          </label>
          <span className="m2-card__status" data-testid="m2-mica-state">
            data-mica={prefs.micaEnabled ? "on" : "off"}
          </span>
        </article>

        <article className="m2-card" data-testid="m2-sound-card">
          <div className="m2-card__head">
            <Icon icon={Bell} size={15} />
            <h3 className="m2-card__title">提示音三档</h3>
          </div>
          <p className="m2-card__hint">Web Audio 本地合成，零外链；切换即写 app.desktop_prefs.put。</p>
          <div className="m2-seg" role="group" aria-label="提示音模式">
            {SOUND_OPTIONS.map((option) => (
              <button
                key={option.value}
                type="button"
                className="m2-seg__button"
                aria-pressed={prefs.soundMode === option.value}
                data-testid={`m2-sound-${option.value}`}
                title={option.hint}
                onClick={() => setSoundMode(option.value)}
              >
                {option.label}
              </button>
            ))}
          </div>
          <div className="m2-card__actions">
            <button
              type="button"
              className="wb-button wb-button--secondary wb-button--icon"
              aria-label="试听提示音"
              data-testid="m2-sound-preview"
              disabled={prefs.soundMode === "muted"}
              onClick={() => playNotificationChime("success")}
            >
              <Icon icon={Volume2} size={15} />
            </button>
            <span className="m2-card__status" data-testid="m2-sound-state">
              sound_mode={prefs.soundMode}
            </span>
          </div>
        </article>

        <article className="m2-card" data-testid="m2-cleanfeed-card">
          <div className="m2-card__head">
            <Icon icon={MonitorPlay} size={15} />
            <h3 className="m2-card__title">Clean Feed</h3>
          </div>
          <p className="m2-card__hint">启动 #/clean-feed 极简净画窗口，并推送时间码验证同步。</p>
          <div className="m2-display">
            <span className="m2-timecode__label">目标屏幕</span>
            <Select
              value={effectiveDisplayId || undefined}
              onValueChange={setDisplayId}
              options={displayOptions}
              placeholder={displays.length ? "选择屏幕" : "正在读取显示器"}
              ariaLabel="Clean Feed 目标屏幕"
              triggerTestId="m2-cleanfeed-display"
              contentTestId="m2-cleanfeed-display-menu"
              className="m2-display__select"
            />
          </div>
          <div className="m2-card__actions">
            <button
              type="button"
              className="wb-button wb-button--primary"
              data-testid="m2-cleanfeed-open"
              onClick={startCleanFeed}
            >
              启动 Clean Feed
            </button>
            <button
              type="button"
              className="wb-button wb-button--secondary"
              data-testid="m2-cleanfeed-close"
              disabled={!cleanFeedOpen}
              onClick={closeCleanFeed}
            >
              关闭
            </button>
          </div>
          <div className="m2-timecode">
            <label className="m2-timecode__label" htmlFor="m2-cleanfeed-time">
              时间码
            </label>
            <input
              id="m2-cleanfeed-time"
              className="m2-timecode__range"
              type="range"
              min={0}
              max={120}
              step={0.04}
              value={timeSec}
              data-testid="m2-cleanfeed-time"
              onChange={(event) => setTimeSec(Number(event.target.value))}
            />
            <span className="m2-timecode__value tnum" data-testid="m2-cleanfeed-time-value">
              {formatTimecode(timeSec)}
            </span>
          </div>
          <div className="m2-card__actions">
            <button
              type="button"
              className="wb-button wb-button--secondary"
              data-testid="m2-cleanfeed-sync"
              onClick={syncTimecode}
            >
              同步时间码
            </button>
            <span className="m2-card__status" data-testid="m2-cleanfeed-status">
              {cleanFeedNote} · {syncNote}
              {syncCostMs === null ? "" : ` · 调用 ${syncCostMs.toFixed(2)}ms`}
            </span>
          </div>
        </article>
      </div>
    </section>
  );
}
