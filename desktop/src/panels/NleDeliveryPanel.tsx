/**
 * NleDeliveryPanel.tsx —— 合并导出的 NLE 交付通道（S1：5 通道唯读后端顺序）。
 * ---------------------------------------------------------------------------
 * 通道列表只读后端 nle.info.channels 的数组顺序，前端不维护第二份通道顺序表。
 * 离线/旧后端兜底由 NLE_LABEL_KEYS 的键顺序派生（5 通道），默认通道回落 fcpxml。
 *
 * 单通道可选字段 tier / compat_status / compat_code / note_code / note_params /
 * capabilities —— 有就展示，没有就按旧后端口径回落。
 */
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { AlertTriangle, Check, Send } from "lucide-react";

import type { NleChannelInfo } from "../../shared/ipc-contract";
import { hasI18nKey, t, type I18nKey } from "../i18n";
import { resolveUnknownError } from "../i18n/error-message";
import { callRawRpc, hasDesktopBridge } from "../system/rpc";
import { Icon } from "../components/ui/Icon";
import { useOptionalActiveProject } from "../workspace/active-project";

/** nle.info 单通道：契约里的可选增量字段直接复用，旧后端四个基础字段即可。 */
export interface NleChannel extends NleChannelInfo {}

export type NleCapabilities = NonNullable<NleChannelInfo["capabilities"]>;

export interface NleInfoCompat {
  default_channel?: string;
  tier?: NleChannelInfo["tier"];
  compat_status?: NleChannelInfo["compat_status"];
  compat_code?: string;
  note_code?: string;
  note_params?: NleChannelInfo["note_params"];
  capabilities?: NleCapabilities;
}

export const NLE_CAPABILITY_LABELS: Array<{ key: keyof NleCapabilities; labelKey: I18nKey }> = [
  { key: "timeline", labelKey: "nle.cap.timeline" },
  { key: "subtitle_track", labelKey: "nle.cap.subtitleTrack" },
  { key: "multi_clip", labelKey: "nle.cap.multiClip" },
  { key: "copy_media", labelKey: "nle.cap.copyMedia" },
];

/** 通道标签 key 的唯一映射（5 通道）；未知 key 返回 undefined，由渲染层回落 channel.label。 */
export const NLE_LABEL_KEYS: Record<string, I18nKey> = {
  fcpxml: "nle.fcpxml.label",
  otio: "nle.otio.label",
  premiere_xml: "nle.premiere_xml.label",
  bundle: "nle.bundle.label",
  jianying: "nle.jianying.label",
};

/** 离线/旧后端兜底也带能力真值，缺失 capabilities 时多选按不支持处理。 */
const FALLBACK_CAPABILITIES: Record<string, NleCapabilities> = {
  fcpxml: { timeline: true, subtitle_track: false, multi_clip: true, copy_media: false },
  otio: { timeline: true, subtitle_track: false, multi_clip: true, copy_media: false },
  premiere_xml: { timeline: true, subtitle_track: false, multi_clip: true, copy_media: false },
  bundle: { timeline: false, subtitle_track: false, multi_clip: false, copy_media: true },
  jianying: { timeline: true, subtitle_track: true, multi_clip: false, copy_media: false },
};

/** 直接尊重后端 nle.info.channels 的顺序；空输入按标签映射的 5 通道顺序兜底。 */
export function orderNleChannels(input: NleChannel[]): NleChannel[] {
  return input.length ? input.slice() : fallbackChannels();
}

/** 多通道被后端同时标 recommended 时，全列表只保留一枚「推荐」徽标的主通道 key。 */
export function primaryRecommendChannelKey(channels: readonly NleChannel[], defaultChannel: string): string {
  if (channels.some((item) => item.key === defaultChannel)) return defaultChannel;
  const rec = channels.find((item) => item.tier === "recommended");
  return rec?.key ?? defaultChannel;
}

export function shouldRenderRecommendedTier(channel: NleChannel, primaryKey: string): boolean {
  return channel.tier !== "recommended" || channel.key === primaryKey;
}

/** default_channel 缺失或空串时回落 fcpxml。 */
export function resolveDefaultChannel(value: unknown): string {
  return typeof value === "string" && value.trim() ? value : "fcpxml";
}

export function channelLabelKey(key: string): I18nKey | undefined {
  return NLE_LABEL_KEYS[key];
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function asRecordLoose(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function readText(source: Record<string, unknown>, key: string): string {
  const value = source[key];
  return typeof value === "string" && value.trim() ? value : "";
}

function asNoteParams(value: unknown): NleChannelInfo["note_params"] | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const entries = Object.entries(value as Record<string, unknown>).filter(
    ([, item]) => typeof item === "string" || typeof item === "number",
  );
  return entries.length ? (Object.fromEntries(entries) as NleChannelInfo["note_params"]) : undefined;
}

function asCapabilities(value: unknown): NleCapabilities | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const keys: Array<keyof NleCapabilities> = ["timeline", "subtitle_track", "multi_clip", "copy_media"];
  if (!keys.every((key) => typeof record[key] === "boolean")) return undefined;
  return Object.fromEntries(keys.map((key) => [key, record[key]])) as NleCapabilities;
}

/** tier / compat_status 的展示文案；未知取值不渲染，避免把未来字段显示成错误标签。 */
function tierLabel(value?: string): string {
  const key = value ? `nle.tier.${value}` : "";
  return key && hasI18nKey(key) ? t(key) : "";
}

function compatStatusLabel(value?: string): string {
  const key = value ? `nle.status.${value}` : "";
  return key && hasI18nKey(key) ? t(key) : "";
}

/** 解析单通道说明文案：优先用 note_code 走 i18n 字典，缺省或未命中时回落后端原文 note。 */
export function resolveChannelNote(channel: NleChannel): string {
  const code = asString(channel.note_code);
  if (code && hasI18nKey(code)) {
    const vars = asNoteParams(channel.note_params);
    return t(code, vars);
  }
  return channel.note || "";
}

/** 单通道可选字段优先；顶层同名字段只作为旧后端兜底（D16 §16.2）。 */
export function isMultiBlocked(isMulti: boolean, compat: NleInfoCompat): boolean {
  return isMulti && compat.capabilities?.multi_clip !== true;
}

export function readCompat(
  raw: Record<string, unknown> | null,
  channels: NleChannel[] = [],
  selectedKey = "",
): NleInfoCompat {
  const channel =
    channels.find((item) => item.key === selectedKey) ??
    channels.find((item) => item.key === "jianying") ??
    channels[0];
  const pick = (key: string): unknown => {
    if (channel) {
      const value = (channel as unknown as Record<string, unknown>)[key];
      if (value !== undefined) return value;
    }
    return raw ? raw[key] : undefined;
  };
  const tierValue = pick("tier");
  const compatStatusValue = pick("compat_status");
  const tiers: Array<NonNullable<NleInfoCompat["tier"]>> = ["recommended", "fallback", "legacy"];
  const statuses: Array<NonNullable<NleInfoCompat["compat_status"]>> = ["verified", "version_limited", "experimental"];
  return {
    default_channel: asString(raw?.default_channel),
    tier: tiers.includes(tierValue as NonNullable<NleInfoCompat["tier"]>) ? (tierValue as NleInfoCompat["tier"]) : undefined,
    compat_status: statuses.includes(compatStatusValue as NonNullable<NleInfoCompat["compat_status"]>)
      ? (compatStatusValue as NleInfoCompat["compat_status"])
      : undefined,
    compat_code: asString(pick("compat_code")),
    note_code: asString(pick("note_code")),
    note_params: asNoteParams(pick("note_params")),
    capabilities: asCapabilities(pick("capabilities")),
  };
}

/** 离线兜底 = 标签映射的键顺序（唯一一份 5 通道清单，不另立第二份数组）。 */
function fallbackChannels(): NleChannel[] {
  return Object.keys(NLE_LABEL_KEYS).map((key) => {
    const labelKey = channelLabelKey(key);
    return {
      key,
      label: labelKey ? t(labelKey) : key,
      note: "",
      ready: true,
      capabilities: FALLBACK_CAPABILITIES[key],
    };
  });
}

export interface NleDeliveryPanelProps {
  projectId?: string;
  candidateId?: string;
  /** ClipPage 唯一 owner 传下来的多选清单；不传或长度 <= 1 时按单选兼容。 */
  candidateIds?: string[];
  /** 多选交付排序：按原片时间 / 按勾选顺序。 */
  orderMode?: "timeline" | "selection";
  /** 交付成功后回调，用于父级刷新状态。 */
  onDelivered?: () => void;
}

export function NleDeliveryPanel({
  projectId = "",
  candidateId = "",
  candidateIds,
  orderMode = "timeline",
  onDelivered,
}: NleDeliveryPanelProps = {}): ReactNode {
  const [channels, setChannels] = useState<NleChannel[]>([]);
  const [rawInfo, setRawInfo] = useState<Record<string, unknown> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string>("");
  const [loading, setLoading] = useState<boolean>(true);
  const [delivering, setDelivering] = useState<boolean>(false);
  const [selected, setSelected] = useState<string>("fcpxml");
  const [defaultChannel, setDefaultChannel] = useState<string>("fcpxml");
  const [deliverJobId, setDeliverJobId] = useState<string>("");
  const [deliverPath, setDeliverPath] = useState<string>("");
  const [deliverNotes, setDeliverNotes] = useState<string[]>([]);

  const activeProject = useOptionalActiveProject();
  const resolvedProjectId = projectId || activeProject?.project?.id || "";

  useEffect(() => {
    setDeliverJobId("");
    setDeliverPath("");
    setDeliverNotes([]);
    setMessage("");
    setError(null);
  }, [resolvedProjectId]);

  useEffect(() => {
    let alive = true;
    if (!hasDesktopBridge()) {
      setChannels(fallbackChannels());
      setLoading(false);
      return () => {
        alive = false;
      };
    }
    void callRawRpc("nle.info")
      .then((result) => {
        if (!alive) return;
        const record = (result ?? {}) as Record<string, unknown>;
        const raw = Array.isArray(record.channels) ? (record.channels as NleChannel[]) : [];
        const orderedChannels = orderNleChannels(raw);
        setChannels(orderedChannels);
        setRawInfo(record);
        const preferred = resolveDefaultChannel(record.default_channel);
        const resolved = orderedChannels.some((item) => item.key === preferred) ? preferred : orderedChannels[0]?.key ?? "fcpxml";
        setDefaultChannel(resolved);
        setSelected(resolved);
        setError(null);
      })
      .catch((caught: unknown) => {
        if (!alive) return;
        setChannels(fallbackChannels());
        setError(resolveUnknownError(caught));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, []);

  /** 交付任务终态统一收口：成功给路径与说明，失败/取消必须把 error_message 摆出来。 */
  const settleDeliver = useCallback((status: string, record: Record<string, unknown>): void => {
    setDeliverJobId("");
    setDelivering(false);
    if (status === "failed") {
      setError(t("nle.deliver.failed", { message: readText(record, "error_message") || "—" }));
      return;
    }
    if (status === "canceled") {
      setError(t("nle.deliver.canceled"));
      return;
    }
    const result = asRecordLoose(record.result);
    const notes = Array.isArray(result.notes) ? result.notes : Array.isArray(record.notes) ? record.notes : [];
    setDeliverPath(readText(result, "path") || readText(record, "path"));
    setDeliverNotes(notes.map((item) => String(item)));
    setMessage(t("nle.deliver.done"));
    onDelivered?.();
  }, [onDelivered]);

  /* 轮询兜底：job.finished 事件丢包时也能收口。 */
  useEffect(() => {
    if (!deliverJobId) return;
    let alive = true;
    const timer = window.setInterval(() => {
      void callRawRpc("job.get", { id: deliverJobId })
        .then((raw) => {
          if (!alive) return;
          const record = asRecordLoose(raw);
          const status = readText(record, "status");
          if (status !== "succeeded" && status !== "failed" && status !== "canceled") return;
          settleDeliver(status, record);
        })
        .catch(() => {
          // 单次轮询失败不弹错：下一拍再试，job.finished 事件也会兜底。
        });
    }, 1500);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [deliverJobId, settleDeliver]);

  /* 事件快路径：只认这个面板自己提交的那个 clip.deliver 任务。 */
  useEffect(() => {
    const bridge = window.wbDesktop;
    if (!bridge || typeof bridge.onEvent !== "function") return;
    const off = bridge.onEvent((event) => {
      if (event.name !== "job.finished") return;
      const payload = asRecordLoose(event.payload);
      const job = asRecordLoose(payload.job);
      if (readText(job, "type") !== "clip.deliver") return;
      const finishedId = readText(payload, "id") || readText(job, "id");
      if (!deliverJobId || finishedId !== deliverJobId) return;
      settleDeliver(readText(payload, "status") || readText(job, "status"), payload);
    });
    return () => { off(); };
  }, [deliverJobId, settleDeliver]);

  /** candidateIds 由 ClipPage 唯一持有；面板只派生，不维护第二份已选列表。 */
  const selectedCandidateIds = (candidateIds ?? []).filter(
    (id): id is string => typeof id === "string" && Boolean(id.trim()),
  );
  const isMulti = selectedCandidateIds.length > 1;

  const deliver = (): void => {
    if (!resolvedProjectId || delivering) return;
    const ids = selectedCandidateIds.length ? selectedCandidateIds : candidateId ? [candidateId] : [];
    if (!ids.length) return;
    setDelivering(true);
    setError(null);
    setMessage("");
    setDeliverPath("");
    setDeliverNotes([]);
    const params: Record<string, unknown> = {
      project_id: resolvedProjectId,
      channel: selected,
      place_in_app: false,
    };
    if (isMulti) {
      params.candidate_ids = ids;
      params.order_mode = orderMode;
      params.candidate_id = ids[0];
    } else {
      params.candidate_id = ids[0];
    }
    void callRawRpc("clip.deliver", params)
      .then((raw) => {
        const record = asRecordLoose(raw);
        const id = readText(asRecordLoose(record.job), "id") || readText(record, "job_id");
        if (id) {
          setDeliverJobId(id);
          setMessage(t("nle.deliver.running"));
          return;
        }
        settleDeliver("succeeded", record);
      })
      .catch((caught: unknown) => {
        setDelivering(false);
        setError(resolveUnknownError(caught));
      });
  };

  const revealDeliverPath = (): void => {
    if (!deliverPath) return;
    void callRawRpc("fs.reveal", { path: deliverPath }).catch((caught: unknown) => {
      setError(resolveUnknownError(caught));
    });
  };

  if (loading) {
    return <div className="wb-panel__body wb-empty__hint">{t("nle.channel.loading")}</div>;
  }

  const ordered = channels.length ? channels : fallbackChannels();
  const primaryRecommendKey = primaryRecommendChannelKey(ordered, defaultChannel);
  const selectedChannel = ordered.find((item) => item.key === selected);
  const jianying = ordered.find((item) => item.key === "jianying");
  const selectedCompat = readCompat(rawInfo, ordered, selected);
  const jianyingCompat = readCompat(rawInfo, ordered, "jianying");
  const showJianyingCompat = Boolean(
    jianying && (jianyingCompat.compat_status === "version_limited" || !jianyingCompat.compat_status),
  );
  const compat = jianyingCompat;
  const compatCode = compat.compat_code ?? "nle.jianying.v5_limit";
  const compatText = hasI18nKey(compatCode) ? t(compatCode) : t("nle.jianying.v5_limit");
  const noteVars = Object.fromEntries(
    Object.entries(selectedCompat.note_params ?? {}).filter(([, value]) => typeof value === "string" || typeof value === "number"),
  ) as Record<string, string | number>;
  const showTopLevelFallbackNote = Boolean(
    !asString(selectedChannel?.note_code) && selectedCompat.note_code && hasI18nKey(selectedCompat.note_code),
  );
  const multiBlocked = isMultiBlocked(isMulti, selectedCompat);

  return (
    <div className="wb-panel__body">
      {isMulti ? (
        <div className="wb-nle__multi" data-testid="nle-multi-summary" data-order-mode={orderMode}>
          <span data-testid="nle-multi-count">{t("nle.multi.selected", { count: selectedCandidateIds.length })}</span>
          <span>{t("nle.multi.order", { mode: t(orderMode === "selection" ? "nle.order.selection" : "nle.order.timeline") })}</span>
        </div>
      ) : null}
      <div className="wb-nle" data-testid="nle-channels" data-tier={selectedCompat.tier ?? "standard"} data-compat-status={selectedCompat.compat_status ?? "unknown"}>
        {ordered.map((channel, index) => {
          const labelKey = channelLabelKey(channel.key);
          const label = labelKey && hasI18nKey(labelKey) ? t(labelKey) : channel.label;
          const noteText = resolveChannelNote(channel);
          const tierText = shouldRenderRecommendedTier(channel, primaryRecommendKey) ? tierLabel(channel.tier) : "";
          const statusText = compatStatusLabel(channel.compat_status);
          const active = selected === channel.key;
          return (
            <button
              key={channel.key}
              type="button"
              role="radio"
              aria-checked={active}
              data-testid={`nle-channel-${channel.key}`}
              data-channel={channel.key}
              data-order={index}
              data-tier={channel.tier ?? ""}
              data-compat-status={channel.compat_status ?? ""}
              data-note-code={channel.note_code ?? ""}
              className="wb-nle__card"
              onClick={() => setSelected(channel.key)}
            >
              <span className="wb-nle__order">{index + 1}</span>
              <span>
                <span className="wb-nle__name">{label}</span>
                <span className="wb-nle__order"> · {channel.key}</span>
                {tierText || statusText ? (
                  <span className="wb-nle__badges">
                    {tierText ? <span className="wb-nle__status" data-tier={channel.tier ?? ""}>{tierText}</span> : null}
                    {statusText ? <span className="wb-nle__status" data-status={channel.compat_status ?? ""}>{statusText}</span> : null}
                  </span>
                ) : null}
                {noteText ? <div className="wb-nle__note">{noteText}</div> : null}
                {channel.key === defaultChannel ? <div className="wb-nle__default">{t("nle.channel.default")}</div> : null}
              </span>
              {active ? <Icon icon={Check} size={14} /> : null}
            </button>
          );
        })}
      </div>
      {showJianyingCompat ? (
        <div className="wb-nle__compat" data-testid="nle-jianying-compat" data-code={compatCode} data-status={compat.compat_status ?? "unknown"}>
          <Icon icon={AlertTriangle} size={14} />
          <span>
            <span className="wb-nle__compat-title">{t("nle.compat.title")}{t("common.colon")}</span>
            {compatText}
          </span>
        </div>
      ) : null}
      {selectedCompat.capabilities ? (
        <ul className="wb-nle__caps" data-testid="nle-capabilities">
          {NLE_CAPABILITY_LABELS.map(({ key, labelKey }) => {
            const enabled = selectedCompat.capabilities?.[key] === true;
            return (
              <li key={key} className="wb-nle__cap" data-capability={key} data-enabled={enabled ? "true" : "false"}>
                {t(labelKey)}{t("common.colon")}{t(enabled ? "nle.cap.enabled" : "nle.cap.disabled")}
              </li>
            );
          })}
        </ul>
      ) : null}
      {showTopLevelFallbackNote && selectedCompat.note_code && hasI18nKey(selectedCompat.note_code) ? (
        <p className="wb-nle__note">{t(selectedCompat.note_code, noteVars)}</p>
      ) : null}
      <p className="wb-nle__note">{t("nle.channel.order.hint")}</p>
      {multiBlocked ? (
        <p className="wb-nle__note" data-testid="nle-deliver-disabled-hint" data-channel={selected}>
          {t("nle.multi.unsupported")}
        </p>
      ) : null}
      {resolvedProjectId && (candidateId || selectedCandidateIds.length > 0) ? (
        <div className="wb-nle__deliver">
          <button
            type="button"
            className="wb-button wb-button--primary"
            onClick={deliver}
            disabled={delivering || multiBlocked}
            data-testid="nle-deliver-button"
            data-disabled-reason={multiBlocked ? "multi_clip" : undefined}
          >
            <Send size={14} /> {t("nle.deliver")}
          </button>
          {message ? <span className="wb-nle__note" data-testid="nle-message">{message}</span> : null}
          {deliverPath ? (
            <span className="wb-nle__note" data-testid="nle-deliver-path">{t("nle.deliver.path", { path: deliverPath })}</span>
          ) : null}
          {deliverNotes.length > 0 ? (
            <span className="wb-nle__note" data-testid="nle-deliver-notes">
              {t("nle.deliver.notes")}{t("common.colon")}{deliverNotes.join(t("common.listSep"))}
            </span>
          ) : null}
          {deliverPath ? (
            <button type="button" className="wb-button wb-button--ghost" data-testid="nle-reveal" onClick={revealDeliverPath}>
              {t("nle.deliver.reveal")}
            </button>
          ) : null}
        </div>
      ) : (
        <p className="wb-nle__note">{t("nle.deliver.pickCandidate")}</p>
      )}
      {error ? <p className="wb-nle__note">{t("nle.channel.error")}{t("common.colon")}{error}</p> : null}
    </div>
  );
}
