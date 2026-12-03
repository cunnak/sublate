/**
 * NleDeliveryPanel.tsx —— 合并导出的 NLE 交付通道（预埋 5 前向兼容口径）。
 * ---------------------------------------------------------------------------
 * 后端 nle.CHANNELS 的物理顺序是 ("jianying","otio","bundle")，剪映在最前。
 * 换壳期前端口径固定为 otio → bundle → jianying，且默认通道回落 otio，
 * 避免默认落到 6.0+ 已加密的剪映草稿。后端 nle.py 一字不改。
 *
 * 预埋 5：nle.info 可能带 default_channel / tier / compat_status / compat_code /
 * note_code / note_params / capabilities —— 有就用，没有就按老口径回落。
 */
import { useEffect, useState, type ReactNode } from "react";
import { AlertTriangle, Check, Send } from "lucide-react";

import type { NleChannelInfo } from "../../shared/ipc-contract";
import { hasI18nKey, t, type I18nKey } from "../i18n";
import { resolveUnknownError } from "../i18n/error-message";
import { callRawRpc, hasDesktopBridge } from "../system/rpc";
import { Icon } from "../components/ui/Icon";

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

/** 前端口径的交付顺序（D3 / 预埋 5）。 */
export const NLE_CHANNEL_ORDER = ["otio", "bundle", "jianying"] as const;

export const NLE_LABEL_KEYS: Record<string, I18nKey> = {
  otio: "nle.otio.label",
  bundle: "nle.bundle.label",
  jianying: "nle.jianying.label",
};

/** 未知通道排在已知通道之后，保持后端返回的相对顺序。 */
export function orderNleChannels(input: NleChannel[]): NleChannel[] {
  const known = NLE_CHANNEL_ORDER.map((key) => input.find((item) => item.key === key)).filter(
    (item): item is NleChannel => Boolean(item),
  );
  const rest = input.filter((item) => !(NLE_CHANNEL_ORDER as readonly string[]).includes(item.key));
  return [...known, ...rest];
}

/** default_channel 缺失或空串时回落 otio。 */
export function resolveDefaultChannel(value: unknown): string {
  return typeof value === "string" && value.trim() ? value : "otio";
}

export function channelLabelKey(key: string): I18nKey {
  return NLE_LABEL_KEYS[key] ?? "nle.bundle.label";
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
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

function fallbackChannels(): NleChannel[] {
  return NLE_CHANNEL_ORDER.map((key) => ({
    key,
    label: t(channelLabelKey(key)),
    note: "",
    ready: true,
  }));
}

export interface NleDeliveryPanelProps {
  projectId?: string;
  candidateId?: string;
  /** 交付成功后回调，用于父级刷新状态。 */
  onDelivered?: () => void;
}

export function NleDeliveryPanel({ projectId = "", candidateId = "", onDelivered }: NleDeliveryPanelProps = {}): ReactNode {
  const [channels, setChannels] = useState<NleChannel[]>([]);
  const [rawInfo, setRawInfo] = useState<Record<string, unknown> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string>("");
  const [loading, setLoading] = useState<boolean>(true);
  const [delivering, setDelivering] = useState<boolean>(false);
  const [selected, setSelected] = useState<string>("otio");
  const [defaultChannel, setDefaultChannel] = useState<string>("otio");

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
        const orderedChannels = orderNleChannels(raw.length ? raw : fallbackChannels());
        setChannels(orderedChannels);
        setRawInfo(record);
        const preferred = resolveDefaultChannel(record.default_channel);
        const resolved = orderedChannels.some((item) => item.key === preferred) ? preferred : orderedChannels[0]?.key ?? "otio";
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

  const deliver = (): void => {
    if (!projectId || !candidateId) return;
    setDelivering(true);
    setError(null);
    setMessage("");
    void callRawRpc("clip.deliver", {
      project_id: projectId,
      candidate_id: candidateId,
      channel: selected,
      place_in_app: false,
    })
      .then((raw) => {
        const record = (raw ?? {}) as Record<string, unknown>;
        const notes = Array.isArray(record.notes) ? record.notes.map((item) => String(item)).join("；") : "";
        setMessage(notes || t("nle.deliver.done"));
        onDelivered?.();
      })
      .catch((caught: unknown) => setError(resolveUnknownError(caught)))
      .finally(() => setDelivering(false));
  };

  if (loading) {
    return <div className="wb-panel__body wb-empty__hint">{t("nle.channel.loading")}</div>;
  }

  const ordered = channels.length ? channels : fallbackChannels();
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

  return (
    <div className="wb-panel__body">
      <div className="wb-nle" data-testid="nle-channels" data-tier={selectedCompat.tier ?? "standard"} data-compat-status={selectedCompat.compat_status ?? "unknown"}>
        {ordered.map((channel, index) => {
          const labelKey = channelLabelKey(channel.key);
          const label = hasI18nKey(labelKey) ? t(labelKey) : channel.label;
          const noteText = resolveChannelNote(channel);
          const active = selected === channel.key;
          return (
            <button
              key={channel.key}
              type="button"
              role="radio"
              aria-checked={active}
              data-channel={channel.key}
              data-order={index}
              data-tier={channel.tier ?? ""}
              data-compat-status={channel.compat_status ?? ""}
              className="wb-nle__card"
              onClick={() => setSelected(channel.key)}
            >
              <span className="wb-nle__order">{index + 1}</span>
              <span>
                <span className="wb-nle__name">{label}</span>
                <span className="wb-nle__order"> · {channel.key}</span>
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
            <span className="wb-nle__compat-title">{t("nle.compat.title")}：</span>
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
                {t(labelKey)}：{t(enabled ? "nle.cap.enabled" : "nle.cap.disabled")}
              </li>
            );
          })}
        </ul>
      ) : null}
      {showTopLevelFallbackNote && selectedCompat.note_code && hasI18nKey(selectedCompat.note_code) ? (
        <p className="wb-nle__note">{t(selectedCompat.note_code, noteVars)}</p>
      ) : null}
      <p className="wb-nle__note">{t("nle.channel.order.hint")}</p>
      {projectId && candidateId ? (
        <div className="wb-nle__deliver">
          <button type="button" className="wb-button wb-button--primary" onClick={deliver} disabled={delivering} data-testid="nle-deliver">
            <Send size={14} /> {t("nle.deliver")}
          </button>
          {message ? <span className="wb-nle__note" data-testid="nle-message">{message}</span> : null}
        </div>
      ) : (
        <p className="wb-nle__note">{t("nle.deliver.pickCandidate")}</p>
      )}
      {error ? <p className="wb-nle__note">{t("nle.channel.error")}：{error}</p> : null}
    </div>
  );
}
