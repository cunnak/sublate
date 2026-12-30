/** Stream-aware fetch timeouts extracted from the updater. */
import { mt } from "./i18n";

export interface StreamTimeoutOptions {
  requestTimeoutMs: number;
  streamIdleTimeoutMs: number;
}

export async function fetchWithStreamTimeouts(
  fetchFn: (url: string, init?: RequestInit) => Promise<Response>,
  url: string,
  init: RequestInit,
  options: StreamTimeoutOptions,
  signal?: AbortSignal,
  cleanups?: Array<() => void>,
): Promise<Response> {
    const controller = new AbortController();
    const timeoutMs = options.requestTimeoutMs;
    const streamIdleMs = options.streamIdleTimeoutMs;
    let headerTimedOut = false;
    let headerTimer: ReturnType<typeof setTimeout> | null = null;
    let finished = false;
    const detach = (): void => {
      if (signal) signal.removeEventListener("abort", onAbort);
    };
    const makeTimeoutError = (): Error => {
      const err = new Error(mt("updater.error.timeout")) as Error & { code?: string };
      err.name = "TimeoutError";
      err.code = "ETIMEDOUT";
      return err;
    };
    const makeAbortError = (): Error => {
      const err = new Error("aborted") as Error & { code?: string };
      err.name = "AbortError";
      err.code = "EABORTED";
      return err;
    };
    const finishOnce = (): void => {
      if (finished) return;
      finished = true;
      if (headerTimer) {
        clearTimeout(headerTimer);
        headerTimer = null;
      }
      detach();
    };
    let rejectAbort!: (error: Error) => void;
    const abortPromise = new Promise<never>((_, reject) => {
      rejectAbort = reject;
    });
    abortPromise.catch(() => undefined);
    let abortSignaled = false;
    const onAbort = (): void => {
      controller.abort();
      if (finished || abortSignaled) return;
      abortSignaled = true;
      rejectAbort(makeAbortError());
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
    let rejectHeaderTimeout!: (error: Error) => void;
    const headerTimeoutPromise = new Promise<never>((_, reject) => {
      rejectHeaderTimeout = reject;
    });
    headerTimeoutPromise.catch(() => undefined);
    headerTimer = setTimeout(() => {
      if (finished) return;
      headerTimedOut = true;
      controller.abort();
      rejectHeaderTimeout(makeTimeoutError());
    }, timeoutMs);
    if (typeof headerTimer === "object" && headerTimer && "unref" in headerTimer) {
      (headerTimer as { unref?: () => void }).unref?.();
    }
    const withIdleTimeout = <T,>(work: Promise<T>): Promise<T> => {
      let idleTimer: ReturnType<typeof setTimeout> | null = null;
      let rejectIdle!: (error: Error) => void;
      const idlePromise = new Promise<never>((_, reject) => {
        rejectIdle = reject;
      });
      idlePromise.catch(() => undefined);
      idleTimer = setTimeout(() => {
        controller.abort();
        finishOnce();
        rejectIdle(makeTimeoutError());
      }, streamIdleMs);
      if (typeof idleTimer === "object" && idleTimer && "unref" in idleTimer) {
        (idleTimer as { unref?: () => void }).unref?.();
      }
      const clearIdle = (): void => {
        if (!idleTimer) return;
        clearTimeout(idleTimer);
        idleTimer = null;
      };
      return Promise.race([work, abortPromise, idlePromise]).then(
        (value) => {
          clearIdle();
          finishOnce();
          return value;
        },
        (error) => {
          clearIdle();
          finishOnce();
          if (abortSignaled && (error as { name?: string })?.name !== "TimeoutError") {
            throw makeAbortError();
          }
          throw error;
        },
      );
    };
    const wrapReader = (reader: {
      read: () => Promise<{ done: boolean; value?: unknown }>;
      releaseLock?: () => void;
      cancel?: (reason?: unknown) => Promise<unknown>;
    }) => new Proxy(reader, {
      get(rObj, rProp, rReceiver) {
        if (rProp === "read") {
          return () => {
            return new Promise<{ done: boolean; value?: unknown }>((resolve, reject) => {
              let settled = false;
              let idleTimer: ReturnType<typeof setTimeout> | null = null;
              const settle = (fn: (value: never) => void, value: unknown): void => {
                if (settled) return;
                settled = true;
                if (idleTimer) {
                  clearTimeout(idleTimer);
                  idleTimer = null;
                }
                (fn as (v: unknown) => void)(value);
              };
              idleTimer = setTimeout(() => {
                if (settled) return;
                controller.abort();
                finishOnce();
                settle(reject as (value: never) => void, makeTimeoutError());
              }, streamIdleMs);
              if (typeof idleTimer === "object" && idleTimer && "unref" in idleTimer) {
                (idleTimer as { unref?: () => void }).unref?.();
              }
              let p: Promise<{ done: boolean; value?: unknown }>;
              try {
                p = rObj.read();
              } catch (err) {
                finishOnce();
                settle(reject as (value: never) => void, abortSignaled ? makeAbortError() : err);
                return;
              }
              p.then((result) => {
                if (result.done) finishOnce();
                settle(resolve as (value: never) => void, result);
              }, (err) => {
                finishOnce();
                settle(reject as (value: never) => void, abortSignaled ? makeAbortError() : err);
              });
              abortPromise.then(() => undefined, (err: Error) => {
                finishOnce();
                settle(reject as (value: never) => void, err);
              });
            });
          };
        }
        if (rProp === "releaseLock") {
          return (...args: unknown[]) => {
            finishOnce();
            return typeof rObj.releaseLock === "function" ? rObj.releaseLock() : undefined;
          };
        }
        if (rProp === "cancel") {
          return (...args: unknown[]) => {
            finishOnce();
            return typeof rObj.cancel === "function" ? rObj.cancel(args[0]) : Promise.resolve();
          };
        }
        const rv = Reflect.get(rObj, rProp, rObj) as unknown;
        return typeof rv === "function" ? (rv as (...x: unknown[]) => unknown).bind(rObj) : rv;
      },
    });
    const wrapBodyStream = (stream: unknown): unknown => {
      if (!stream || typeof (stream as { getReader?: unknown }).getReader !== "function") return stream;
      const rawStream = stream as ReadableStream<Uint8Array>;
      return new Proxy(rawStream, {
        get(obj, prop) {
          if (prop === "getReader") return () => wrapReader(obj.getReader());
          if (prop === Symbol.asyncIterator) {
            return async function* (): AsyncGenerator<Uint8Array> {
              const reader = wrapReader(obj.getReader());
              try {
                for (;;) {
                  const result = await reader.read();
                  if (result.done) return;
                  yield result.value as Uint8Array;
                }
              } finally {
                try {
                  reader.releaseLock?.();
                } catch {
                  /* ignore */
                }
              }
            };
          }
          const value = Reflect.get(obj, prop, obj) as unknown;
          return typeof value === "function" ? (value as (...x: unknown[]) => unknown).bind(obj) : value;
        },
      });
    };
    const wrapBodyTarget = <T extends object>(target: T): T => {
      return new Proxy(target, {
        get(obj, prop) {
          const value = Reflect.get(obj, prop, obj) as unknown;
          if (prop === "body") return wrapBodyStream(value);
          if (typeof value !== "function") return value;
          if (prop === "json" || prop === "text" || prop === "arrayBuffer" || prop === "blob" || prop === "formData") {
            return (...args: unknown[]) =>
              withIdleTimeout(Promise.resolve((value as (...a: unknown[]) => unknown).apply(obj, args)));
          }
          return (value as (...x: unknown[]) => unknown).bind(obj);
        },
      });
    };
    try {
      const rawFetch = fetchFn(url, { ...init, signal: controller.signal });
      rawFetch.catch(() => undefined);
      const response = await Promise.race([rawFetch, headerTimeoutPromise, abortPromise]);
      if (headerTimer) {
        clearTimeout(headerTimer);
        headerTimer = null;
      }
      const wrapped = wrapBodyTarget(response);
      if (cleanups) cleanups.push(finishOnce);
      return wrapped;
    } catch (error) {
      finishOnce();
      if (headerTimedOut || (error as { code?: string })?.code === "ETIMEDOUT") {
        throw makeTimeoutError();
      }
      if (abortSignaled) throw makeAbortError();
      throw error;
    }
}
