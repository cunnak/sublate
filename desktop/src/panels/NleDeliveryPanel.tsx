/**
 * NleDeliveryPanel.tsx —— 合并导出的 NLE 交付通道（预埋 5 前向兼容口径）。
 * ---------------------------------------------------------------------------
 * 后端 nle.CHANNELS 的物理顺序是 ("jianying","otio","bundle")，剪映在最前。
 * 换壳期前端口径固定为 otio → bundle → jianying，且默认通道回落 otio，
 * 避免默认落到 6.0+ 已加密的剪映草稿。后端 nle.py 一字不改。
 */
import { useEffect, useState, type ReactNode } from "react";
import { AlertTriangle, Check } from "lucide-react";

import { hasI18nKey, t, type I18nKey } from "../i18n";
import { resolveUnknownError } from "../i18n/error-message";
import { callRpc, hasDesktopBridge } from "../system/rpc";
import { Icon } from "../components/ui/Icon";

export interface NleChannel {
  key: string;
  label: string;
  note: string;
  ready: boolean;
}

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

function fallbackChannels(): NleChannel[] {
  return NLE_CHANNEL_ORDER.map((key) => ({
    key,
    label: t(channelLabelKey(key)),
    note: "",
    ready: true,
  }));
}

export function NleDeliveryPanel(): ReactNode {
  const [channels, setChannels] = useState<NleChannel[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [selected, setSelected] = useState<string>("otio");

  useEffect(() => {
    let alive = true;
    if (!hasDesktopBridge()) {
      setChannels(fallbackChannels());
      setLoading(false);
      return () => {
        alive = false;
      };
    }
    void callRpc("nle.info")
      .then((result) => {
        if (!alive) return;
        const raw = Array.isArray(result?.channels) ? (result.channels as NleChannel[]) : [];
        const orderedChannels = orderNleChannels(raw.length ? raw : fallbackChannels());
        setChannels(orderedChannels);
        const preferred = resolveDefaultChannel((result as { default_channel?: unknown } | null)?.default_channel);
        setSelected(orderedChannels.some((item) => item.key === preferred) ? preferred : orderedChannels[0]?.key ?? "otio");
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

  if (loading) {
    return <div className="wb-panel__body wb-empty__hint">{t("nle.channel.loading")}</div>;
  }

  const ordered = channels.length ? channels : fallbackChannels();
  const jianying = ordered.find((item) => item.key === "jianying");

  return (
    <div className="wb-panel__body">
      <div className="wb-nle" data-testid="nle-channels">
        {ordered.map((channel, index) => {
          const labelKey = channelLabelKey(channel.key);
          const label = hasI18nKey(labelKey) ? t(labelKey) : channel.label;
          const active = selected === channel.key;
          return (
            <button
              key={channel.key}
              type="button"
              role="radio"
              aria-checked={active}
              data-channel={channel.key}
              data-order={index}
              className="wb-nle__card"
              onClick={() => setSelected(channel.key)}
            >
              <span className="wb-nle__order">{index + 1}</span>
              <span>
                <span className="wb-nle__name">{label}</span>
                <span className="wb-nle__order"> · {channel.key}</span>
                {channel.note ? <div className="wb-nle__note">{channel.note}</div> : null}
                {index === 0 ? <div className="wb-nle__default">{t("nle.channel.default")}</div> : null}
              </span>
              {active ? <Icon icon={Check} size={14} /> : null}
            </button>
          );
        })}
      </div>
      {jianying ? (
        <div className="wb-nle__compat" data-testid="nle-jianying-compat">
          <Icon icon={AlertTriangle} size={14} />
          <span>
            <span className="wb-nle__compat-title">{t("nle.compat.title")}：</span>
            {t("nle.jianying.v5_limit")}
          </span>
        </div>
      ) : null}
      <p className="wb-nle__note">{t("nle.channel.order.hint")}</p>
      {error ? <p className="wb-nle__note">{t("nle.channel.error")}：{error}</p> : null}
    </div>
  );
}
