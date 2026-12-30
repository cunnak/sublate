import { createServer } from "vite";

const CWD = process.cwd();
let ok = 0;
let red = 0;
function check(name, cond, detail) {
  if (cond) { ok += 1; return; }
  red += 1;
  console.log("FAIL " + name + " :: " + JSON.stringify(detail));
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const server = await createServer({
  root: CWD, logLevel: "error", server: { middlewareMode: true, hmr: false }, appType: "custom",
});
try {
  const mod = await server.ssrLoadModule("/electron/updater-http.ts");
  const i18n = await server.ssrLoadModule("/electron/i18n.ts");
  const opts = { requestTimeoutMs: 80, streamIdleTimeoutMs: 400 };
  const encoder = new TextEncoder();

  // Four chunks, 60ms apart: total exceeds the 80ms header budget but each gap stays below the 400ms idle budget.
  const started = Date.now();
  const slow = await mod.fetchWithStreamTimeouts(async (_url, init) => {
    let index = 0;
    const body = new ReadableStream({
      async pull(controller) {
        if (init.signal?.aborted) { controller.error(new Error("aborted")); return; }
        if (index >= 4) { controller.close(); return; }
        if (index > 0) await sleep(60);
        controller.enqueue(encoder.encode("chunk-" + index));
        index += 1;
      },
    });
    return new Response(body, { status: 200 });
  }, "http://127.0.0.1/installer", {}, opts);
  const reader = slow.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    text += decoder.decode(part.value, { stream: true });
  }
  const elapsed = Date.now() - started;
  check("slow stream outlives header timeout and reads all chunks", text === "chunk-0chunk-1chunk-2chunk-3" && elapsed > 80, { text, elapsed });

  const stall = await mod.fetchWithStreamTimeouts(async () => {
    let sent = false;
    const body = new ReadableStream({
      pull(controller) {
        if (sent) return new Promise(() => {});
        sent = true;
        controller.enqueue(encoder.encode("first"));
      },
    });
    return new Response(body, { status: 200 });
  }, "http://127.0.0.1/installer", {}, opts);
  const sr = stall.body.getReader();
  const first = await sr.read();
  let timeoutError = null;
  try { await sr.read(); } catch (error) { timeoutError = error; }
  check("stalled chunk times out as ETIMEDOUT", !first.done && timeoutError?.name === "TimeoutError" && timeoutError?.code === "ETIMEDOUT" && timeoutError?.message === i18n.mt("updater.error.timeout"), { name: timeoutError?.name, code: timeoutError?.code });

  // External cancel must reject immediately and stay distinguishable from timeout.
  const ac = new AbortController();
  const canceled = await mod.fetchWithStreamTimeouts(async (_url, init) => {
    const body = new ReadableStream({
      pull(controller) {
        return new Promise((_, reject) => {
          init.signal?.addEventListener("abort", () => { controller.error(new Error("aborted")); reject(new Error("aborted")); }, { once: true });
        });
      },
    });
    return new Response(body, { status: 200 });
  }, "http://127.0.0.1/installer", {}, { requestTimeoutMs: 5000, streamIdleTimeoutMs: 5000 }, ac.signal);
  const pending = canceled.body.getReader().read();
  setTimeout(() => ac.abort(), 30);
  let abortError = null;
  try { await pending; } catch (error) { abortError = error; }
  check("manual abort rejects with EABORTED, not timeout", abortError?.name === "AbortError" && abortError?.code === "EABORTED", { name: abortError?.name, code: abortError?.code });
} finally {
  await server.close();
}
console.log("ok=" + ok + " red=" + red);
if (red > 0) process.exitCode = 1;
