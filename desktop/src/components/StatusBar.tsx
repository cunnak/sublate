/**
 * StatusBar.tsx —— 底栏生产力状态条（M5-2）。
 * ---------------------------------------------------------------------------
 * D8 第 2 条要求底栏常驻三件事，这里逐条落地：
 *   1. 左侧：当前工作区 + 轻量实时进度条（活跃任务数 / 当前步骤 / 百分比 /
 *      渲染或转录倍率 / ETA）；
 *   2. 右侧：异构硬件引擎徽章（NVENC / AMF / QSV / CPU + CUDA 就绪或未装），
 *      点击任意徽章打开硬件诊断弹层；
 *   3. 右侧：磁盘剩余空间（点击刷新）+ M3 既有三态面板指示。
 *
 * 数据来源只有两条真通道：\`system.hardware.summary\`（RPC）与 \`job.updated\` /
 * \`job.finished\` 事件（首帧用 \`job.list\` 建初值）。**不自己造进度**：
 * 后端没报 speed / eta 时那两格显示缺省值而不是拿耗时估一个数。
 *
 * 布局口径：1100×720 是产品窗口下限（D13.2 的窄窗让位线），底栏在这个宽度下
 * 必须完整不挤坏——所以左侧进度块是唯一可收缩的格子（min-width:0 + 省略号），
 * 右侧徽章组固定宽度不参与挤压；所有数字一律 .tnum。
 */
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { Cpu, HardDrive, MonitorCog } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import type { HardwareSummary, StageKey } from "../../shared/ipc-contract";
import { t, useLocale, type I18nKey } from "../i18n";
import { resolveUnknownError } from "../i18n/error-message";
import { localizeJobStage, type JsonPrimitive } from "../i18n/semantics";
import { Icon } from "../components/ui/Icon";
import { Dialog } from "../components/ui/Dialog";
import { callRpc, callRawRpc, hasDesktopBridge } from "../system/rpc";
import { PANEL_IDS, PANEL_TITLE_KEYS, type PanelId, type PanelMode } from "../panels/types";
import type { PanelActivity } from "../panels/use-panel-activity";
import { STAGES } from "../workspace/stages";
import "../styles/m5.css";

export interface StatusBarProps {
  /** 当前工作区（顶栏切换的 6 阶段之一）。 */
  stage: StageKey;
  /** 三大全局面板的三态（M3 既有指示，保持可用）。 */
  modes: Record<PanelId, PanelMode>;
  /** 面板活动计数（Batch C · C1）：与右侧图标轨共用同一份读数。 */
  activity: PanelActivity;
  /** 当前展开的抽屉；点击底栏对应项等同于点图标轨。 */
  openPanel: PanelId | null;
  onTogglePanel: (panel: PanelId) => void;
}

/** 底栏里用的面板短名：原来这里并排 3 个一模一样的裸「区内停靠」，分不清是谁。 */
const PANEL_SHORT_KEYS: Record<PanelId, I18nKey> = {
  jobs: "statusbar.panels.jobs",
  history: "statusbar.panels.history",
  exportQueue: "statusbar.panels.exportQueue",
};

/** \`job.list\` / \`job.updated\` 投影后的最小任务形状。 */
interface JobEntry {
  id: string;
  title: string;
  status: string;
  stage: string;
  /** S2 语义码：英文界面下阶段名走字典，不再漏后端中文。 */
  stageCode: string;
  stageParams: Record<string, JsonPrimitive> | null;
  progress: number;
  speed: string;
  eta: string;
}

/** 后端任务状态里算"活跃"的那几个。 */
const ACTIVE_STATUSES = new Set(["queued", "pending", "running", "paused"]);

const ENCODER_BADGES: Array<{ key: HardwareSummary["encoder_active"]; label: string }> = [
  { key: "nvenc", label: "NVENC" },
  { key: "amf", label: "AMF" },
  { key: "qsv", label: "QSV" },
  { key: "cpu", label: "CPU" },
];

/**
 * 后端 `encoders_available` 给的是 FFmpeg 编码器名（`h264_nvenc` / `libx264`），
 * 徽章 key 是短名（`nvenc` / `cpu`）。直接 includes 会把所有徽章判成不可用，
 * 所以这里显式映射；CPU 软编永远可用（libx264 是兜底编码器）。
 */
const ENCODER_ALIASES: Record<HardwareSummary["encoder_active"], string[]> = {
  nvenc: ["h264_nvenc", "hevc_nvenc", "nvenc"],
  amf: ["h264_amf", "hevc_amf", "amf"],
  qsv: ["h264_qsv", "hevc_qsv", "qsv"],
  cpu: ["libx264", "libx265", "cpu"],
};

export function encoderIsAvailable(
  available: string[],
  key: HardwareSummary["encoder_active"],
): boolean {
  if (key === "cpu") return true;
  const aliases = ENCODER_ALIASES[key];
  return available.some((name) => {
    const value = String(name || "").trim().toLowerCase();
    return aliases.includes(value);
  });
}

function pickString(source: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "string" && value) return value;
  }
  return "";
}

function pickNumber(source: Record<string, unknown>, keys: string[]): number {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim()) {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return 0;
}

/** 把后端任务行投影成本组件要的形状；没有 id 的行直接丢弃。 */
export function toJobEntry(raw: unknown): JobEntry | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  const id = pickString(record, ["id", "job_id"]);
  if (!id) return null;
  const rawParams = record.stage_params;
  return {
    id,
    title: pickString(record, ["title", "name", "kind", "type"]) || id,
    status: pickString(record, ["status", "state"]) || "queued",
    stage: pickString(record, ["stage", "step"]),
    stageCode: pickString(record, ["stage_code"]),
    stageParams: rawParams && typeof rawParams === "object" ? (rawParams as Record<string, JsonPrimitive>) : null,
    progress: Math.max(0, Math.min(1, pickNumber(record, ["progress", "percent"]))),
    speed: pickString(record, ["speed", "rate"]),
    eta: pickString(record, ["eta", "remaining"]),
  };
}

function normalizeJobList(raw: unknown): JobEntry[] {
  const items = Array.isArray(raw)
    ? raw
    : Array.isArray((raw as { items?: unknown })?.items)
      ? ((raw as { items: unknown[] }).items ?? [])
      : [];
  const out: JobEntry[] = [];
  for (const item of items) {
    const entry = toJobEntry(item);
    if (entry) out.push(entry);
  }
  return out;
}

/** 字节数 → 人类可读（GB/TB）；取不到时返回空串，由调用方显示缺省文本。 */
export function formatBytes(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return "";
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  let amount = value;
  let unit = 0;
  while (amount >= 1024 && unit < units.length - 1) {
    amount /= 1024;
    unit += 1;
  }
  const digits = unit >= 3 ? 1 : 0;
  return amount.toFixed(digits) + " " + units[unit];
}

export function StatusBar({ stage, modes, activity, openPanel, onTogglePanel }: StatusBarProps): ReactNode {
  const [jobs, setJobs] = useState<JobEntry[]>([]);
  const [hardware, setHardware] = useState<HardwareSummary | null>(null);
  const [hardwareError, setHardwareError] = useState<string | null>(null);
  const [hardwareLoading, setHardwareLoading] = useState<boolean>(false);
  const reloadTimer = useRef<number | null>(null);

  const loadHardware = useCallback(async (): Promise<void> => {
    if (!hasDesktopBridge()) {
      setHardware(null);
      setHardwareError(t("err.OFFLINE"));
      return;
    }
    setHardwareLoading(true);
    try {
      const summary = await callRpc("system.hardware.summary");
      setHardware(summary);
      setHardwareError(null);
    } catch (caught) {
      setHardware(null);
      setHardwareError(resolveUnknownError(caught));
    } finally {
      setHardwareLoading(false);
    }
  }, []);

  const loadJobs = useCallback(async (): Promise<void> => {
    if (!hasDesktopBridge()) return;
    try {
      const raw = await callRawRpc("job.list");
      setJobs(normalizeJobList(raw));
    } catch {
      // 任务中心读不到不影响底栏其余读数；保持上一次快照，不清空成"无任务"。
    }
  }, []);

  useEffect(() => {
    void loadHardware();
    void loadJobs();
  }, [loadHardware, loadJobs]);

  // 事件驱动：job.updated 带 stage/progress/speed/eta，job.finished 带终态。
  useEffect(() => {
    const bridge = window.wbDesktop;
    if (!bridge?.onEvent) return undefined;
    const off = bridge.onEvent((event) => {
      const name = String(event.name);
      if (!name.startsWith("job.")) return;
      const payload = event.payload as Record<string, unknown> | null;
      if (!payload || typeof payload !== "object") return;
      const id = pickString(payload, ["id", "job_id"]);
      if (!id) return;
      setJobs((current) => {
        const index = current.findIndex((item) => item.id === id);
        const previous = index >= 0 ? current[index] : null;
        const merged = toJobEntry({ ...(previous ?? {}), ...payload, id });
        if (!merged) return current;
        const next = [...current];
        if (index >= 0 && previous) {
          next[index] = { ...previous, ...merged, title: merged.title || previous.title };
        } else if (index >= 0) {
          next[index] = merged;
        } else {
          next.unshift(merged);
        }
        return next;
      });
      if (name === "job.finished" || name === "job.queued") {
        // 终态/新任务时补一次全量，把标题与状态对齐（事件载荷不带全部字段）。
        if (reloadTimer.current !== null) window.clearTimeout(reloadTimer.current);
        reloadTimer.current = window.setTimeout(() => {
          reloadTimer.current = null;
          void loadJobs();
        }, 300);
      }
    });
    return () => {
      if (typeof off === "function") off();
      if (reloadTimer.current !== null) {
        window.clearTimeout(reloadTimer.current);
        reloadTimer.current = null;
      }
    };
  }, [loadJobs]);

  const activeJobs = useMemo(
    () => jobs.filter((job) => ACTIVE_STATUSES.has(job.status.toLowerCase())),
    [jobs],
  );

  // 阶段文案由 localizeJobStage 内部 t() 现取：语言变了要重算。
  const locale = useLocale();
  const summary = useMemo(() => {
    if (activeJobs.length === 0) return null;
    const total = activeJobs.reduce((sum, job) => sum + job.progress, 0);
    const percent = Math.round((total / activeJobs.length) * 1000) / 10;
    const lead = activeJobs[0];
    return {
      count: activeJobs.length,
      step: localizeJobStage(lead.stage, lead.stageCode, lead.stageParams) || lead.title,
      percent,
      speed: lead.speed,
      eta: lead.eta,
    };
  }, [activeJobs, locale]);

  const stageTitle = t(STAGES.find((item) => item.key === stage)?.titleKey ?? "app.name");
  const activeEncoder = hardware ? hardware.encoder_active : null;
  const diskFree = formatBytes(hardware ? hardware.disk_free_bytes : null);
  const cudaReady = hardware ? hardware.cuda_ready : null;
  const encoderUnavailable = hardware ? hardware.encoders_available : [];

  return (
    <footer className="wb-status" data-testid="wb-status" data-hardware={hardware ? "ready" : "unknown"}>
      <span
        className={"wb-status__dot" + (summary ? " wb-status__dot--ok" : "")}
        data-state={summary ? "ok" : "idle"}
        aria-hidden="true"
      />
      <span className="wb-status__stage" data-testid="wb-status-stage">
        {stageTitle}
      </span>

      <div
        className="wb-status__progress"
        data-testid="wb-status-progress"
        data-state={summary ? "running" : "idle"}
      >
        <span className="wb-status__progress-label tnum">
          {summary
            ? t("statusbar.progress.summary", { count: summary.count, step: summary.step })
            : t("statusbar.progress.idle")}
        </span>
        <span className="wb-status__progress-track" aria-hidden="true">
          <span
            className="wb-status__progress-fill"
            data-testid="wb-status-progress-fill"
            style={{ width: (summary ? Math.max(2, Math.min(100, summary.percent)) : 0) + "%" }}
          />
        </span>
        <span className="wb-status__progress-meta tnum" data-testid="wb-status-progress-meta">
          <span>{summary ? t("statusbar.progress.percent", { percent: summary.percent }) : "--"}</span>
          <span>{summary && summary.speed ? summary.speed : "--"}</span>
          <span>{summary && summary.eta ? t("statusbar.progress.eta", { eta: summary.eta }) : t("statusbar.progress.eta.none")}</span>
        </span>
      </div>

      <span className="wb-status__spacer" />

      <Dialog
        trigger={
          <button
            type="button"
            className="wb-status__hw"
            data-testid="status-hardware-trigger"
            title={t("statusbar.hardware.diagnose")}
            onClick={() => {
              void loadHardware();
            }}
          >
            {ENCODER_BADGES.map((badge) => (
              <span
                key={badge.key}
                className="wb-status__badge tnum"
                data-testid={"status-encoder-" + badge.key}
                data-active={activeEncoder === badge.key ? "true" : "false"}
                data-available={encoderIsAvailable(encoderUnavailable, badge.key) ? "true" : "false"}
              >
                {badge.label}
              </span>
            ))}
            <span
              className="wb-status__badge wb-status__badge--cuda"
              data-testid="status-cuda"
              data-state={cudaReady === null ? "unknown" : cudaReady ? "ready" : "missing"}
            >
              {cudaReady === null
                ? t("statusbar.hardware.cuda.unknown")
                : cudaReady
                  ? t("statusbar.hardware.cuda.ready")
                  : t("statusbar.hardware.cuda.missing")}
            </span>
          </button>
        }
        title={t("statusbar.hardware.dialog.title")}
        description={t("statusbar.hardware.dialog.description")}
        triggerTestId="status-hardware-trigger"
        contentTestId="status-hardware-dialog"
        footer={
          <DialogPrimitive.Close asChild>
            <button type="button" className="wb-button wb-button--secondary" data-testid="status-hardware-close">
              {t("statusbar.hardware.dialog.close")}
            </button>
          </DialogPrimitive.Close>
        }
      >
        <dl className="wb-status__diag">
          <dt>{t("statusbar.hardware.dialog.encoder")}</dt>
          <dd className="tnum" data-testid="status-dialog-encoder">
            {activeEncoder ? activeEncoder.toUpperCase() : t("statusbar.hardware.unknown")}
          </dd>
          <dt>{t("statusbar.hardware.dialog.available")}</dt>
          <dd className="tnum">
            {encoderUnavailable.length > 0
              ? encoderUnavailable.join(" / ").toUpperCase()
              : t("statusbar.hardware.dialog.none")}
          </dd>
          <dt>{t("statusbar.hardware.dialog.cuda")}</dt>
          <dd className="tnum">
            {cudaReady === null
              ? t("statusbar.hardware.unknown")
              : cudaReady
                ? t("statusbar.hardware.cuda.ready")
                : t("statusbar.hardware.cuda.missing")}
            {hardware && hardware.cuda_reason ? " · " + hardware.cuda_reason : ""}
          </dd>
          <dt>{t("statusbar.hardware.dialog.gpu")}</dt>
          <dd>{hardware && hardware.gpu_name ? hardware.gpu_name : t("statusbar.hardware.dialog.none")}</dd>
          <dt>{t("statusbar.hardware.dialog.cpu")}</dt>
          <dd className="tnum">{hardware ? hardware.cpu_threads : "--"}</dd>
          <dt>{t("statusbar.hardware.dialog.concurrency")}</dt>
          <dd className="tnum">{hardware ? hardware.heavy_concurrency : "--"}</dd>
          <dt>{t("statusbar.hardware.dialog.disk")}</dt>
          <dd className="tnum">{diskFree || t("statusbar.hardware.unknown")}</dd>
        </dl>
        {hardwareError ? (
          <p className="wb-status__diag-error" data-testid="status-hardware-error">
            {hardwareError}
          </p>
        ) : null}
        {hardwareLoading ? (
          <p className="wb-status__diag-hint">{t("statusbar.hardware.loading")}</p>
        ) : null}
      </Dialog>

      <button
        type="button"
        className="wb-status__disk tnum"
        data-testid="status-disk"
        title={t("statusbar.disk.refresh")}
        onClick={() => {
          void loadHardware();
        }}
      >
        <Icon icon={HardDrive} size={11} />
        <span>{diskFree || t("statusbar.hardware.unknown")}</span>
      </button>

      <span className="wb-status__divider" aria-hidden="true" />

      <span className="wb-status__panels" data-testid="status-panels">
        <Icon icon={MonitorCog} size={11} />
        {PANEL_IDS.map((id) => {
          const count = id === "jobs"
            ? activity.jobsRunning
            : id === "history"
              ? activity.historyCount
              : activity.exportActive;
          const failed = id === "jobs" ? activity.jobsFailed : 0;
          const open = openPanel === id && modes[id] === "docked";
          return (
            <button
              key={id}
              type="button"
              className="wb-status__panel"
              data-panel-mode={id}
              data-testid={"status-panel-" + id}
              data-active={open ? "true" : "false"}
              data-tone={failed > 0 ? "danger" : count > 0 ? "active" : "idle"}
              title={t("statusbar.panels.open", { title: t(PANEL_TITLE_KEYS[id]) })}
              onClick={() => onTogglePanel(id)}
            >
              <span className="wb-status__panel-name">{t(PANEL_SHORT_KEYS[id])}</span>
              <span className="wb-status__panel-count tnum">{count}</span>
              {failed > 0 ? (
                <span className="wb-status__panel-failed tnum" data-tone="danger">
                  {t("statusbar.panels.failed")} {failed}
                </span>
              ) : null}
            </button>
          );
        })}
      </span>

      <span className="wb-status__cpu" aria-hidden="true">
        <Icon icon={Cpu} size={11} />
      </span>
    </footer>
  );
}
