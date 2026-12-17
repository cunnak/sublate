/*
 * Development-only stub sidecar used by WB_SMOKE_STUB=1 smoke runs.
 * It speaks the frozen named-pipe frame protocol (4-byte BE length + JSON)
 * so the Electron shell can be exercised before the Python sidecar lands.
 * Production/dev default is the real Python sidecar:
 *   video_workbench.sidecar_entry --sidecar-pipe <name>
 */
const net = require("node:net");
const path = require("node:path");

const pipeName = process.argv[2];
if (!pipeName) {
  console.error("stub-sidecar: missing pipe name");
  process.exit(2);
}

const pipePath = pipeName.startsWith("\\\\") ? pipeName : "\\\\.\\pipe\\" + pipeName;
const mediaRoot = process.env.WB_STUB_MEDIA_ROOT || path.resolve(process.cwd(), ".smoke");
const configPath = process.env.WB_STUB_CONFIG_PATH || path.join(mediaRoot, "workbench.json");
const startedAt = Date.now();

function frame(obj) {
  const json = Buffer.from(JSON.stringify(obj), "utf8");
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(json.length, 0);
  return Buffer.concat([header, json]);
}

const server = net.createServer((socket) => {
  let buffer = Buffer.alloc(0);
  socket.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 4) {
      const length = buffer.readUInt32BE(0);
      if (buffer.length < 4 + length) return;
      const payload = buffer.subarray(4, 4 + length);
      buffer = buffer.subarray(4 + length);
      let message;
      try {
        message = JSON.parse(payload.toString("utf8"));
      } catch {
        continue;
      }
      handle(socket, message);
    }
  });
  socket.on("error", () => {});
});

function handle(socket, message) {
  if (message.type === "ping") {
    socket.write(frame({ v: 1, type: "pong", ts: message.ts }));
    return;
  }
  if (message.type !== "req") return;
  const respond = (result) =>
    socket.write(frame({ v: 1, type: "res", id: message.id, ok: true, result }));
  const fail = (code, text) =>
    socket.write(frame({ v: 1, type: "res", id: message.id, ok: false, error: { code, message: text } }));
  if (message.method === "app.info") {
    respond({
      name: "VideoWorkbench",
      version: "1.0.0-stub",
      config_path: configPath,
      db_path: path.join(mediaRoot, "workbench.db"),
      log_dir: path.join(mediaRoot, "logs"),
      log_file: path.join(mediaRoot, "logs", "stub.log"),
      media_root: mediaRoot,
      skin: "studio",
      rail_collapsed: false,
      onboarded: true,
      uptime: Math.round((Date.now() - startedAt) / 1000),
      recovery: {},
      foreign_keys: [],
      disk: null,
      deps: { ffmpeg: true, yt_dlp: false, faster_whisper: false },
    });
    return;
  }
  if (message.method === "app.shutdown") {
    respond({ ok: true });
    setTimeout(() => process.exit(0), 20);
    return;
  }
  fail("STUB_UNIMPLEMENTED", "stub sidecar does not implement " + message.method);
}

server.listen(pipePath, () => {
  console.log("[stub-sidecar] listening " + pipePath);
});

process.on("SIGTERM", () => process.exit(0));
process.on("SIGINT", () => process.exit(0));
