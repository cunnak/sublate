/**
 * tests/unit/sidecar-client.test.mjs -- Wave 2 named-pipe IPC resilience tests.
 * ---------------------------------------------------------------------------
 * Loads electron/sidecar-client.ts through Vite SSR (no build:electron step) and drives
 * the real SidecarClient against real node:net Windows named-pipe servers. Zero TCP ports.
 * Covers: exponential reconnect backoff (+ reset on connect), stop() waiter/RPC rejection,
 * markProcessExited terminal state, heartbeat pong timeout.
 *
 * Output follows the repo convention: ok=N red=M.
 */
import net from "node:net";

import { createServer } from "vite";

const CWD = process.cwd();
let ok = 0;
let red = 0;
const fails = [];

function check(group, name, cond, detail) {
  if (cond) {
    ok += 1;
    return;
  }
  red += 1;
  fails.push("[" + group + "] " + name + (detail === undefined ? "" : " :: " + JSON.stringify(detail)));
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let pipeSeq = 0;
const uniquePipe = () => "\\\\.\\pipe\\wb-unit-" + process.pid + "-" + Date.now() + "-" + ++pipeSeq;

async function waitFor(cond, timeoutMs, stepMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return true;
    await sleep(stepMs);
  }
  return cond();
}

/** Settle a promise into { state, value|error } without leaving an unhandled rejection. */
function settle(promise) {
  const box = { state: "pending", at: 0 };
  promise.then(
    (value) => Object.assign(box, { state: "resolved", value, at: Date.now() }),
    (error) => Object.assign(box, { state: "rejected", error, at: Date.now() }),
  );
  return box;
}

function encode(frame) {
  const json = Buffer.from(JSON.stringify(frame), "utf8");
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(json.length, 0);
  return Buffer.concat([header, json]);
}

/**
 * Named-pipe server. mode: "pong" answers ping with pong, "evt" answers ping with an evt
 * frame (traffic but no pong), "silent" reads and never answers.
 */
function createPipeServer(pipe, mode) {
  const sockets = [];
  const requests = [];
  const server = net.createServer((socket) => {
    sockets.push(socket);
    let buf = Buffer.alloc(0);
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 4) {
        const len = buf.readUInt32BE(0);
        if (buf.length < 4 + len) return;
        const frame = JSON.parse(buf.subarray(4, 4 + len).toString("utf8"));
        buf = buf.subarray(4 + len);
        requests.push(frame);
        if (frame.type !== "ping") continue;
        if (mode === "pong") socket.write(encode({ v: 1, type: "pong", ts: frame.ts }));
        if (mode === "evt") socket.write(encode({ v: 1, type: "evt", name: "unit.tick", payload: {} }));
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(pipe, () =>
      resolve({
        sockets,
        requests,
        close: () =>
          new Promise((done) => {
            for (const s of sockets) s.destroy();
            server.close(() => done());
          }),
      }),
    );
  });
}

const vite = await createServer({
  root: CWD,
  logLevel: "error",
  server: { middlewareMode: true, hmr: false },
  appType: "custom",
});

const clients = [];
const servers = [];
function makeClient(pipe, extra = {}) {
  const logs = [];
  const client = new SidecarClient({
    pipeName: pipe,
    log: (level, message) => logs.push(level + ":" + message),
    ...extra,
  });
  client.logs = logs;
  clients.push(client);
  return client;
}

let SidecarClient;
try {
  const mod = await vite.ssrLoadModule("/electron/sidecar-client.ts");
  SidecarClient = mod.SidecarClient;
  const { computeReconnectDelay } = mod;

  // ------------------------------------------------ 1. backoff math (pure)
  const curve = [0, 1, 2, 3, 4, 5, 50].map((n) => computeReconnectDelay(n));
  check("1", "delay curve 400/800/1600/3200/5000 then capped", curve.join(",") === "400,800,1600,3200,5000,5000,5000", curve);
  const curveCap = [0, 1, 2, 3].map((n) => computeReconnectDelay(n, 1000));
  check("1", "custom max cap honoured", curveCap.join(",") === "400,800,1000,1000", curveCap);

  // ------------------------- 2. backoff grows on an absent pipe, resets after connect
  {
    const pipe = uniquePipe();
    const client = makeClient(pipe);
    const delays = [];
    client.on("reconnect-scheduled", (_attempt, delay) => delays.push(delay));
    client.start();
    check("2", "absent pipe produces three growing reconnect delays", await waitFor(() => delays.length >= 3, 4000), delays);
    check("2", "delays are 400, 800, 1600", delays.slice(0, 3).join(",") === "400,800,1600", delays);
    const server = await createPipeServer(pipe, "pong");
    servers.push(server);
    check("2", "client connects once the pipe appears", await waitFor(() => client.isConnected, 4000));
    const before = delays.length;
    server.sockets[0].destroy();
    check("2", "backoff restarts after a drop", await waitFor(() => delays.length > before, 2000), delays);
    check("2", "first delay after a successful connect is back to 400ms", delays[before] === 400, delays);
    client.stop();
    await server.close();
  }
  {
    const client = makeClient(uniquePipe(), { maxReconnectDelayMs: 500 });
    const delays = [];
    client.on("reconnect-scheduled", (_attempt, delay) => delays.push(delay));
    client.start();
    check("2", "maxReconnectDelayMs option caps backoff", await waitFor(() => delays.length >= 3, 3000), delays);
    check("2", "capped delays are 400, 500, 500", delays.slice(0, 3).join(",") === "400,500,500", delays);
    client.stop();
  }

  // ---------------------------- 3. stop() rejects waiters and in-flight calls fast
  {
    const absent = makeClient(uniquePipe());
    absent.start();
    const waiter = settle(absent.waitUntilConnected(30_000));
    const t0 = Date.now();
    await sleep(50);
    absent.stop();
    check("3", "stop() rejects a pending waitUntilConnected", await waitFor(() => waiter.state !== "pending", 1000), waiter.state);
    check("3", "waiter rejected well before its 30s timer", waiter.state === "rejected" && waiter.at - t0 < 1500, waiter.at - t0);
    check("3", "waiter error names the stopped client", /stopped while waiting/.test(String(waiter.error?.message)), String(waiter.error));
    const late = settle(absent.waitUntilConnected(30_000));
    await sleep(20);
    check("3", "waitUntilConnected after stop() rejects immediately", late.state === "rejected", late.state);
    const lateCall = settle(absent.request("late.call"));
    await sleep(20);
    check("3", "request() after stop() rejects immediately", lateCall.state === "rejected", lateCall.state);

    const pipe = uniquePipe();
    const server = await createPipeServer(pipe, "pong");
    servers.push(server);
    const live = makeClient(pipe);
    live.start();
    check("3", "live client connects", await waitFor(() => live.isConnected, 3000));
    const call = settle(live.call("slow.method", undefined, 30_000));
    check("3", "server saw the request frame", await waitFor(() => server.requests.some((f) => f.type === "req"), 2000));
    const t1 = Date.now();
    live.stop();
    check("3", "stop() rejects the in-flight call", await waitFor(() => call.state !== "pending", 1000), call.state);
    check("3", "in-flight call rejected without waiting for rpc timeout", call.state === "rejected" && call.at - t1 < 1500, call.at - t1);
    check("3", "in-flight error mentions the method", /slow\.method/.test(String(call.error?.message)), String(call.error));
    await server.close();
  }

  // ------------------------------- 4. markProcessExited is terminal and stops reconnect
  {
    const client = makeClient(uniquePipe());
    let scheduled = 0;
    client.on("reconnect-scheduled", () => (scheduled += 1));
    const exits = [];
    client.on("process-exited", (info) => exits.push(info));
    client.start();
    const waiter = settle(client.waitUntilConnected(30_000));
    await sleep(50);
    const t0 = Date.now();
    client.markProcessExited({ code: 1, signal: null });
    await waitFor(() => waiter.state !== "pending", 1000);
    check("4", "markProcessExited rejects the pending waiter immediately", waiter.state === "rejected" && waiter.at - t0 < 1500, waiter.state);
    check(
      "4",
      "error carries code and signal",
      /sidecar process exited \(code=1, signal=null\)/.test(String(waiter.error?.message)),
      String(waiter.error),
    );
    check("4", "process-exited event fires once with the info", exits.length === 1 && exits[0].code === 1, exits);
    const frozen = scheduled;
    await sleep(1300);
    check("4", "no further reconnect attempts on the dead pipe", scheduled === frozen, { frozen, scheduled });
    const later = settle(client.waitUntilConnected(30_000));
    const laterCall = settle(client.request("after.exit"));
    await sleep(20);
    check("4", "waitUntilConnected after exit rejects immediately with the exit error", later.state === "rejected" && /code=1/.test(String(later.error?.message)), later.state);
    check("4", "request after exit rejects immediately", laterCall.state === "rejected", laterCall.state);
    client.stop();
  }
  {
    const pipe = uniquePipe();
    const server = await createPipeServer(pipe, "pong");
    servers.push(server);
    const client = makeClient(pipe);
    let disconnected = 0;
    client.on("disconnected", () => (disconnected += 1));
    client.start();
    check("4", "live client connects before exit", await waitFor(() => client.isConnected, 3000));
    const call = settle(client.request("in.flight", undefined, 30_000));
    await waitFor(() => server.requests.some((f) => f.type === "req"), 2000);
    client.markProcessExited({ code: null, signal: "SIGKILL", reason: "killed by test" });
    await waitFor(() => call.state !== "pending", 1000);
    check("4", "in-flight RPC rejected with the exit error", call.state === "rejected" && /signal=SIGKILL/.test(String(call.error?.message)) && /killed by test/.test(String(call.error?.message)), String(call.error));
    check("4", "socket dropped and disconnected emitted", !client.isConnected && disconnected === 1, { connected: client.isConnected, disconnected });
    check("4", "server side sees the pipe closed", await waitFor(() => server.sockets[0].destroyed, 1500));
    client.start();
    check("4", "start() resets terminal state and reconnects", await waitFor(() => client.isConnected, 3000));
    client.stop();
    await server.close();
  }

  // ------------------------------------------------------- 5. heartbeat pong timeout
  {
    const pipe = uniquePipe();
    const server = await createPipeServer(pipe, "silent");
    servers.push(server);
    const client = makeClient(pipe, { heartbeatMs: 100, pongTimeoutMs: 400 });
    let disconnected = 0;
    client.on("disconnected", () => (disconnected += 1));
    client.start();
    check("5", "client connects to the silent server", await waitFor(() => client.isConnected, 3000));
    check("5", "wedged pipe emits disconnected after the pong timeout", await waitFor(() => disconnected >= 1, 3000), disconnected);
    check("5", "timeout is logged as a warning", client.logs.some((l) => l.startsWith("warn:") && l.includes("heartbeat pong timeout")), client.logs);
    check("5", "server socket got closed by the client", await waitFor(() => server.sockets[0].destroyed, 1500));
    check("5", "client reconnects cleanly afterwards", await waitFor(() => server.sockets.length >= 2 && client.isConnected, 3000), server.sockets.length);
    client.stop();
    await server.close();
  }
  for (const mode of ["pong", "evt"]) {
    const pipe = uniquePipe();
    const server = await createPipeServer(pipe, mode);
    servers.push(server);
    const client = makeClient(pipe, { heartbeatMs: 100, pongTimeoutMs: 400 });
    let disconnected = 0;
    client.on("disconnected", () => (disconnected += 1));
    client.start();
    await waitFor(() => client.isConnected, 3000);
    await sleep(1200);
    const pings = server.requests.filter((f) => f.type === "ping").length;
    check("5", "responsive server (" + mode + ") is never reset", disconnected === 0 && client.isConnected, { disconnected, pings });
    check("5", "heartbeat pings keep flowing (" + mode + ")", pings >= 5, pings);
    client.stop();
    await server.close();
  }
} finally {
  for (const client of clients) {
    try {
      client.stop();
    } catch {
      /* ignore */
    }
  }
  for (const server of servers) {
    try {
      await server.close();
    } catch {
      /* ignore */
    }
  }
  await vite.close();
}

console.log("ok=" + ok + " red=" + red);
if (fails.length) {
  console.log(fails.join("\n"));
  process.exitCode = 1;
}
