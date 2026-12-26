/**
 * active-project.tsx —— 全局「当前激活项目」上下文（R-01 / D3.1）。
 * 数据源是真实 sidecar 的 library.list；空库、离线、报错都走优雅降级，
 * 报错文案统一经 resolveUnknownError 输出。
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { t } from "../i18n";
import { resolveUnknownError } from "../i18n/error-message";
import { callRpc, hasDesktopBridge } from "../system/rpc";

export interface ActiveProject {
  id: string;
  title: string;
  durationSec: number | null;
  width: number | null;
  height: number | null;
  path: string;
  /** 只认 archived_at：老代码读的 archived 键后端从来不给，永远是 false。 */
  archived: boolean;
  hasTranscript: boolean;
  stage: string;
  /** 源视频绝对路径（可能为空：只有字幕、还没下载视频的项目）。 */
  sourcePath: string;
  /** 缩略图绝对路径与是否可用（走 wb-media:// 协议渲染）。 */
  thumb: string;
  hasThumb: boolean;
  /** 磁盘上已不在的素材文件。 */
  missing: string[];
}

export interface ActiveProjectState {
  project: ActiveProject | null;
  projects: ActiveProject[];
  loading: boolean;
  offline: boolean;
  error: string | null;
  select: (id: string) => void;
  refresh: () => void;
}

const STORAGE_KEY = "wb.workspace.activeProject";
const LIBRARY_LIMIT = 50;

function readStoredId(): string {
  try {
    return window.localStorage.getItem(STORAGE_KEY) ?? "";
  } catch {
    return "";
  }
}

export const ACTIVE_PROJECT_CHANGED_EVENT = "wb:active-project-changed";

function storeId(id: string): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, id);
  } catch {
    /* 本地存储不可用时仅当前会话生效 */
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(ACTIVE_PROJECT_CHANGED_EVENT, { detail: { projectId: id } }));
  }
}

/** Persist the active project id before navigating to a workbench stage from outside. */
export function storeActiveProjectId(id: string): void {
  storeId(id);
}

export function readActiveProjectId(): string {
  return readStoredId();
}

function pickNumber(source: Record<string, unknown>, keys: string[]): number | null {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim()) {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return null;
}

function pickString(source: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "string" && value) return value;
  }
  return "";
}

/**
 * 把 library.list 的一行投影成胶囊所需字段。
 * 后端字段名在 Phase 0 可能调整，这里用多键兜底而不是硬绑一个键名。
 */
export function toActiveProject(raw: unknown): ActiveProject | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  const id = pickString(record, ["id", "project_id"]);
  if (!id) return null;
  const title = pickString(record, ["title", "name"]) || id;
  // 后端 library.list 的落盘根是 root_dir（service._decorate 原样透传），其余键是历史兜底。
  const path = pickString(record, ["root_dir", "path", "root", "dir", "source_path"]);
  let width = pickNumber(record, ["width", "video_width"]);
  let height = pickNumber(record, ["height", "video_height"]);
  if ((width === null || height === null) && typeof record.resolution === "string") {
    const matched = record.resolution.match(/^(\d+)\s*[x×]\s*(\d+)$/i);
    if (matched) {
      width = width ?? Number(matched[1]);
      height = height ?? Number(matched[2]);
    }
  }
  // _decorate 把时长算成 duration_sec（秒，一位小数）；duration 是旧口径兜底。
  const durationSec = pickNumber(record, [
    "duration_sec",
    "duration",
    "duration_s",
    "video_duration",
    "seconds",
  ]);
  const thumb = pickString(record, ["thumb", "thumb_path", "cover"]);
  const missing = Array.isArray(record.missing)
    ? record.missing.map((item) => (typeof item === "string" ? item.trim() : "")).filter((item) => item.length > 0)
    : [];
  return {
    id,
    title,
    durationSec,
    width,
    height,
    path,
    archived: pickString(record, ["archived_at"]).length > 0,
    hasTranscript: Boolean(record.has_transcript),
    stage: pickString(record, ["stage"]),
    sourcePath: pickString(record, ["source_path"]),
    thumb,
    hasThumb: Boolean(record.has_thumb && thumb),
    missing,
  };
}

export function formatDuration(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds <= 0) return "--:--";
  const total = Math.round(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const pad = (value: number): string => String(value).padStart(2, "0");
  return hours > 0 ? pad(hours) + ":" + pad(minutes) + ":" + pad(secs) : pad(minutes) + ":" + pad(secs);
}

export function formatResolution(width: number | null, height: number | null): string {
  if (!width || !height) return "";
  return width + "×" + height;
}

const ActiveProjectContext = createContext<ActiveProjectState | null>(null);

export function ActiveProjectProvider({ children }: { children: ReactNode }): ReactNode {
  const [projects, setProjects] = useState<ActiveProject[]>([]);
  const [activeId, setActiveId] = useState<string>(() => readStoredId());
  const [loading, setLoading] = useState<boolean>(true);
  const [offline, setOffline] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(true);
  const projectsRef = useRef<ActiveProject[]>([]);
  projectsRef.current = projects;
  const activeIdRef = useRef<string>(activeId);
  activeIdRef.current = activeId;

  const load = useCallback(async (): Promise<void> => {
    if (!hasDesktopBridge()) {
      if (!mounted.current) return;
      setOffline(true);
      setLoading(false);
      setProjects([]);
      return;
    }
    try {
      const result = await callRpc("library.list", { limit: LIBRARY_LIMIT });
      if (!mounted.current) return;
      const items = Array.isArray((result as { items?: unknown }).items)
        ? ((result as { items: unknown[] }).items ?? [])
        : [];
      const mapped = items
        .map(toActiveProject)
        .filter((item): item is ActiveProject => item !== null);
      const wantedId = activeIdRef.current;
      if (wantedId && !mapped.some((item) => item.id === wantedId)) {
        try {
          const detail = await callRpc("library.get", { id: wantedId });
          const payload = detail && typeof detail === "object" && "project" in (detail as object) ? (detail as { project?: unknown }).project : detail;
          const extra = toActiveProject(payload);
          if (extra) mapped.push(extra);
        } catch {
          /* detail fallback is best-effort */
        }
      }
      if (!mounted.current) return;
      setProjects(mapped);
      setOffline(false);
      setError(null);
    } catch (caught) {
      if (!mounted.current) return;
      setOffline(false);
      setError(resolveUnknownError(caught));
    } finally {
      if (mounted.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    void load();
    const bridge = typeof window !== "undefined" ? window.wbDesktop : undefined;
    const off = bridge?.onEvent
      ? bridge.onEvent((event) => {
          if (event && event.name === "library.changed") void load();
        })
      : undefined;
    return () => {
      mounted.current = false;
      if (typeof off === "function") off();
    };
  }, [load]);

  const select = useCallback(
    (id: string): void => {
      activeIdRef.current = id;
      setActiveId(id);
      storeId(id);
      // 新导入的项目若未触发 library.changed 事件，本地 projects 列表里还没有它；
      // 立刻重拉一次，避免切到字幕台/总结台时 project 仍停在 null。
      if (id && !projectsRef.current.some((item) => item.id === id)) {
        void load();
      }
    },
    [load],
  );

  const refresh = useCallback((): void => {
    setLoading(true);
    void load();
  }, [load]);

  const project = useMemo(() => {
    if (!projects.length) return null;
    if (activeId) {
      const found = projects.find((item) => item.id === activeId) ?? null;
      if (found) return found;
      if (loading) return null;
    }
    return projects[0] ?? null;
  }, [projects, activeId, loading]);

  // 仅在非加载态（含项目被删或失效 ID）回落 projects[0] 并回写，避免覆盖首屏外的真项目。
  useEffect(() => {
    if (!loading && project?.id && activeId !== project.id) {
      activeIdRef.current = project.id;
      setActiveId(project.id);
      storeId(project.id);
    }
  }, [activeId, loading, project?.id]);

  const value = useMemo<ActiveProjectState>(
    () => ({ project, projects, loading, offline, error, select, refresh }),
    [project, projects, loading, offline, error, select, refresh],
  );

  return <ActiveProjectContext.Provider value={value}>{children}</ActiveProjectContext.Provider>;
}

export function useActiveProject(): ActiveProjectState {
  const value = useContext(ActiveProjectContext);
  if (!value) throw new Error(t("workspace.activeProject.providerMissing"));
  return value;
}

export function useOptionalActiveProject(): ActiveProjectState | null {
  return useContext(ActiveProjectContext);
}
