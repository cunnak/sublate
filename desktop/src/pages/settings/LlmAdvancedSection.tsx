/**
 * LlmAdvancedSection.tsx —— 设置页 · 大模型进阶（组 4）。
 * ---------------------------------------------------------------------------
 * 这里只放「服务商卡片之外」的那一半：角色与提示词、逐任务模型指派、连接预算、
 * 执行档与请求协议。服务商本身（地址/密钥/模型列表/连通性）归 <LlmProviderToolkit>，
 * 本地网关探测（llm.local.probe）也在那边——同一字段只允许一个写者。
 *
 * 真实消费的 RPC：
 *   - summary.roles      → 角色下拉、退役/拼错回落的提示、extra_prompt 现值
 *   - summary.prompt.list → 盘上提示词清单（折叠区，只读）
 *   - app.settings.get / app.settings.put → llm.* 的最小嵌套补丁
 *
 * **不暴露 llm.thinking**：那是后端旧开关，本代界面没有任何消费点，摆出来只会让人
 * 以为改了有效果。请求协议走 llm.providers[].thinking_protocol（服务商卡那边）。
 */
import { useMemo, useState, type ReactNode } from "react";
import { RefreshCw, Save } from "lucide-react";

import { t, type I18nKey } from "../../i18n";
import { resolveUnknownError } from "../../i18n/error-message";
import { callRawRpc } from "../../system/rpc";
import { Select } from "../../components/ui/Select";
import { DraftNumberInput, DraftTextInput } from "./DraftInput";
import { useRefreshSpin } from "../../components/ui/useRefreshSpin";
import {
  asRecord,
  asRows,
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

/**
 * 数字行：**草稿态 + 失焦/回车提交**（`DraftNumberInput`）。
 *
 * 原来在 onChange 里直接 clamp + 提交，`max_tokens`（min 1024）这类字段根本敲不进去：
 * 清空后 `Number("")` = 0 被夹到 1024 立刻落盘、随即 reload 把框填回 1024，
 * 用户永远打不出多位数。clamp 只该发生在提交那一刻。
 */
function NumberRow({ title, hint, testId, value, min, max, onCommit }: { title: string; hint: string; testId: string; value: number; min: number; max: number; onCommit: (next: number) => void }): ReactNode {
  return (
    <Row title={title} hint={hint}>
      <DraftNumberInput testId={testId} value={value} min={min} max={max} onCommit={onCommit} />
    </Row>
  );
}

/** 8 个逐任务槽位；键名与 config.LlmTasksConfig 一字不差。 */
const TASK_SLOTS = [
  "summary",
  "collection_overview",
  "translate",
  "clip_analyze",
  "copy",
  "refine",
  "vision",
  "split",
] as const;

export function LlmAdvancedSection({ refreshKey = 0 }: { refreshKey?: number }): ReactNode {
  const settingsState = useAsyncData(async () => asRecord(await callRawRpc("app.settings.get")), [refreshKey]);
  const rolesState = useAsyncData(async () => asRecord(await callRawRpc("summary.roles")), []);
  const promptsState = useAsyncData(async () => asRecord(await callRawRpc("summary.prompt.list")), []);

  const [message, setMessage] = useState<string>("");
  /** 全站共享的刷新旋转：提示词列表要重新拉后端，转满一圈才算给过反馈。 */
  const refreshSpin = useRefreshSpin();
  const [error, setError] = useState<string>("");
  const [showBudget, setShowBudget] = useState<boolean>(false);
  const [showPrompts, setShowPrompts] = useState<boolean>(false);
  const [headersText, setHeadersText] = useState<string>("");
  const [headersDirty, setHeadersDirty] = useState<boolean>(false);

  const llm = asRecord((settingsState.data ?? {}).llm);
  const tasks = asRecord(llm.tasks);
  const providers = asRows(llm.providers);
  const activeProvider = pickString(llm, ["active_provider"]);

  const notify = (text: string): void => {
    setError("");
    setMessage(text);
  };
  const fail = (caught: unknown): void => {
    setMessage("");
    setError(resolveUnknownError(caught));
  };

  /** 最小嵌套补丁：只提交本屏改到的 llm 键，providers 一个字节都不碰。 */
  const patchLlm = (values: Obj): void => {
    void callRawRpc("app.settings.put", { values: { llm: values } })
      .then(() => {
        settingsState.reload();
        notify(t("settings.saved"));
      })
      .catch(fail);
  };

  const patchTasks = (slot: string, value: string): void => {
    patchLlm({ tasks: { [slot]: value } });
  };

  const roles = asRows(rolesState.data?.roles);
  const roleValue = pickString(llm, ["role"]);
  const roleOptions = useMemo(() => {
    const rows = roles
      .map((item) => ({ value: pickString(item, ["key"]), label: pickString(item, ["name"]) || pickString(item, ["key"]) }))
      .filter((item) => Boolean(item.value));
    return rows;
  }, [roles]);
  const configuredHint = pickString(rolesState.data ?? {}, ["configured_hint"]);

  /** 逐任务下拉：空串 = 跟随当前生效服务商；其余按 "provider_id/model" 落盘。 */
  const taskOptions = useMemo(() => {
    const rows: { value: string; label: string }[] = [{ value: "", label: t("settings.llm.task.follow") }];
    for (const provider of providers) {
      const id = pickString(provider, ["id"]);
      const name = pickString(provider, ["name"]) || id;
      if (!id) continue;
      for (const model of Array.isArray(provider.models) ? provider.models : []) {
        if (typeof model !== "string" || !model) continue;
        rows.push({ value: id + "/" + model, label: name + " · " + model });
      }
    }
    return rows;
  }, [providers]);

  const temperature = pickNumber(llm, ["temperature"]) ?? 0.3;
  const maxTokens = pickNumber(llm, ["max_tokens"]) ?? 32768;
  const maxInputChars = pickNumber(llm, ["max_input_chars"]) ?? 24000;
  const chunkSize = pickNumber(llm, ["chunk_size"]) ?? 6000;
  const chunkOverlap = pickNumber(llm, ["chunk_overlap"]) ?? 400;
  const timeoutSeconds = pickNumber(llm, ["timeout_seconds"]) ?? 300;
  const proxy = pickString(llm, ["proxy"]);
  const userAgent = pickString(llm, ["user_agent"]);


  const headerRows = useMemo(() => {
    const source = asRecord(llm.extra_headers);
    return Object.keys(source)
      .map((key) => key + ": " + String(source[key] ?? ""))
      .join("\n");
  }, [llm.extra_headers]);

  const headerText = headersDirty ? headersText : headerRows;

  /**
   * 自定义请求头一行一条，`Key: Value` 是 HTTP 的通行写法（`Key=Value` 也照收，
   * 免得已经存过的旧文本一编辑就被判成非法）。早先只认 `=`，用户按 RFC 习惯写
   * `X-Trace: abc` 会被静默丢掉整行——存完回来还是空的，看着像保存失败。
   */
  const splitHeaderLine = (line: string): [string, string] | null => {
    const colon = line.indexOf(":");
    const equals = line.indexOf("=");
    let index = -1;
    if (colon >= 0 && (equals < 0 || colon < equals)) index = colon;
    else if (equals >= 0) index = equals;
    if (index <= 0) return null;
    const key = line.slice(0, index).trim();
    const value = line.slice(index + 1).trim();
    if (!key) return null;
    return [key, value];
  };

  const saveHeaders = (): void => {
    const next: Record<string, string> = {};
    for (const line of headerText.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const pair = splitHeaderLine(trimmed);
      if (!pair) continue;
      next[pair[0]] = pair[1];
    }
    setHeadersDirty(false);
    patchLlm({ extra_headers: next });
  };

  const prompts = asRows(promptsState.data?.prompts);

  return (
    <div className="settings__stack" data-testid="settings-llm-advanced">
      {message ? <span className="settings__saved" data-testid="settings-llm-advanced-message">{message}</span> : null}
      {error ? <ErrorLine message={error} /> : null}

      <div className="styles__cards">
        <Row
          title={t("settings.llm.role.title")}
          hint={configuredHint || t("settings.llm.role.hint")}
        >
          <Select
            value={roleValue}
            onValueChange={(value) => patchLlm({ role: value })}
            options={roleOptions}
            ariaLabel={t("settings.llm.role.title")}
            triggerTestId="settings-llm-role"
          />
        </Row>
        <Row title={t("settings.llm.extraPrompt.title")} hint={t("settings.llm.extraPrompt.hint")}>
          <Toggle
            testId="settings-llm-extra-prompt"
            checked={llm.extra_prompt === true}
            onChange={(next) => patchLlm({ extra_prompt: next })}
            label={t("settings.llm.extraPrompt.title")}
          />
        </Row>
        <Row title={t("settings.llm.rescueJson.title")} hint={t("settings.llm.rescueJson.hint")}>
          <Toggle
            testId="settings-llm-rescue-json"
            checked={llm.rescue_json === true}
            onChange={(next) => patchLlm({ rescue_json: next })}
            label={t("settings.llm.rescueJson.title")}
          />
        </Row>
        {/* 总结输出语言**不在这里**：SettingsPage 的「偏好」分区已经有唯一的
            一个 settings-summary-language 下拉（同一页面出现两个同名下拉，用户
            不知道哪个生效，而且两处都会发 app.settings.put）。这里删掉重复项，
            只保留上面三个真正属于「角色与提示词」的开关。 */}
      </div>

      <div className="settings__section">
        <span className="styles__card-title">{t("settings.llm.tasks.title")}</span>
        <span className="styles__card-hint">{t("settings.llm.tasks.hint")}</span>
      </div>
      <div className="styles__cards">
        {TASK_SLOTS.map((slot) => (
          <Row key={slot} title={tKey("settings.llm.task." + slot)} hint={tKey("settings.llm.task." + slot + ".hint")}>
            <Select
              value={pickString(tasks, [slot])}
              onValueChange={(value) => patchTasks(slot, value)}
              options={taskOptions}
              ariaLabel={tKey("settings.llm.task." + slot)}
              triggerTestId={"settings-llm-task-" + slot}
            />
          </Row>
        ))}
      </div>

      <div className="styles__cards">
        <div className="styles__card styles__card--stack">
          <span className="styles__card-text">
            <span className="styles__card-title">{t("settings.llm.budget.title")}</span>
            <span className="styles__card-hint">
              {t("settings.llm.budget.summary", { max: maxTokens, chars: maxInputChars })}
            </span>
          </span>
          <div className="settings-actions">
            <button
              type="button"
              className="wb-button wb-button--ghost"
              aria-expanded={showBudget}
              onClick={() => setShowBudget((open) => !open)}
              data-testid="settings-llm-budget-toggle"
            >
              {showBudget ? t("settings.llm.collapse") : t("settings.llm.expand")}
            </button>
          </div>
          {showBudget ? (
            <>
              <NumberRow
                title={t("settings.llm.temperature.title")}
                hint={t("settings.llm.temperature.hint")}
                testId="settings-llm-temperature"
                value={Math.round(temperature * 100)}
                min={0}
                max={200}
                onCommit={(next) => patchLlm({ temperature: next / 100 })}
              />
              <NumberRow
                title={t("settings.llm.maxTokens.title")}
                hint={t("settings.llm.maxTokens.hint")}
                testId="settings-llm-max-tokens"
                value={maxTokens}
                min={1024}
                max={262144}
                onCommit={(next) => patchLlm({ max_tokens: next })}
              />
              <NumberRow
                title={t("settings.llm.maxInputChars.title")}
                hint={t("settings.llm.maxInputChars.hint")}
                testId="settings-llm-max-input-chars"
                value={maxInputChars}
                min={2000}
                max={200000}
                onCommit={(next) => patchLlm({ max_input_chars: next })}
              />
              <NumberRow
                title={t("settings.llm.chunkSize.title")}
                hint={t("settings.llm.chunkSize.hint")}
                testId="settings-llm-chunk-size"
                value={chunkSize}
                min={1000}
                max={60000}
                onCommit={(next) => patchLlm({ chunk_size: next })}
              />
              <NumberRow
                title={t("settings.llm.chunkOverlap.title")}
                hint={t("settings.llm.chunkOverlap.hint")}
                testId="settings-llm-chunk-overlap"
                value={chunkOverlap}
                min={0}
                max={8000}
                onCommit={(next) => patchLlm({ chunk_overlap: next })}
              />
              <NumberRow
                title={t("settings.llm.timeout.title")}
                hint={t("settings.llm.timeout.hint")}
                testId="settings-llm-timeout"
                value={timeoutSeconds}
                min={10}
                max={3600}
                onCommit={(next) => patchLlm({ timeout_seconds: next })}
              />
              {/* 草稿态 + 失焦提交：代理地址每敲一个字符就提交会先撞后端 URL 校验，
                  再被 reload 覆盖回旧值，用户永远打不完一个地址。 */}
              <label className="wb-field wb-field--inline">
                <span className="wb-field__label">{t("settings.llm.proxy.title")}</span>
                <span className="wb-field__control">
                  <DraftTextInput
                    testId="settings-llm-proxy"
                    value={proxy}
                    placeholder="http://127.0.0.1:7890"
                    onCommit={(next) => patchLlm({ proxy: next })}
                  />
                </span>
              </label>
              <label className="wb-field wb-field--inline">
                <span className="wb-field__label">{t("settings.llm.userAgent.title")}</span>
                <span className="wb-field__control">
                  <DraftTextInput
                    testId="settings-llm-user-agent"
                    value={userAgent}
                    onCommit={(next) => patchLlm({ user_agent: next })}
                  />
                </span>
              </label>
              <div className="styles__card-text">
                <span className="styles__card-title">{t("settings.llm.headers.title")}</span>
                <span className="styles__card-hint">{t("settings.llm.headers.hint")}</span>
              </div>
              <textarea
                className="wb-textarea"
                rows={4}
                spellCheck={false}
                data-testid="settings-llm-headers"
                value={headerText}
                onChange={(event) => {
                  setHeadersDirty(true);
                  setHeadersText(event.target.value);
                }}
              />
              <div className="settings-actions">
                <button
                  type="button"
                  className="wb-button wb-button--secondary"
                  onClick={saveHeaders}
                  data-testid="settings-llm-headers-save"
                >
                  <Save size={14} /> {t("settings.llm.headers.save")}
                </button>
              </div>
            </>
          ) : null}
        </div>

        <div className="styles__card styles__card--stack">
          <span className="styles__card-text">
            <span className="styles__card-title">{t("settings.llm.prompts.title")}</span>
            <span className="styles__card-hint">{t("settings.llm.prompts.hint", { count: prompts.length })}</span>
          </span>
          <div className="settings-actions">
            <button
              type="button"
              className="wb-button wb-button--ghost"
              aria-expanded={showPrompts}
              onClick={() => setShowPrompts((open) => !open)}
              data-testid="settings-llm-prompts-toggle"
            >
              {showPrompts ? t("settings.llm.collapse") : t("settings.llm.expand")}
            </button>
            <button
              type="button"
              className="wb-button wb-button--secondary"
              onClick={() => refreshSpin.trigger(promptsState.reload)}
             data-testid="settings-llm-prompts-refresh"
           >
              <RefreshCw size={14} className={refreshSpin.spinClassName} /> {t("settings.llm.prompts.refresh")}
            </button>
          </div>
          {showPrompts ? (
            <table className="wb-table" data-testid="settings-llm-prompts-table">
              <thead>
                <tr>
                  <th>{t("settings.llm.prompts.name")}</th>
                  <th>{t("settings.llm.prompts.role")}</th>
                  <th>{t("settings.llm.prompts.size")}</th>
                  <th>{t("settings.llm.prompts.extra")}</th>
                </tr>
              </thead>
              <tbody>
                {prompts.map((row) => {
                  const name = pickString(row, ["name"]);
                  return (
                    <tr key={name} data-testid={"settings-llm-prompt-" + name}>
                      <td className="wb-mono">{name}</td>
                      <td>{pickString(row, ["bound_role"]) || "—"}</td>
                      <td className="wb-mono">{formatBytes(pickNumber(row, ["bytes"]))}</td>
                      <td>
                        <span className="wb-status-pill" data-tone={row.is_extra === true ? "warn" : "muted"}>
                          {row.is_extra === true ? t("settings.llm.prompts.extraYes") : t("settings.llm.prompts.extraNo")}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          ) : null}
        </div>
      </div>

      <div className="settings-actions">
        <span className="wb-page__meta">
          {t("settings.llm.activeProvider", { provider: activeProvider || t("settings.llm.activeProvider.none") })}
        </span>
      </div>

      {rolesState.error ? <ErrorLine message={rolesState.error} /> : null}
      {promptsState.error ? <ErrorLine message={promptsState.error} /> : null}
      {settingsState.error ? <ErrorLine message={settingsState.error} /> : null}
    </div>
  );
}
