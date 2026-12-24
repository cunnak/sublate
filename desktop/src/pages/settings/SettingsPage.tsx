/**
 * SettingsPage.tsx —— 设置页（M6-1）。
 * 外观／通知／快捷键／存储／模型／关于六块全部接真实 RPC；每行用 DESIGN.md 的 styles__card 结构。
 */
import { useEffect, useState, type ReactNode } from "react";
import {
  ArrowLeft,
  Bell,
  Captions,
  Database,
  Download,
  Keyboard,
  Paintbrush,
  Palette,
  Plug,
  Sparkles,
  Info,
  FolderOpen,
  FolderSearch,
  Volume2,
  Save,
  RotateCcw,
  Scissors,
} from "lucide-react";

import { truncatePathMiddle } from "../../../shared/path-utils";
import { LaunchSplash, readSplashEnabled, writeSplashEnabled } from "../../components/LaunchSplash";
import { LlmProviderToolkit } from "../../components/LlmProviderToolkit";
import { BiliAccountCard } from "../../components/BiliAccountCard";
import { Select } from "../../components/ui/Select";
import { t, type I18nKey } from "../../i18n";
import { resolveUnknownError } from "../../i18n/error-message";
import { callRawRpc } from "../../system/rpc";
import { resolvePickedPaths } from "../../system/pick-result";
import {
  MOTION_PRESETS,
  setAutoCheckUpdates,
  setLanguagePreference,
  setMicaEnabled,
  setMotionPreset,
  setReducedMotion,
  setSkinPreference,
  setSoundMode,
  setSoundStyle,
  useDesktopShellPrefs,
  type MotionPreset,
  type SoundMode,
  type SoundStyle,
} from "../../system/desktop-prefs";
import { playNotificationChime, type ChimeKind } from "../../system/sound";
import {
  ACCENT_PRESETS,
  readCssVarColorHex,
  readEffectiveAccentHex,
  setAccentPreference,
  useAccentPreference,
} from "../../theme/accent";
import { SKIN_OPTIONS, type SkinChoice } from "../../theme/skin";
import { asRecord, ErrorLine, PageFrame, pickNumber, pickString, useAsyncData, type Obj } from "../business-shared";
import { AboutSection } from "./AboutSection";
import { ClipSettingsSection } from "./ClipSettingsSection";
import { AsrSettingsSection } from "./AsrSettingsSection";
import { DiagnosticsLogsSection } from "./DiagnosticsLogsSection";
import { DownloadAdvancedSection } from "./DownloadAdvancedSection";
import { LlmAdvancedSection } from "./LlmAdvancedSection";
import { McpIntegrationCard } from "./McpIntegrationCard";
import { StorageRetentionSection } from "./StorageRetentionSection";
import { SubtitleSettingsSection } from "./SubtitleSettingsSection";
import { SubtitleStyleSection } from "./styles";

/**
 * 动态键入口：键名在运行时拼出来（下拉选项、字段表、标签元数据），
 * 编译期校验不到。静态键一律直接用 t()；只有拼接键走这里。
 * 它不是第二套 i18n，也不能被静态键借用。
 */
function tKey(key: string, vars?: Record<string, string | number>): string {
  return t(key as I18nKey, vars);
}


/**
 * 临时逃生舱：批次 4 新增的键（settings.tab.styles / settings.tab.subtitle）由 i18n
 * 单写者统一补进字典。I18nKey 是闭合字面量联合，键没落地之前 t() 会硬报 TS2345，
 * 所以先经 t() 取文案。字典补齐后把 tr 换回 t 即可，别把它当长期架构。
 */
type TabId = "appearance" | "notify" | "keymap" | "storage" | "model" | "download" | "styles" | "subtitle" | "clip" | "about";

const TAB_IDS: TabId[] = ["appearance", "notify", "keymap", "storage", "model", "download", "styles", "subtitle", "clip", "about"];

/**
 * 批次 4 的 Tab 表（1A：7 → 9）。
 *
 * labelKey 故意放宽成 string：settings.tab.styles / settings.tab.subtitle 这两个键
 * 由 i18n 单写者补进字典，本文件先经 t() 取文案，不能因为字典还没跟上就编译不过。
 * 字典补齐之后把 tr 换回 t 即可（见 i18n 交付单的落地说明）。
 */
const TABS: { id: TabId; labelKey: string; icon: typeof Palette }[] = [
  { id: "appearance", labelKey: "settings.tab.appearance", icon: Palette },
  { id: "notify", labelKey: "settings.tab.notify", icon: Bell },
  { id: "keymap", labelKey: "settings.tab.keymap", icon: Keyboard },
  { id: "storage", labelKey: "settings.tab.storage", icon: Database },
  { id: "model", labelKey: "settings.tab.model", icon: Sparkles },
  { id: "download", labelKey: "settings.tab.download", icon: Download },
  { id: "styles", labelKey: "settings.tab.styles", icon: Paintbrush },
  { id: "subtitle", labelKey: "settings.tab.subtitle", icon: Captions },
  { id: "clip", labelKey: "settings.tab.clip", icon: Scissors },
  { id: "about", labelKey: "settings.tab.about", icon: Info },
];

/**
 * 深链入口：#/settings?tab=<id> 进设置页直接落在指定 Tab，认不出的值一律回落
 * appearance，不抛错。页内跳转（字幕设置组的「跳到样式页」）走 setTab，不靠改 hash
 * —— 本函数只在挂载时读一次。
 */
function readInitialTab(): TabId {
  try {
    const raw = window.location.hash.replace(/^#\/?/, "");
    const query = raw.split("?")[1] ?? "";
    const wanted = new URLSearchParams(query).get("tab");
    return TAB_IDS.find((id) => id === wanted) ?? "appearance";
  } catch {
    return "appearance";
  }
}

const KEYMAP_OPTIONS = ["premiere", "resolve", "capcut"];
const QUALITY_OPTIONS = ["4K", "1080P+", "1080P", "720P", "480P"];
const QUALITY_ALIASES: Record<string, string> = {
  "4k": "4K",
  "1080p+": "1080P+",
  "1080p": "1080P",
  "720p": "720P",
  "480p": "480P",
  best: "1080P",
  "360p": "480P",
};
const SOUND_OPTIONS: { value: SoundMode; labelKey: I18nKey }[] = [
  { value: "all", labelKey: "settings.sound.all" },
  { value: "background", labelKey: "settings.sound.background" },
  { value: "muted", labelKey: "settings.sound.muted" },
];
const SOUND_STYLE_OPTIONS: { value: SoundStyle; labelKey: I18nKey }[] = [
  { value: "chime", labelKey: "settings.sound.style.chime" },
  { value: "marimba", labelKey: "settings.sound.style.marimba" },
  { value: "tap", labelKey: "settings.sound.style.tap" },
];

/** AI 总结输出语言（llm.summary_language）；取值与后端 SUMMARY_LANGUAGES 一一对应。 */
const SUMMARY_LANGUAGE_OPTIONS: { value: string; labelKey: I18nKey }[] = [
  { value: "follow_ui", labelKey: "settings.llm.summaryLanguage.follow_ui" },
  { value: "source", labelKey: "settings.llm.summaryLanguage.source" },
  { value: "zh-CN", labelKey: "settings.llm.summaryLanguage.zh-CN" },
  { value: "en-US", labelKey: "settings.llm.summaryLanguage.en-US" },
];

const MOTION_PRESET_LABEL_KEYS: Record<MotionPreset, I18nKey> = {
  crisp: "settings.motionPreset.crisp",
  balanced: "settings.motionPreset.balanced",
  bouncy: "settings.motionPreset.bouncy",
};

const SKIN_LABEL_KEYS: Record<SkinChoice, I18nKey> = {
  studio: "settings.skin.studio",
  ark: "settings.skin.ark",
  exhibition: "settings.skin.exhibition",
  system: "settings.skin.system",
};

const KEYMAP_LABEL_KEYS: Record<string, I18nKey> = {
  premiere: "settings.keymap.premiere",
  resolve: "settings.keymap.resolve",
  capcut: "settings.keymap.capcut",
};

const STORAGE_ROWS: { key: string; titleKey: I18nKey }[] = [
  { key: "media_root", titleKey: "settings.storage.media" },
  { key: "cache_root", titleKey: "settings.storage.cache" },
  { key: "models_root", titleKey: "settings.storage.models" },
  { key: "ffmpeg_dir", titleKey: "settings.storage.ffmpeg" },
  { key: "export_dir", titleKey: "settings.storage.export" },
];

function PrefRow({ title, hint, children }: { title: string; hint?: string; children: ReactNode }): ReactNode {
  return (
    <div className="styles__card">
      <span className="styles__card-text">
        <span className="styles__card-title">{title}</span>
        {hint ? <span className="styles__card-hint">{hint}</span> : null}
      </span>
      <span className="styles__card-control">{children}</span>
    </div>
  );
}

export function SettingsPage(): ReactNode {
  const prefs = useDesktopShellPrefs();
  const customAccent = useAccentPreference();
  const [tab, setTab] = useState<TabId>(() => readInitialTab());
  const [devTools, setDevTools] = useState<boolean>(false);
  const [keymap, setKeymap] = useState<string>("premiere");
  const [splashEnabled, setSplashEnabled] = useState<boolean>(() => readSplashEnabled());
  const [previewSplash, setPreviewSplash] = useState<boolean>(false);
  const [message, setMessage] = useState<string>("");
  const [error, setError] = useState<string>("");
  const [legacyBusy, setLegacyBusy] = useState<boolean>(false);
  const [legacyIncludeCredential, setLegacyIncludeCredential] = useState<boolean>(false);
  const [legacyResult, setLegacyResult] = useState<Obj | null>(null);
  const [downloadDraft, setDownloadDraft] = useState<Obj>({ quality: "1080P", proxy: "", youtube_cookies_file: "", yt_dlp_path: "", quality_downgrade_policy: "block", bili_subtitle_mode: "human_then_ai" });
  const [providersVersion, setProvidersVersion] = useState<number>(0);

  /** 已在设置页时跳 #/settings?tab=<id> 也要跟着切 Tab。 */
  useEffect(() => {
    const onHashChange = (): void => {
      setTab(readInitialTab());
    };
    window.addEventListener("hashchange", onHashChange);
    return () => {
      window.removeEventListener("hashchange", onHashChange);
    };
  }, []);

  const settingsState = useAsyncData(async () => asRecord(await callRawRpc("app.settings.get")), []);
  const prefsState = useAsyncData(async () => asRecord(await callRawRpc("app.desktop_prefs.get")), []);
  const appInfoState = useAsyncData(async () => asRecord(await callRawRpc("app.info")), []);

  useEffect(() => {
    const download = asRecord(settingsState.data?.download);
    setDownloadDraft({
      quality: pickString(download, ["quality"]) || "1080P",
      proxy: pickString(download, ["proxy"]),
      youtube_cookies_file: pickString(download, ["youtube_cookies_file"]),
      yt_dlp_path: pickString(download, ["yt_dlp_path"]),
      quality_downgrade_policy: pickString(download, ["quality_downgrade_policy"]) || "block",
      bili_subtitle_mode: pickString(download, ["bili_subtitle_mode"]) || "human_then_ai",
    });
  }, [settingsState.data]);

  useEffect(() => {
    if (!prefsState.data) return;
    setDevTools(Boolean(prefsState.data.dev_tools_visible));
    const preset = pickString(prefsState.data, ["keymap_preset"]);
    if (preset) setKeymap(preset);
  }, [prefsState.data]);

  const settings = settingsState.data ?? {};
  const storage = asRecord(settings.storage);
  const llm = asRecord(settings.llm);
  const summaryLanguage = pickString(llm, ["summary_language"]) || "follow_ui";
  /** 只提交 llm.summary_language 一格：后端 apply() 是深合并，不会冲掉 providers。 */
  const saveSummaryLanguage = (next: string): void => {
    void callRawRpc("app.settings.put", { values: { llm: { summary_language: next } } })
      .then(() => {
        settingsState.reload();
        notify(t("settings.llm.summaryLanguage.saved"));
      })
      .catch(fail);
  };
  const legacyInfo = asRecord(appInfoState.data?.legacy_import);
  const legacyAvailable = legacyInfo.available === true;
  const legacyCompleted = legacyInfo.completed === true;
  const legacySourceDir = pickString(legacyInfo, ["source_dir"]);
  const legacyHasCredential = legacyInfo.has_credential === true;
  const legacyVisible = legacyAvailable || legacyCompleted;
  const legacyTables = asRecord(legacyResult?.imported_tables);
  const legacyTableRows = Object.keys(legacyTables).map((name) => ({ name, count: pickNumber(legacyTables, [name]) ?? 0 }));
  const legacyImportedTableNames = legacyTableRows.filter((row) => row.count > 0);
  const legacyRowTotal = legacyTableRows.reduce((total, row) => total + row.count, 0);
  const legacyTableDetail = legacyImportedTableNames.map((row) => `${row.name} ${row.count}`).join(" · ");
  const notify = (text: string): void => {
    setError("");
    setMessage(text);
  };

  const fail = (caught: unknown): void => {
    setMessage("");
    setError(resolveUnknownError(caught));
  };

  const savePref = (patch: Record<string, unknown>): void => {
    void callRawRpc("app.desktop_prefs.put", patch).then(() => notify(t("settings.saved"))).catch(fail);
  };

  /**
   * `app.settings.put` 返回的 `restart` 是「需要重启才生效的段名数组」。
   * 空数组在 JS 里是 truthy，直接 `result.restart ? ...` 会把「改完即生效」
   * 写成「重开程序后生效」——`storage.ffmpeg_dir` 就是这种（后端会热重建 FFmpeg）。
   * 所以这里必须按长度判，不能按真假判。
   */
  const savedMessageFor = (result: Obj): string => {
    const restart = result.restart;
    const needsRestart = Array.isArray(restart) ? restart.length > 0 : Boolean(restart);
    return needsRestart ? t("settings.savedRestart") : t("settings.saved");
  };

  const pickDir = (key: string): void => {
    void (async () => {
      try {
        const picked = asRecord(await callRawRpc("fs.pick", { kind: "dir" }));
        const path = pickString(picked, ["path"]);
        if (!path) return;
        const nextStorage = { ...storage, [key]: path };
        const result = asRecord(await callRawRpc("app.settings.put", { values: { storage: nextStorage } }));
        settingsState.reload();
        notify(savedMessageFor(result));
      } catch (caught) {
        fail(caught);
      }
    })();
  };

  /**
   * 在资源管理器里打开某一项 storage 路径。用户设完目录最想做的就是去看一眼里面
   * 有什么；让他自己从「我的电脑」一级级点进去等于白设。
   */
  const revealDir = (path: string): void => {
    if (!path) return;
    void callRawRpc("fs.reveal", { path }).catch(fail);
  };

  /**
   * 清除某一项 storage 路径：写空串 = 回到「用默认位置」。
   * 后端 `storage.ffmpeg_dir` 留空时按默认顺序找 ffmpeg，并在保存后热重建 FFmpeg
   * 实例（`service._reload_ffmpeg_if_needed`），所以 `restart` 是空数组 —— 不许
   * 在这里写「重开程序后生效」。
   */
  const clearDir = (key: string): void => {
    void (async () => {
      try {
        const nextStorage = { ...storage, [key]: "" };
        const result = asRecord(await callRawRpc("app.settings.put", { values: { storage: nextStorage } }));
        settingsState.reload();
        notify(savedMessageFor(result));
      } catch (caught) {
        fail(caught);
      }
    })();
  };

  const saveDownload = (patch: Record<string, string>): void => {
    const next = { ...downloadDraft, ...patch };
    setDownloadDraft(next);
    void callRawRpc("app.settings.put", { values: { download: next } })
      .then((raw) => {
        settingsState.reload();
        notify(savedMessageFor(asRecord(raw)));
      })
      .catch(fail);
  };

  const pickYoutubeCookies = (): void => {
    void (async () => {
      try {
        const [path] = resolvePickedPaths(await callRawRpc("fs.pick", { kind: "file" }));
        if (!path) return;
        saveDownload({ youtube_cookies_file: path });
      } catch (caught) {
        fail(caught);
      }
    })();
  };

  /**
   * yt-dlp 可执行文件路径：与 cookies.txt 同一条链路（fs.pick → app.settings.put），
   * 只是这里选的是文件不是目录，所以走 `kind: "file"` + `resolvePickedPaths`。
   */
  const pickYtDlp = (): void => {
    void (async () => {
      try {
        const [path] = resolvePickedPaths(await callRawRpc("fs.pick", { kind: "file" }));
        if (!path) return;
        saveDownload({ yt_dlp_path: path });
      } catch (caught) {
        fail(caught);
      }
    })();
  };

  const runLegacyImport = (): void => {
    setLegacyBusy(true);
    setLegacyResult(null);
    setMessage("");
    setError("");
    const params: { include_credential?: boolean } = {};
    if (legacyHasCredential && legacyIncludeCredential) params.include_credential = true;
    void callRawRpc("app.legacy_import.run", params)
      .then((raw) => {
        setLegacyResult(asRecord(raw));
        settingsState.reload();
        appInfoState.reload();
      })
      .catch(fail)
      .finally(() => setLegacyBusy(false));
  };

  const previewSound = (kind: ChimeKind = "success", style?: SoundStyle): void => {
    if (prefs.soundMode === "muted") return;
    playNotificationChime(kind, style ?? prefs.soundStyle);
  };

  const renderAppearance = (): ReactNode => (
    <div className="styles__cards" data-testid="settings-appearance">
      <div className="styles__group">
      <div className="styles__card" data-testid="settings-language">
        <span className="styles__card-text">
          <span className="styles__card-title">{t("settings.language.title")}</span>
          <span className="styles__card-hint">{t("settings.language.hint")}</span>
        </span>
        <span className="styles__card-control"><span className="settings-sound" role="radiogroup" aria-label={t("settings.language.title")}>
          <button
            type="button"
            role="radio"
            aria-checked={prefs.language === "zh-CN"}
            className="settings-choice"
            data-active={prefs.language === "zh-CN" ? "true" : "false"}
            data-testid="settings-language-zh"
            onClick={() => setLanguagePreference("zh-CN")}
          >
            {t("settings.language.zhCN")}
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={prefs.language === "en-US"}
            className="settings-choice"
            data-active={prefs.language === "en-US" ? "true" : "false"}
            data-testid="settings-language-en"
            onClick={() => setLanguagePreference("en-US")}
          >
            {t("settings.language.enUS")}
          </button>
        </span></span>
      </div>
      <div className="styles__card styles__card--stack">
        <span className="styles__card-text">
          <span className="styles__card-title">{t("settings.skin.title")}</span>
          <span className="styles__card-hint">{t("settings.skin.hint")}</span>
        </span>
        <div className="settings-skins" role="radiogroup" aria-label={t("settings.skin.title")}>
          {SKIN_OPTIONS.map((option) => {
            const active = prefs.skin === option.value;
            return (
              <button
                key={option.value}
                type="button"
                role="radio"
                aria-checked={active}
                className="settings-skin"
                data-active={active ? "true" : "false"}
                data-testid={`settings-skin-${option.value}`}
                onClick={() => setSkinPreference(option.value as SkinChoice)}
              >
                <span className="settings-skin__swatch" data-skin={option.value} aria-hidden="true" />
                <span className="settings-skin__label">{t(SKIN_LABEL_KEYS[option.value as SkinChoice])}</span>
              </button>
            );
          })}
        </div>
      </div>
      <div className="styles__card styles__card--stack" data-testid="settings-accent">
        <span className="styles__card-text">
          <span className="styles__card-title">{t("settings.accent.title")}</span>
          <span className="styles__card-hint">{t("settings.accent.hint")}</span>
        </span>
        <div className="settings-accent">
          <div className="settings-accent__swatches" role="group" aria-label={t("settings.accent.title")}>
            {ACCENT_PRESETS.map((preset) => {
              const presetHex = readCssVarColorHex(preset.cssVar);
              const active = Boolean(customAccent && presetHex && customAccent === presetHex);
              return (
                <button
                  key={preset.id}
                  type="button"
                  className="wb-accent-swatch"
                  data-active={active ? "true" : "false"}
                  data-testid={`settings-accent-${preset.id}`}
                  aria-label={t(preset.labelKey)}
                  title={t(preset.labelKey)}
                  style={{ backgroundColor: `var(${preset.cssVar})` }}
                  onClick={() => {
                    const resolved = readCssVarColorHex(preset.cssVar);
                    if (resolved) setAccentPreference(resolved);
                  }}
                />
              );
            })}
          </div>
          <label className="settings-accent__custom">
            <input
              type="color"
              className="wb-accent-input"
              data-testid="settings-accent-picker"
              aria-label={t("theme.accent.custom")}
              value={(customAccent ?? readEffectiveAccentHex()) || undefined}
              onChange={(event) => setAccentPreference(event.target.value)}
            />
            <span className="wb-mono">{customAccent ?? readEffectiveAccentHex()}</span>
          </label>
          {customAccent ? (
            <button
              type="button"
              className="wb-button wb-button--secondary"
              data-testid="settings-accent-reset"
              onClick={() => setAccentPreference(null)}
            >
              <RotateCcw size={13} /> {t("theme.accent.reset")}
            </button>
          ) : null}
        </div>
      </div>
      </div>
      <div className="styles__group">
      <PrefRow title={t("settings.splash.title")} hint={t("settings.splash.hint")}>
        <div className="settings-splash-controls">
          <button
            type="button"
            className="wb-button wb-button--secondary"
            data-testid="settings-splash-preview"
            onClick={() => setPreviewSplash(true)}
          >
            {t("settings.splash.preview")}
          </button>
          <label className="wb-switch">
            <input
              type="checkbox"
              data-testid="settings-splash"
              checked={splashEnabled}
              onChange={(event) => {
                const next = event.target.checked;
                setSplashEnabled(next);
                writeSplashEnabled(next);
              }}
            />
            <span className="wb-switch__track" aria-hidden="true"><span className="wb-switch__thumb" /></span>
          </label>
        </div>
      </PrefRow>
      <PrefRow title={t("settings.mica.title")} hint={t("settings.mica.hint")}>
        <label className="wb-switch">
          <input type="checkbox" data-testid="settings-mica" checked={prefs.micaEnabled} onChange={(event) => setMicaEnabled(event.target.checked)} />
          <span className="wb-switch__track" aria-hidden="true"><span className="wb-switch__thumb" /></span>
        </label>
      </PrefRow>
      <PrefRow title={t("settings.motionPreset.title")} hint={t("settings.motionPreset.hint")}>
        <Select
          value={prefs.motionPreset}
          onValueChange={(value) => setMotionPreset(value as MotionPreset)}
          options={MOTION_PRESETS.map((value) => ({ value, label: t(MOTION_PRESET_LABEL_KEYS[value]) }))}
          ariaLabel={t("settings.motionPreset.title")}
          triggerTestId="settings-motion-preset"
        />
      </PrefRow>
      <PrefRow title={t("settings.motion.title")} hint={t("settings.motion.hint")}>
        <label className="wb-switch">
          <input type="checkbox" data-testid="settings-motion" checked={prefs.reducedMotion} onChange={(event) => setReducedMotion(event.target.checked)} />
          <span className="wb-switch__track" aria-hidden="true"><span className="wb-switch__thumb" /></span>
        </label>
      </PrefRow>
      <PrefRow title={t("settings.dev.title")} hint={t("settings.dev.hint")}>
        <label className="wb-switch">
          <input
            type="checkbox"
            data-testid="settings-dev"
            checked={devTools}
            onChange={(event) => {
              setDevTools(event.target.checked);
              savePref({ dev_tools_visible: event.target.checked });
            }}
          />
          <span className="wb-switch__track" aria-hidden="true"><span className="wb-switch__thumb" /></span>
        </label>
      </PrefRow>
      </div>
    </div>
  );

  const renderNotify = (): ReactNode => {
    const soundMuted = prefs.soundMode === "muted";
    return (
      <div className="styles__cards" data-testid="settings-notify">
        <div className="styles__card styles__card--stack">
          <span className="styles__card-text">
            <span className="styles__card-title">{t("settings.sound.title")}</span>
            <span className="styles__card-hint">{t("settings.sound.hint")}</span>
          </span>
          <div className="settings-sound" role="radiogroup" aria-label={t("settings.sound.title")}>
            {SOUND_OPTIONS.map((option) => (
              <button
                key={option.value}
                type="button"
                role="radio"
                aria-checked={prefs.soundMode === option.value}
                className="settings-choice"
                data-active={prefs.soundMode === option.value ? "true" : "false"}
                data-testid={`settings-sound-${option.value}`}
                onClick={() => setSoundMode(option.value)}
              >
                {t(option.labelKey)}
              </button>
            ))}
          </div>
        </div>
        <div className="styles__card styles__card--stack">
          <span className="styles__card-text">
            <span className="styles__card-title">{t("settings.sound.style.title")}</span>
            <span className="styles__card-hint">{soundMuted ? t("settings.sound.mutedHint") : t("settings.sound.style.hint")}</span>
          </span>
          <div className="settings-sound" role="radiogroup" aria-label={t("settings.sound.style.title")}>
            {SOUND_STYLE_OPTIONS.map((option) => (
              <button
                key={option.value}
                type="button"
                role="radio"
                aria-checked={prefs.soundStyle === option.value}
                className="settings-choice"
                data-active={prefs.soundStyle === option.value ? "true" : "false"}
                data-testid={`settings-sound-style-${option.value}`}
                onClick={() => {
                  setSoundStyle(option.value);
                  if (!soundMuted) playNotificationChime("success", option.value);
                }}
              >
                {t(option.labelKey)}
              </button>
            ))}
          </div>
          <div className="settings-actions">
            <button
              type="button"
              className="wb-button wb-button--secondary"
              disabled={soundMuted}
              onClick={() => previewSound("success")}
              data-testid="settings-sound-preview"
            >
              <Volume2 size={14} /> {t("settings.sound.previewSuccess")}
            </button>
            <button
              type="button"
              className="wb-button wb-button--secondary"
              disabled={soundMuted}
              onClick={() => previewSound("error")}
              data-testid="settings-sound-preview-error"
            >
              <Volume2 size={14} /> {t("settings.sound.previewError")}
            </button>
            <button
              type="button"
              className="wb-button wb-button--secondary"
              disabled={soundMuted}
              onClick={() => previewSound("action")}
              data-testid="settings-sound-preview-action"
            >
              <Volume2 size={14} /> {t("settings.sound.previewAction")}
            </button>
          </div>
        </div>
        <PrefRow title={t("settings.autoCheckUpdates.title")} hint={t("settings.autoCheckUpdates.hint")}>
          <label className="wb-switch">
            <input
              type="checkbox"
              data-testid="settings-auto-check-updates"
              aria-label={t("settings.autoCheckUpdates.title")}
              checked={prefs.autoCheckUpdates}
              onChange={(event) => setAutoCheckUpdates(event.target.checked)}
            />
            <span className="wb-switch__track" aria-hidden="true"><span className="wb-switch__thumb" /></span>
          </label>
        </PrefRow>
      </div>
    );
  };

  const renderKeymap = (): ReactNode => (
    <div className="styles__cards" data-testid="settings-keymap">
      <PrefRow title={t("settings.keymap.title")} hint={t("settings.keymap.hint")}>
        <Select
          value={keymap}
          onValueChange={(value) => {
            setKeymap(value);
            savePref({ keymap_preset: value });
          }}
          options={KEYMAP_OPTIONS.map((value) => ({ value, label: t(KEYMAP_LABEL_KEYS[value] ?? "settings.keymap.premiere") }))}
          ariaLabel={t("settings.keymap.title")}
          triggerTestId="settings-keymap-select"
        />
      </PrefRow>
      <PrefRow title={t("settings.keymap.custom.title")} hint={t("settings.keymap.custom.hint")}>
        <span className="wb-mono">{Object.keys(asRecord(prefsState.data?.custom_keymaps)).length}</span>
      </PrefRow>
    </div>
  );

  const renderStorage = (): ReactNode => (
    <div className="styles__cards" data-testid="settings-storage">
      {STORAGE_ROWS.map((row) => {
        const value = pickString(storage, [row.key]);
        return (
          <PrefRow key={row.key} title={t(row.titleKey)} hint={value ? truncatePathMiddle(value, 64) : t("settings.storage.unset")}>
            <span className="settings-actions">
              <button type="button" className="wb-button wb-button--secondary" onClick={() => pickDir(row.key)} data-testid={`settings-pick-${row.key}`}>
                <FolderOpen size={14} /> {t("settings.storage.browse")}
              </button>
              {/* 路径非空时给一个「打开目录」：用户设完目录最想做的事是去看一眼里面有什么，
                  让他自己去资源管理器里一级级点进去等于白设。空路径不渲染，避免点开一个不存在的目录。 */}
              {value ? (
                <button type="button" className="wb-button wb-button--secondary" onClick={() => revealDir(value)} data-testid={`settings-reveal-${row.key}`}>
                  <FolderSearch size={14} /> {t("settings.storage.reveal")}
                </button>
              ) : null}
              {/* 只有 ffmpeg_dir 有「清除」：留空会回落到安装包自带的那份，后端保存后热重建 FFmpeg，不需要重启。 */}
              {row.key === "ffmpeg_dir" ? (
                <button type="button" className="wb-button wb-button--secondary" onClick={() => clearDir(row.key)} data-testid="settings-clear-ffmpeg_dir">
                  {t("settings.storage.ffmpegDir.clear")}
                </button>
              ) : null}
            </span>
          </PrefRow>
        );
      })}
      <PrefRow title={t("settings.storage.retention")} hint={t("settings.storage.retention.hint")}>
        <span className="wb-mono">
          {t("settings.storage.retention.value", {
            source: pickNumber(asRecord(storage.retention), ["source_days"]) ?? 0,
            audio: pickNumber(asRecord(storage.retention), ["audio_days"]) ?? 0,
            frames: pickNumber(asRecord(storage.retention), ["frames_days"]) ?? 0,
          })}
        </span>
      </PrefRow>
      {legacyVisible ? (
        <div className="styles__card styles__card--stack" data-testid="settings-legacy-import">
          <span className="styles__card-text">
            <span className="styles__card-title">{t("settings.legacy_import.title")}</span>
            {legacyCompleted ? (
              <span className="styles__card-hint" data-testid="settings-legacy-import-completed">
                {t("settings.legacy_import.done")}
              </span>
            ) : (
              <span className="styles__card-hint">{t("settings.legacy_import.idle")}</span>
            )}
            {legacyAvailable && legacySourceDir ? (
              <span className="styles__card-hint" data-testid="settings-legacy-import-source">
                {t("settings.legacy_import.hint", { path: legacySourceDir })}
              </span>
            ) : null}
            {legacyResult ? (
              <>
                <span className="styles__card-hint" data-testid="settings-legacy-import-result">
                  {t("settings.legacy_import.result", { tables: legacyImportedTableNames.length, rows: legacyRowTotal })}
                </span>
                {legacyTableDetail ? (
                  <span className="styles__card-hint" data-testid="settings-legacy-import-tables">{legacyTableDetail}</span>
                ) : null}
                {legacyResult.credential_imported === true ? (
                  <span className="styles__card-hint" data-testid="settings-legacy-import-credential-result">
                    {t("settings.legacy_import.credentialImported")}
                  </span>
                ) : null}
              </>
            ) : null}
          </span>
          {legacyAvailable && !legacyCompleted ? (
            <div className="settings-actions">
              {legacyHasCredential ? (
                <label className="wb-switch" data-testid="settings-legacy-import-credential-label">
                  <input
                    type="checkbox"
                    data-testid="settings-legacy-import-credential"
                    checked={legacyIncludeCredential}
                    onChange={(event) => setLegacyIncludeCredential(event.target.checked)}
                  />
                  <span className="wb-switch__track" aria-hidden="true"><span className="wb-switch__thumb" /></span>
                  <span className="styles__card-hint">{t("settings.legacy_import.credential")}</span>
                </label>
              ) : null}
              <button
                type="button"
                className="wb-button wb-button--secondary"
                disabled={legacyBusy}
                onClick={runLegacyImport}
                data-testid="settings-legacy-import-run"
              >
                {legacyBusy ? t("settings.legacy_import.running") : t("settings.legacy_import.action")}
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
      {/* 组 6：保留天数（上面那行只读摘要就是它的读数）。 */}
      <StorageRetentionSection onSaved={settingsState.reload} />
    </div>
  );

  const renderDownload = (): ReactNode => (
    <div className="styles__cards" data-testid="settings-download">
      <BiliAccountCard mode="settings" />
      <div className="styles__group">
      <PrefRow title={t("settings.download.quality")} hint={t("settings.download.quality.hint")}>
        <Select
          value={(() => {
            const raw = pickString(downloadDraft, ["quality"]);
            return QUALITY_OPTIONS.includes(raw) ? raw : QUALITY_ALIASES[raw.toLowerCase()] || "1080P";
          })()}
          onValueChange={(value) => saveDownload({ quality: value })}
          options={QUALITY_OPTIONS.map((value) => ({ value, label: value }))}
          ariaLabel={t("settings.download.quality")}
          triggerTestId="settings-download-quality"
        />
      </PrefRow>
      <PrefRow title={t("settings.download.qualityPolicy")} hint={t("settings.download.qualityPolicy.hint")}>
        <Select
          value={pickString(downloadDraft, ["quality_downgrade_policy"]) === "warn" ? "warn" : "block"}
          onValueChange={(value) => saveDownload({ quality_downgrade_policy: value })}
          options={[
            { value: "block", label: t("settings.download.qualityPolicy.block") },
            { value: "warn", label: t("settings.download.qualityPolicy.warn") },
          ]}
          ariaLabel={t("settings.download.qualityPolicy")}
          triggerTestId="settings-download-quality-policy"
        />
      </PrefRow>
      <PrefRow title={t("settings.download.biliSubs")} hint={t("settings.download.biliSubs.hint")}>
        <Select
          value={(() => {
            const raw = pickString(downloadDraft, ["bili_subtitle_mode"]);
            return raw === "human_only" || raw === "off" ? raw : "human_then_ai";
          })()}
          onValueChange={(value) => saveDownload({ bili_subtitle_mode: value })}
          options={[
            { value: "human_then_ai", label: t("settings.download.biliSubs.humanThenAi") },
            { value: "human_only", label: t("settings.download.biliSubs.humanOnly") },
            { value: "off", label: t("settings.download.biliSubs.off") },
          ]}
          ariaLabel={t("settings.download.biliSubs")}
          triggerTestId="settings-download-bili-subs"
        />
      </PrefRow>
      <PrefRow title={t("settings.download.proxy")} hint={t("settings.download.proxy.hint")}>
        <input
          className="wb-input"
          data-testid="settings-download-proxy"
          value={pickString(downloadDraft, ["proxy"])}
          placeholder="http://127.0.0.1:8080"
          onChange={(event) => setDownloadDraft((current) => ({ ...current, proxy: event.target.value }))}
        />
      </PrefRow>
      <PrefRow
        title={t("settings.download.youtubeCookies")}
        hint={pickString(downloadDraft, ["youtube_cookies_file"]) ? truncatePathMiddle(pickString(downloadDraft, ["youtube_cookies_file"]), 64) : t("settings.download.unset")}
      >
        <span className="settings-actions">
          <button type="button" className="wb-button wb-button--secondary" onClick={pickYoutubeCookies} data-testid="settings-download-cookies-pick">
            <FolderOpen size={14} /> {t("settings.download.browse")}
          </button>
          <button type="button" className="wb-button wb-button--secondary" onClick={() => saveDownload({ youtube_cookies_file: "" })} data-testid="settings-download-cookies-clear">
            {t("settings.download.clear")}
          </button>
        </span>
      </PrefRow>
      <PrefRow
        title={t("settings.download.ytdlp.title")}
        hint={pickString(downloadDraft, ["yt_dlp_path"]) ? truncatePathMiddle(pickString(downloadDraft, ["yt_dlp_path"]), 64) : t("settings.storage.unset")}
      >
        <span className="settings-actions">
          <button type="button" className="wb-button wb-button--secondary" onClick={pickYtDlp} data-testid="settings-download-ytdlp-pick">
            <FolderOpen size={14} /> {t("settings.download.ytdlp.pick")}
          </button>
          <button type="button" className="wb-button wb-button--secondary" onClick={() => saveDownload({ yt_dlp_path: "" })} data-testid="settings-download-ytdlp-clear">
            {t("settings.download.ytdlp.clear")}
          </button>
        </span>
      </PrefRow>
      </div>
      <div className="settings-actions settings-download-save">
        <button type="button" className="wb-button wb-button--primary" onClick={() => saveDownload({})} data-testid="settings-download-save">
          <Save size={14} /> {t("settings.download.save")}
        </button>
      </div>
      {/* 组 5：后端探测、目录模板、cookies 来源、bbdown 路径这些低频项收在下面。 */}
      <DownloadAdvancedSection />
    </div>
  );

  /**
   * 模型 Tab：大模型服务商与语音模型两块都复用首启向导的同一套组件。
   *
   * 这里不再手搓服务商表单：那样会让 llm.providers 出现第二个写者，而探测四态、
   * 厂商预设、llm.test 归因、llm.models 拉列表只有 LlmProviderToolkit 一份实现。
   * 组件自己读 app.settings.get / 自己写回，本页只负责在它改完之后重读一次设置。
   */
  const renderModel = (): ReactNode => (
    <div className="settings__stack" data-testid="settings-model">
      <div className="styles__cards">
        <PrefRow title={t("settings.llm.summaryLanguage.title")} hint={t("settings.llm.summaryLanguage.hint")}>
          <Select
            value={summaryLanguage}
            onValueChange={saveSummaryLanguage}
            options={SUMMARY_LANGUAGE_OPTIONS.map((item) => ({ value: item.value, label: t(item.labelKey) }))}
            ariaLabel={t("settings.llm.summaryLanguage.title")}
            triggerTestId="settings-summary-language"
          />
        </PrefRow>
      </div>
      <LlmProviderToolkit
        mode="settings"
        onProvidersChanged={() => {
          settingsState.reload();
          setProvidersVersion((version) => version + 1);
        }}
      />
      {/* 组 3（ASR 参数 + 模型管理）与组 4（大模型高级参数）都挂模型 Tab：
          这两块和上面的服务商卡片同属「模型」，单开 Tab 只会把 9 项撑成 11 项。 */}
      <AsrSettingsSection />
      <LlmAdvancedSection refreshKey={providersVersion} />
      <McpIntegrationCard />
    </div>
  );

  const renderTab = (): ReactNode => {
    switch (tab) {
      case "appearance": return renderAppearance();
      case "notify": return renderNotify();
      case "keymap": return renderKeymap();
      case "storage": return renderStorage();
      case "model": return renderModel();
      case "download": return renderDownload();
      // 样式 Tab 由 SubtitleStyleSection 自己管 style.effective.get/put 与 400ms 防抖，
      // 这里不再包一层 state，否则同一份配置会出现两个写者。
      case "styles": return <SubtitleStyleSection />;
      case "subtitle": return <SubtitleSettingsSection onGotoStyles={() => setTab("styles")} />;
      case "clip": return <ClipSettingsSection />;
      case "about":
        return (
          <>
            <AboutSection />
            <DiagnosticsLogsSection />
          </>
        );
    }
  };

  return (
    <PageFrame testId="settings-page" className="wb-page--settings">
      <div className="settings">
        <aside className="settings__nav">
          <button
            type="button"
            className="wb-button wb-button--ghost"
            onClick={() => {
              window.location.hash = "#/";
            }}
            data-testid="settings-back"
          >
            <ArrowLeft size={14} /> {t("about.back")}
          </button>
          <div className="settings__nav-head">
            <span className="settings__nav-title">{t("settings.title")}</span>
          </div>
          <nav className="settings__tabs" aria-label={t("settings.title")}>
            {TABS.map((item) => {
              const Icon = item.icon;
              return (
                <button key={item.id} type="button" className="settings__tab" data-active={tab === item.id ? "true" : "false"} onClick={() => setTab(item.id)} data-testid={`settings-tab-${item.id}`}>
                  <Icon size={15} /> {tKey(item.labelKey)}
                </button>
              );
            })}
          </nav>
          <div className="settings__nav-foot">
            <Plug size={13} />
            <span>{t("settings.runtime")}</span>
          </div>
        </aside>
        <section className="settings__body">
          <header className="settings__head">
            <h1 className="settings__title">{tKey(TABS.find((item) => item.id === tab)?.labelKey ?? "settings.title")}</h1>
            {message ? <span className="settings__saved" data-testid="settings-message">{message}</span> : null}
          </header>
          {error ? <ErrorLine message={error} /> : null}
          {settingsState.error ? <ErrorLine message={settingsState.error} /> : null}
          {settingsState.loading ? <div className="wb-page__empty-inline">{t("page.loading")}</div> : renderTab()}
        </section>
      </div>
      {previewSplash ? <LaunchSplash forcePlay onDone={() => setPreviewSplash(false)} /> : null}
    </PageFrame>
  );
}
