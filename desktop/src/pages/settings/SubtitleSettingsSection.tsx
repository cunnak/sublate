/**
 * SubtitleSettingsSection.tsx —— 设置页 · 字幕与术语（组 1）+ 性能与缓存（组 2）。
 * ---------------------------------------------------------------------------
 * 组 1：术语表（glossary.get / put / import_csv / export_csv）+ 翻译目标/双语/版式
 *       + 自动术语 + 断句优化与自动应用。
 * 组 2：翻译并发、AI 缓存开关与 TTL、断句阈值（折叠）、字幕缓存与总结笔记缓存的
 *       真实占用与清空。
 *
 * 所有写入都是 **最小嵌套补丁**（如 { subtitle: { concurrency: 3 } }）：后端
 * apply() 是深合并，整段回写会把没在这一屏上的字段（尤其 llm.providers[].api_key）
 * 一起冲掉。样式只取既有类名，不新增渐变/发光。
 */
import { useEffect, useState, type ReactNode } from "react";
import { FileDown, FileUp, FolderOpen, Paintbrush, Save, Trash2 } from "lucide-react";

import { t, type I18nKey } from "../../i18n";
import { resolveUnknownError } from "../../i18n/error-message";
import { callRawRpc } from "../../system/rpc";
import { DraftNumberInput } from "./DraftInput";
import { resolvePickedPaths } from "../../system/pick-result";
import { Select } from "../../components/ui/Select";
import {
  asRecord,
  ErrorLine,
  formatBytes,
  pickNumber,
  pickString,
  useAsyncData,
  type Obj,
} from "../business-shared";

/**
 * 动态键入口：键名在运行时拼出来（下拉选项、字段表、标签元数据），
 * 编译期校验不到。静态键一律直接用 t()；只有拼接键走这里。
 * 它不是第二套 i18n，也不能被静态键借用。
 */
function tKey(key: string, vars?: Record<string, string | number>): string {
  return t(key as I18nKey, vars);
}


/** 新键还没进字典时也照常出中文：i18n 的 t() 对未收录 key 返回 key 本身，
 *  这里统一走一次断言，避免每个调用点写一遍 as I18nKey。 */
function Row({ title, hint, children }: { title: string; hint?: string; children: ReactNode }): ReactNode {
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

function Toggle({ testId, checked, onChange, label }: { testId: string; checked: boolean; onChange: (next: boolean) => void; label: string }): ReactNode {
  return (
    <label className="wb-switch" aria-label={label}>
      <input type="checkbox" data-testid={testId} checked={checked} onChange={(event) => onChange(event.target.checked)} />
      <span className="wb-switch__track" aria-hidden="true"><span className="wb-switch__thumb" /></span>
    </label>
  );
}

const TARGET_OPTIONS = ["auto", "zh", "en", "ja"];
const LAYOUT_OPTIONS = ["original_top", "translated_top", "original_only", "translated_only"];

/**
 * onGotoStyles：跳到「样式」Tab。外观项（字体/字号/描边/阴影/位置）归
 * SubtitleStyleSection 管，那一屏自己持有 style.effective.get/put 与防抖，
 * 这里不复制一份状态，只把控制权交回设置页的 tab state。
 */
export function SubtitleSettingsSection({ onGotoStyles }: { onGotoStyles: () => void }): ReactNode {
  const settingsState = useAsyncData(async () => asRecord(await callRawRpc("app.settings.get")), []);
  const glossaryState = useAsyncData(async () => asRecord(await callRawRpc("glossary.get")), []);
  const cacheState = useAsyncData(async () => asRecord(await callRawRpc("subtitle.cache.stats")), []);
  const notesState = useAsyncData(async () => asRecord(await callRawRpc("summary.notes.stats")), []);

  const [glossaryText, setGlossaryText] = useState<string>("");
  const [busy, setBusy] = useState<string>("");
  const [message, setMessage] = useState<string>("");
  const [error, setError] = useState<string>("");
  const [showSplit, setShowSplit] = useState<boolean>(false);

  useEffect(() => {
    const entries = glossaryState.data?.entries;
    if (!Array.isArray(entries)) return;
    setGlossaryText(entries.filter((item): item is string => typeof item === "string").join("\n"));
  }, [glossaryState.data]);

  const settings = settingsState.data ?? {};
  const subtitle = asRecord(settings.subtitle);
  const translate = asRecord(subtitle.translate);

  const notify = (text: string): void => {
    setError("");
    setMessage(text);
  };
  const fail = (caught: unknown): void => {
    setMessage("");
    setError(resolveUnknownError(caught));
  };

  /** 只提交本屏真正改到的那一格；后端深合并，未提交的兄弟字段保持原值。 */
  const patchSubtitle = (patch: Obj): void => {
    void callRawRpc("app.settings.put", { values: { subtitle: patch } })
      .then(() => {
        settingsState.reload();
        notify(t("settings.saved"));
      })
      .catch(fail);
  };

  const patchTranslate = (patch: Obj): void => {
    patchSubtitle({ translate: patch });
  };

  const saveGlossary = (): void => {
    const entries = glossaryText
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    setBusy("save-glossary");
    setError("");
    setMessage("");
    void callRawRpc("glossary.put", { entries })
      .then((raw) => {
        const result = asRecord(raw);
        const count = pickNumber(result, ["count"]) ?? entries.length;
        glossaryState.reload();
        notify(t("settings.subtitle.glossary.saved", { count }));
      })
      .catch(fail)
      .finally(() => setBusy(""));
  };

  const importGlossary = (): void => {
    void (async () => {
      setBusy("import-glossary");
      setError("");
      setMessage("");
      try {
        const [path] = resolvePickedPaths(await callRawRpc("fs.pick", { kind: "file" }));
        if (!path) return;
        const result = asRecord(await callRawRpc("glossary.import_csv", { path, merge: true }));
        const count = pickNumber(result, ["count"]) ?? 0;
        glossaryState.reload();
        notify(t("settings.subtitle.glossary.imported", { count }));
      } catch (caught) {
        fail(caught);
      } finally {
        setBusy("");
      }
    })();
  };

  const exportGlossary = (): void => {
    setBusy("export-glossary");
    setError("");
    setMessage("");
    void callRawRpc("glossary.export_csv", { path: "" })
      .then(async (raw) => {
        const result = asRecord(raw);
        const path = pickString(result, ["path"]);
        const count = pickNumber(result, ["count"]) ?? 0;
        if (path) {
          try {
            await callRawRpc("fs.reveal", { path });
          } catch {
            /* 打开文件夹失败不影响「已导出」这件事，路径还在提示里 */
          }
        }
        notify(t("settings.subtitle.glossary.exported", { count, path }));
      })
      .catch(fail)
      .finally(() => setBusy(""));
  };

  const clearSubtitleCache = (): void => {
    setBusy("clear-subtitle-cache");
    setError("");
    setMessage("");
    void callRawRpc("subtitle.cache.clear")
      .then((raw) => {
        const result = asRecord(raw);
        cacheState.reload();
        notify(
          t("settings.subtitle.cache.cleared", {
            removed: pickNumber(result, ["removed"]) ?? 0,
            size: formatBytes(pickNumber(result, ["freed_bytes"])),
          }),
        );
      })
      .catch(fail)
      .finally(() => setBusy(""));
  };

  const clearNotesCache = (): void => {
    setBusy("clear-notes-cache");
    setError("");
    setMessage("");
    void callRawRpc("summary.notes.clear")
      .then((raw) => {
        const removed = pickNumber(asRecord(raw), ["removed"]) ?? 0;
        notesState.reload();
        notify(t("settings.subtitle.notesCache.cleared", { removed }));
      })
      .catch(fail)
      .finally(() => setBusy(""));
  };

  const cacheFiles = pickNumber(cacheState.data ?? {}, ["files"]) ?? 0;
  const cacheBytes = pickNumber(cacheState.data ?? {}, ["bytes"]);
  const cacheExpired = pickNumber(cacheState.data ?? {}, ["expired"]) ?? 0;
  const notesEntries = pickNumber(notesState.data ?? {}, ["entries"]) ?? 0;
  /** 术语条数 = `entries` 数组长度（后端不提供 count 字段）。 */
  const glossaryCount = Array.isArray(glossaryState.data?.entries) ? glossaryState.data.entries.length : 0;
  const notesBytes = pickNumber(notesState.data ?? {}, ["bytes"]);

  const targetValue = pickString(translate, ["target"]) || "auto";
  const layoutValue = pickString(translate, ["layout"]) || "original_top";
  const concurrency = pickNumber(subtitle, ["concurrency"]) ?? 3;
  const ttlDays = pickNumber(subtitle, ["cache_ttl_days"]) ?? 7;
  const splitCjk = pickNumber(subtitle, ["split_max_cjk"]) ?? 22;
  const splitEn = pickNumber(subtitle, ["split_max_en"]) ?? 16;

  return (
    <div className="settings__stack" data-testid="settings-subtitle">
      {message ? <span className="settings__saved" data-testid="settings-subtitle-message">{message}</span> : null}
      {error ? <ErrorLine message={error} /> : null}

      <div className="styles__cards">
        <Row title={t("settings.subtitle.glossary.title")} hint={t("settings.subtitle.glossary.hint")}>
          {/*
            术语表的真实载荷是 `{entries: string[], pairs, ...}`——没有 `count` 字段。
            早先按 `pickNumber(data, ["entries","count"])` 读，两把键都不在，计数恒为 0：
            用户刚存完 3 条术语，旁边还写着 0。计数只认数组长度。
          */}
          <span className="wb-mono" data-testid="settings-glossary-count">{glossaryCount}</span>
        </Row>
        <div className="styles__card styles__card--stack">
          <span className="styles__card-text">
            <span className="styles__card-title">{t("settings.subtitle.glossary.editor")}</span>
            <span className="styles__card-hint">{t("settings.subtitle.glossary.editorHint")}</span>
          </span>
          <textarea
            className="wb-textarea"
            rows={8}
            spellCheck={false}
            data-testid="settings-glossary-editor"
            value={glossaryText}
            onChange={(event) => setGlossaryText(event.target.value)}
          />
          <div className="settings-actions">
            <button
              type="button"
              className="wb-button wb-button--primary"
              onClick={saveGlossary}
              disabled={busy === "save-glossary"}
              data-testid="settings-glossary-save"
            >
              <Save size={14} /> {t("settings.subtitle.glossary.save")}
            </button>
            <button
              type="button"
              className="wb-button wb-button--secondary"
              onClick={importGlossary}
              disabled={busy === "import-glossary"}
              data-testid="settings-glossary-import"
            >
              <FileUp size={14} /> {t("settings.subtitle.glossary.import")}
            </button>
            <button
              type="button"
              className="wb-button wb-button--secondary"
              onClick={exportGlossary}
              disabled={busy === "export-glossary"}
              data-testid="settings-glossary-export"
            >
              <FileDown size={14} /> {t("settings.subtitle.glossary.export")}
            </button>
          </div>
        </div>

        <Row title={t("settings.subtitle.target.title")} hint={t("settings.subtitle.target.hint")}>
          <Select
            value={targetValue}
            onValueChange={(value) => patchTranslate({ target: value })}
            options={TARGET_OPTIONS.map((value) => ({ value, label: tKey("settings.subtitle.target." + value) }))}
            ariaLabel={t("settings.subtitle.target.title")}
            triggerTestId="settings-subtitle-target"
          />
        </Row>
        <Row title={t("settings.subtitle.layout.title")} hint={t("settings.subtitle.layout.hint")}>
          <Select
            value={layoutValue}
            onValueChange={(value) => patchTranslate({ layout: value })}
            options={LAYOUT_OPTIONS.map((value) => ({ value, label: tKey("settings.subtitle.layout." + value) }))}
            ariaLabel={t("settings.subtitle.layout.title")}
            triggerTestId="settings-subtitle-layout"
          />
        </Row>
        <Row title={t("settings.subtitle.bilingual.title")} hint={t("settings.subtitle.bilingual.hint")}>
          <Toggle
            testId="settings-subtitle-bilingual"
            checked={translate.bilingual !== false}
            onChange={(next) => patchTranslate({ bilingual: next })}
            label={t("settings.subtitle.bilingual.title")}
          />
        </Row>
        <Row title={t("settings.subtitle.autoGlossary.title")} hint={t("settings.subtitle.autoGlossary.hint")}>
          <Toggle
            testId="settings-subtitle-auto-glossary"
            checked={subtitle.auto_glossary !== false}
            onChange={(next) => patchSubtitle({ auto_glossary: next })}
            label={t("settings.subtitle.autoGlossary.title")}
          />
        </Row>
        <Row title={t("settings.subtitle.gotoStyles.title")} hint={t("settings.subtitle.gotoStyles.hint")}>
          <button
            type="button"
            className="wb-button wb-button--secondary"
            onClick={onGotoStyles}
            data-testid="settings-subtitle-goto-styles"
          >
            <Paintbrush size={14} /> {t("settings.subtitle.gotoStyles.action")}
          </button>
        </Row>
        <Row title={t("settings.subtitle.optimize.title")} hint={t("settings.subtitle.optimize.hint")}>
          <Toggle
            testId="settings-subtitle-optimize"
            checked={subtitle.optimize !== false}
            onChange={(next) => patchSubtitle({ optimize: next })}
            label={t("settings.subtitle.optimize.title")}
          />
        </Row>
        <Row title={t("settings.subtitle.optimizeAutoApply.title")} hint={t("settings.subtitle.optimizeAutoApply.hint")}>
          <Toggle
            testId="settings-subtitle-optimize-auto"
            checked={subtitle.optimize_auto_apply === true}
            onChange={(next) => patchSubtitle({ optimize_auto_apply: next })}
            label={t("settings.subtitle.optimizeAutoApply.title")}
          />
        </Row>
      </div>

      <div className="settings__section">
        <span className="styles__card-title">{t("settings.subtitle.perf.title")}</span>
        <span className="styles__card-hint">{t("settings.subtitle.perf.hint")}</span>
      </div>

      <div className="styles__cards">
        <Row title={t("settings.subtitle.concurrency.title")} hint={t("settings.subtitle.concurrency.hint")}>
          <DraftNumberInput testId="settings-subtitle-concurrency" value={concurrency} min={1} max={32} onCommit={(next) => patchSubtitle({ concurrency: next })} />
        </Row>
        <Row title={t("settings.subtitle.cacheEnabled.title")} hint={t("settings.subtitle.cacheEnabled.hint")}>
          <Toggle
            testId="settings-subtitle-cache-enabled"
            checked={subtitle.cache_enabled !== false}
            onChange={(next) => patchSubtitle({ cache_enabled: next })}
            label={t("settings.subtitle.cacheEnabled.title")}
          />
        </Row>
        <Row title={t("settings.subtitle.cacheTtl.title")} hint={t("settings.subtitle.cacheTtl.hint")}>
          <DraftNumberInput testId="settings-subtitle-cache-ttl" value={ttlDays} min={1} max={90} onCommit={(next) => patchSubtitle({ cache_ttl_days: next })} />
        </Row>

        <div className="styles__card styles__card--stack">
          <span className="styles__card-text">
            <span className="styles__card-title">{t("settings.subtitle.split.title")}</span>
            <span className="styles__card-hint">
              {t("settings.subtitle.split.summary", { cjk: splitCjk, en: splitEn })}
            </span>
          </span>
          <div className="settings-actions">
            <button
              type="button"
              className="wb-button wb-button--ghost"
              aria-expanded={showSplit}
              onClick={() => setShowSplit((open) => !open)}
              data-testid="settings-subtitle-split-toggle"
            >
              {showSplit ? t("settings.subtitle.split.hide") : t("settings.subtitle.split.show")}
            </button>
          </div>
          {showSplit ? (
            <>
              <label className="wb-field wb-field--inline">
                <span className="wb-field__label">{t("settings.subtitle.split.cjk")}</span>
                <span className="wb-field__control">
                  <DraftNumberInput testId="settings-subtitle-split-cjk" value={splitCjk} min={8} max={40} onCommit={(next) => patchSubtitle({ split_max_cjk: next })} />
                </span>
              </label>
              <label className="wb-field wb-field--inline">
                <span className="wb-field__label">{t("settings.subtitle.split.en")}</span>
                <span className="wb-field__control">
                  <DraftNumberInput testId="settings-subtitle-split-en" value={splitEn} min={5} max={32} onCommit={(next) => patchSubtitle({ split_max_en: next })} />
                </span>
              </label>
              <label className="wb-switch" aria-label={t("settings.subtitle.split.noWords")}>
                <input
                  type="checkbox"
                  data-testid="settings-subtitle-split-no-words"
                  checked={subtitle.split_allow_no_words === true}
                  onChange={(event) => patchSubtitle({ split_allow_no_words: event.target.checked })}
                />
                <span className="wb-switch__track" aria-hidden="true"><span className="wb-switch__thumb" /></span>
                <span className="styles__card-hint">{t("settings.subtitle.split.noWords")}</span>
              </label>
            </>
          ) : null}
        </div>

        <Row
          title={t("settings.subtitle.cache.title")}
          hint={
            t("settings.subtitle.cache.stats", {
              files: cacheFiles,
              size: formatBytes(cacheBytes),
              expired: cacheExpired,
            }) + (pickString(cacheState.data ?? {}, ["root"]) ? " · " + pickString(cacheState.data ?? {}, ["root"]) : "")
          }
        >
          <span className="settings-actions">
            <button
              type="button"
              className="wb-button wb-button--secondary"
              onClick={() => cacheState.reload()}
              data-testid="settings-subtitle-cache-refresh"
            >
              <FolderOpen size={14} /> {t("settings.subtitle.cache.refresh")}
            </button>
            <button
              type="button"
              className="wb-button wb-button--danger"
              onClick={clearSubtitleCache}
              disabled={busy === "clear-subtitle-cache" || cacheFiles === 0}
              data-testid="settings-subtitle-cache-clear"
            >
              <Trash2 size={14} /> {t("settings.subtitle.cache.clear")}
            </button>
          </span>
        </Row>

        <Row
          title={t("settings.subtitle.notesCache.title")}
          hint={t("settings.subtitle.notesCache.stats", { entries: notesEntries, size: formatBytes(notesBytes) })}
        >
          <span className="settings-actions">
            <button
              type="button"
              className="wb-button wb-button--secondary"
              onClick={() => notesState.reload()}
              data-testid="settings-subtitle-notes-refresh"
            >
              <FolderOpen size={14} /> {t("settings.subtitle.cache.refresh")}
            </button>
            <button
              type="button"
              className="wb-button wb-button--danger"
              onClick={clearNotesCache}
              disabled={busy === "clear-notes-cache" || notesEntries === 0}
              data-testid="settings-subtitle-notes-clear"
            >
              <Trash2 size={14} /> {t("settings.subtitle.notesCache.clear")}
            </button>
          </span>
        </Row>
      </div>

      {cacheState.error ? <ErrorLine message={cacheState.error} /> : null}
      {notesState.error ? <ErrorLine message={notesState.error} /> : null}
      {settingsState.error ? <ErrorLine message={settingsState.error} /> : null}
    </div>
  );
}
