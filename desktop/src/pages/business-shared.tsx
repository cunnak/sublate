/**
 * business-shared.tsx —— M6 七大业务页共用的小工具。
 * 只放真正重复的东西：对象投影、异步加载、卡片/字段/空态容器。
 * 业务细节留在各页面，避免再造一层“元框架”。
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

import { hasI18nKey, t, type I18nKey } from "../i18n";
import { resolveUnknownError } from "../i18n/error-message";
import { Icon } from "../components/ui/Icon";
import { HelpCircle, Loader2 } from "lucide-react";

export type Obj = Record<string, unknown>;

export function asRecord(value: unknown): Obj {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Obj) : {};
}

export function asRows(value: unknown): Obj[] {
  return Array.isArray(value) ? value.filter((item): item is Obj => Boolean(item) && typeof item === "object") : [];
}

export function pickString(source: Obj, keys: string[]): string {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "string" && value) return value;
  }
  return "";
}

export function pickNumber(source: Obj, keys: string[]): number | null {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return Number(value);
  }
  return null;
}

/**
 * 动态 i18n key 的兜底解析：纯逻辑层（merge-logic / library-logic）只吐 key，
 * 渲染层在这里统一解析。key 不在字典里就原样露出，便于抓漏翻，
 * 也避免 `t()` 的 I18nKey 类型把它拦在编译期。
 */
export function tKey(key: string, params?: Record<string, string | number>): string {
  return hasI18nKey(key) ? t(key, params) : key;
}

export function formatBytes(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes) || bytes <= 0) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return value.toFixed(unit === 0 ? 0 : 1) + " " + units[unit];
}

export function formatSeconds(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds <= 0) return "--:--";
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (v: number): string => String(v).padStart(2, "0");
  return h > 0 ? pad(h) + ":" + pad(m) + ":" + pad(s) : pad(m) + ":" + pad(s);
}

export function formatMs(ms: number | null): string {
  return formatSeconds(ms === null ? null : ms / 1000);
}

export function formatTime(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return "00:00.000";
  const total = Math.floor(ms);
  const m = Math.floor(total / 60000);
  const s = Math.floor((total % 60000) / 1000);
  const milli = total % 1000;
  const pad = (v: number, n = 2): string => String(v).padStart(n, "0");
  return pad(m) + ":" + pad(s) + "." + pad(milli, 3);
}

export interface AsyncState<T> {
  data: T | null;
  loading: boolean;
  error: string | null;
  reload: () => Promise<void>;
}

export function sameAsyncDeps(a: readonly unknown[], b: readonly unknown[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!Object.is(a[i], b[i])) return false;
  }
  return true;
}

/** 只有载荷所属 deps 与当前 deps 一致才返回数据；同 deps 的 reload 不清空旧数据。 */
export function selectAsyncDataForDeps<T>(
  entry: { value: T; deps: readonly unknown[] } | null,
  currentDeps: readonly unknown[],
): T | null {
  if (!entry || !sameAsyncDeps(entry.deps, currentDeps)) return null;
  return entry.value;
}

export function useAsyncData<T>(loader: () => Promise<T>, deps: unknown[]): AsyncState<T> {
  const [entry, setEntry] = useState<{ value: T; deps: unknown[] } | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [errorEntry, setErrorEntry] = useState<{ message: string; deps: unknown[] } | null>(null);
  const tick = useRef(0);
  const [version, setVersion] = useState(0);
  const versionRef = useRef(0);
  const reloadWaitersRef = useRef(new Map<number, Array<() => void>>());
  const loaderRef = useRef(loader);
  loaderRef.current = loader;

  const resolveVersionWaiters = useCallback((targetVersion: number): void => {
    const waiters = reloadWaitersRef.current.get(targetVersion);
    if (!waiters) return;
    reloadWaitersRef.current.delete(targetVersion);
    for (const resolve of waiters) resolve();
  }, []);

  const reload = useCallback((): Promise<void> => {
    const nextVersion = versionRef.current + 1;
    versionRef.current = nextVersion;
    const pending = new Promise<void>((resolve) => {
      const waiters = reloadWaitersRef.current.get(nextVersion) ?? [];
      waiters.push(resolve);
      reloadWaitersRef.current.set(nextVersion, waiters);
    });
    setVersion(nextVersion);
    return pending;
  }, []);

  useEffect(() => () => {
    for (const pendingVersion of Array.from(reloadWaitersRef.current.keys())) {
      resolveVersionWaiters(pendingVersion);
    }
  }, [resolveVersionWaiters]);

  useEffect(() => {
    const current = ++tick.current;
    for (const staleVersion of Array.from(reloadWaitersRef.current.keys())) {
      if (staleVersion < version) resolveVersionWaiters(staleVersion);
    }
    setLoading(true);
    loaderRef.current().then(
      (result) => {
        if (current !== tick.current) return;
        setEntry({ value: result, deps: [...deps] });
        setErrorEntry(null);
      },
      (caught: unknown) => {
        if (current !== tick.current) return;
        setErrorEntry({ message: resolveUnknownError(caught), deps: [...deps] });
      },
    ).finally(() => {
      if (current === tick.current) setLoading(false);
      resolveVersionWaiters(version);
    });
    return () => {
      tick.current += 1;
      resolveVersionWaiters(version);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, version, resolveVersionWaiters]);

  const depsCurrent = entry !== null && sameAsyncDeps(entry.deps, deps);
  const data = selectAsyncDataForDeps(entry, deps);
  const error = errorEntry && sameAsyncDeps(errorEntry.deps, deps) ? errorEntry.message : null;
  const effectiveLoading = loading || (entry !== null && !depsCurrent);
  return { data, loading: effectiveLoading, error, reload };
}

export function PageFrame({ testId, className, children }: { testId: string; className?: string; children: ReactNode }): ReactNode {
  return (
    <div className={["wb-page", className].filter(Boolean).join(" ")} data-testid={testId}>
      {children}
    </div>
  );
}

export function PageToolbar({ children }: { children: ReactNode }): ReactNode {
  return <div className="wb-page__toolbar">{children}</div>;
}

/**
 * `hint` 是标题栏里的常驻灰字（Batch C · C4 起只留给**真实数据摘要**）。
 * `info` 是易错约束 / 操作说明：渲染成标题旁一颗极轻的 `?`，文案走原生 title，
 * **不占标题栏行高**、也不会在窄宽下被省略号吃掉。
 */
export function PageSection({ title, hint, info, actions, children, testId, className, bare = false }: { title: string; hint?: string; info?: string; actions?: ReactNode; children: ReactNode; testId?: string; className?: string; bare?: boolean }): ReactNode {
  return (
    <section className={["wb-page__section", className].filter(Boolean).join(" ")} data-testid={testId}>
      {/* bare：被折进 ClipFold 时标题与说明已经由折叠块自己承担，这里不再重复一遍。 */}
      {bare ? null : (
        <header className="wb-page__section-head">
          <h3 className="wb-page__section-title">{title}</h3>
          {info ? (
            <span
              className="wb-page__section-info"
              role="img"
              aria-label={info}
              title={info}
              data-testid={testId ? testId + "-info" : undefined}
            >
              <Icon icon={HelpCircle} size={13} />
            </span>
          ) : null}
          {hint ? <span className="wb-page__section-hint">{hint}</span> : null}
          <span className="wb-page__section-spacer" />
          {actions}
        </header>
      )}
      <div className="wb-page__section-body">{children}</div>
    </section>
  );
}

export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }): ReactNode {
  return (
    <label className="wb-field">
      <span className="wb-field__text">
        <span className="wb-field__label">{label}</span>
        {hint ? <span className="wb-field__hint">{hint}</span> : null}
      </span>
      <span className="wb-field__control">{children}</span>
    </label>
  );
}

export function EmptyState({ titleKey, hintKey }: { titleKey: I18nKey; hintKey?: I18nKey }): ReactNode {
  return (
    <div className="wb-empty">
      <span className="wb-empty__title">{t(titleKey)}</span>
      {hintKey ? <span className="wb-empty__hint">{t(hintKey)}</span> : null}
    </div>
  );
}

export function LoadingLine({ label }: { label?: string }): ReactNode {
  return (
    <div className="wb-page__loading" role="status">
      <Icon icon={Loader2} size={14} className="wb-page__spin" />
      <span>{label ?? t("page.loading")}</span>
    </div>
  );
}

export function ErrorLine({ message }: { message: string }): ReactNode {
  return <div className="wb-page__error" role="alert">{message}</div>;
}

export function StatusPill({ tone, children }: { tone: "ok" | "warn" | "danger" | "muted"; children: ReactNode }): ReactNode {
  return <span className="wb-status-pill" data-tone={tone}>{children}</span>;
}
