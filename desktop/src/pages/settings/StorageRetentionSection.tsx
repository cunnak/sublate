/**
 * StorageRetentionSection.tsx —— 设置页 · 保留天数（组 6 后半）。
 * ---------------------------------------------------------------------------
 * 真实消费的 RPC：
 *   - app.settings.get / app.settings.put → storage.retention.{source,audio,
 *     frames,subtitle,export}_days
 *
 * **五条存储路径不在这里**：SettingsPage 的 `STORAGE_ROWS` 是那五个字段的唯一 owner
 * （它已经有 settings-pick-* / settings-clear-ffmpeg_dir 这套 testid 与 fs.pick 接线）。
 * 早先这个文件又渲染了一遍同样五条路径，同一页面出现两组「媒体目录」，两组按钮都能改
 * 同一个键，谁先谁后看不出——重复 owner 的典型坏味道。现在这里只留五个保留天数。
 *
 * 写完调 `onSaved` 让上层重新拉一次 `app.settings.get`，否则顶部那排只读摘要会停在旧值。
 *
 * 写入一律最小嵌套补丁（storage.retention 一层），不动兄弟字段。
 */
import { useState, type ReactNode } from "react";

import { t, type I18nKey } from "../../i18n";
import { resolveUnknownError } from "../../i18n/error-message";
import { callRawRpc } from "../../system/rpc";
import { DraftNumberInput } from "./DraftInput";
import {
  asRecord,
  ErrorLine,
  pickNumber,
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

/** 键名与 config.RetentionConfig 一字不差。0 = 不清理。 */
const RETENTION_ROWS: { key: string; labelKey: string }[] = [
  { key: "source_days", labelKey: "settings.storage.retention.source" },
  { key: "audio_days", labelKey: "settings.storage.retention.audio" },
  { key: "frames_days", labelKey: "settings.storage.retention.frames" },
  { key: "subtitle_days", labelKey: "settings.storage.retention.subtitle" },
  { key: "export_days", labelKey: "settings.storage.retention.export" },
];

export function StorageRetentionSection({ onSaved }: { onSaved?: () => void }): ReactNode {
  const settingsState = useAsyncData(async () => asRecord(await callRawRpc("app.settings.get")), []);
  const [message, setMessage] = useState<string>("");
  const [error, setError] = useState<string>("");

  const storage = asRecord((settingsState.data ?? {}).storage);
  const retention = asRecord(storage.retention);

  const notify = (text: string): void => {
    setError("");
    setMessage(text);
  };
  const fail = (caught: unknown): void => {
    setMessage("");
    setError(resolveUnknownError(caught));
  };

  /**
   * app.settings.put 返回的 restart 是「需要重启才生效的段名数组」。
   * 空数组在 JS 里是 truthy，按真假判会把「改完即生效」写成「重开程序后生效」，
   * 所以这里按长度判。
   */
  const savedMessageFor = (result: Obj): string => {
    const restart = result.restart;
    const needsRestart = Array.isArray(restart) ? restart.length > 0 : Boolean(restart);
    return needsRestart ? t("settings.savedRestart") : t("settings.saved");
  };

  /** 只提交 retention 那一层，避免把五条路径一起回写。 */
  const patchRetention = (values: Obj): void => {
    void callRawRpc("app.settings.put", { values: { storage: { retention: values } } })
      .then((raw) => {
        settingsState.reload();
        onSaved?.();
        notify(savedMessageFor(asRecord(raw)));
      })
      .catch(fail);
  };

  return (
    <div className="settings__stack" data-testid="settings-storage-retention">
      {message ? <span className="settings__saved" data-testid="settings-storage-message">{message}</span> : null}
      {error ? <ErrorLine message={error} /> : null}

      <div className="settings__section">
        <span className="styles__card-title">{t("settings.storage.retention")}</span>
        <span className="styles__card-hint">{t("settings.storage.retention.hint")}</span>
      </div>

      <div className="styles__cards">
        {RETENTION_ROWS.map((row) => {
          const value = pickNumber(retention, [row.key]) ?? 0;
          const hint = value === 0
            ? t("settings.storage.retention.keep")
            : t("settings.storage.retention.days", { days: value });
          return (
            <Row key={row.key} title={tKey(row.labelKey)} hint={hint}>
              {/* 草稿态 + 失焦提交：每敲一位就提交会被 reload 抢焦点、也会把 0 夹成 1。 */}
              <DraftNumberInput
                testId={"settings-retention-" + row.key}
                value={value}
                min={0}
                max={3650}
                onCommit={(next) => patchRetention({ [row.key]: next })}
              />
            </Row>
          );
        })}
      </div>

      {settingsState.error ? <ErrorLine message={settingsState.error} /> : null}
    </div>
  );
}
