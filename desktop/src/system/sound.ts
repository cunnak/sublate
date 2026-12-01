/**
 * 离线提示音：Web Audio 本地合成，零外链、零音频文件。
 * 门控：all 全部提醒；background 仅窗口不在前台；muted 静音。
 * 主进程按同一份 desktop_prefs.sound_mode 做第一层门控，渲染层这里是第二层，
 * 同时保证设置页试听与本地事件都有声音。
 */
import { getDesktopShellPrefs } from "./desktop-prefs";

export type ChimeKind = "success" | "error";

let audioContext: AudioContext | null = null;

function getAudioContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  const ctor =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!ctor) return null;
  if (!audioContext) audioContext = new ctor();
  return audioContext;
}

/** 两声短音：成功上行、失败下行；峰值音量克制，不抢业务音频。 */
export function playNotificationChime(kind: ChimeKind = "success"): void {
  try {
    const context = getAudioContext();
    if (!context) return;
    if (context.state === "suspended") void context.resume();
    const start = context.currentTime + 0.01;
    const notes = kind === "success" ? [659.25, 987.77] : [392, 261.63];
    notes.forEach((frequency, index) => {
      const at = start + index * 0.13;
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      oscillator.type = "sine";
      oscillator.frequency.setValueAtTime(frequency, at);
      gain.gain.setValueAtTime(0.0001, at);
      gain.gain.exponentialRampToValueAtTime(0.075, at + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.17);
      oscillator.connect(gain);
      gain.connect(context.destination);
      oscillator.start(at);
      oscillator.stop(at + 0.2);
    });
  } catch {
    /* 音频设备不可用时静默，不影响任务结果 */
  }
}

export function shouldPlaySound(): boolean {
  const mode = getDesktopShellPrefs().soundMode;
  if (mode === "muted") return false;
  if (mode === "background" && document.hasFocus()) return false;
  return true;
}

export function playIfAllowed(kind: ChimeKind): boolean {
  if (!shouldPlaySound()) return false;
  playNotificationChime(kind);
  return true;
}

/** 只订阅主进程门控后的 app.sound；通用 app.toast 可能来自业务提示，不触发提示音。 */
export function initNotificationSounds(): () => void {
  const bridge = window.wbDesktop;
  if (!bridge?.onEvent) return () => undefined;
  const off = bridge.onEvent((event) => {
    if (event.name !== "app.sound") return;
    const payload = event.payload as { kind?: string } | null | undefined;
    if (payload?.kind === "success" || payload?.kind === "failure") {
      playIfAllowed(payload.kind === "failure" ? "error" : "success");
    }
  });
  return off;
}
