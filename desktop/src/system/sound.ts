/**
 * 离线提示音：Web Audio 本地合成，零外链、零音频文件。
 * 门控：all 全部提醒；background 仅窗口不在前台；muted 静音。
 * 主进程按同一份 desktop_prefs.sound_mode 做第一层门控，渲染层这里是第二层，
 * 同时保证设置页试听与本地事件都有声音。
 */
import { getDesktopShellPrefs, type SoundStyle } from "./desktop-prefs";

export type ChimeKind = "success" | "error" | "action";

interface ToneProfile {
  waveform: OscillatorType;
  notes: readonly number[];
  stepSec: number;
  attackSec: number;
  decaySec: number;
  peakGain: number;
}

/** 三套本地合成音色（成功上行、失败下行、人工待处理为往复/重复动机），零外链、峰值音量克制。 */
export const SOUND_STYLE_PROFILES: Record<SoundStyle, Record<ChimeKind, ToneProfile>> = {
  chime: {
    success: { waveform: "sine", notes: [659.25, 987.77], stepSec: 0.13, attackSec: 0.012, decaySec: 0.17, peakGain: 0.075 },
    error: { waveform: "sine", notes: [392, 261.63], stepSec: 0.14, attackSec: 0.012, decaySec: 0.19, peakGain: 0.075 },
    action: { waveform: "sine", notes: [783.99, 587.33, 783.99], stepSec: 0.15, attackSec: 0.01, decaySec: 0.17, peakGain: 0.08 },
  },
  marimba: {
    success: { waveform: "triangle", notes: [523.25, 659.25, 783.99], stepSec: 0.085, attackSec: 0.008, decaySec: 0.14, peakGain: 0.09 },
    error: { waveform: "triangle", notes: [349.23, 293.66], stepSec: 0.12, attackSec: 0.008, decaySec: 0.18, peakGain: 0.09 },
    action: { waveform: "triangle", notes: [587.33, 440, 587.33], stepSec: 0.13, attackSec: 0.008, decaySec: 0.17, peakGain: 0.095 },
  },
  tap: {
    success: { waveform: "sine", notes: [1046.5], stepSec: 0.07, attackSec: 0.005, decaySec: 0.075, peakGain: 0.065 },
    error: { waveform: "sine", notes: [293.66, 220], stepSec: 0.085, attackSec: 0.006, decaySec: 0.095, peakGain: 0.07 },
    action: { waveform: "sine", notes: [880, 880], stepSec: 0.12, attackSec: 0.005, decaySec: 0.09, peakGain: 0.075 },
  },
};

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

/** 按当前选定（或指定）提示音风格播放真实任务提示音：成功上行、失败下行、人工待处理往复/重复。 */
export function playNotificationChime(kind: ChimeKind = "success", style?: SoundStyle): void {
  try {
    const context = getAudioContext();
    if (!context) return;
    if (context.state === "suspended") void context.resume();
    const resolvedStyle = style ?? getDesktopShellPrefs().soundStyle ?? "chime";
    const profile = SOUND_STYLE_PROFILES[resolvedStyle]?.[kind] ?? SOUND_STYLE_PROFILES.chime[kind];
    const start = context.currentTime + 0.01;
    profile.notes.forEach((frequency, index) => {
      const at = start + index * profile.stepSec;
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      oscillator.type = profile.waveform;
      oscillator.frequency.setValueAtTime(frequency, at);
      gain.gain.setValueAtTime(0.0001, at);
      gain.gain.exponentialRampToValueAtTime(profile.peakGain, at + profile.attackSec);
      gain.gain.exponentialRampToValueAtTime(0.0001, at + profile.decaySec);
      oscillator.connect(gain);
      gain.connect(context.destination);
      oscillator.start(at);
      oscillator.stop(at + profile.decaySec + 0.03);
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
    if (payload?.kind === "success" || payload?.kind === "failure" || payload?.kind === "action") {
      playIfAllowed(
        payload.kind === "failure" ? "error" : payload.kind === "action" ? "action" : "success",
      );
    }
  });
  return off;
}
