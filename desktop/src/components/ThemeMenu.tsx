import { Check, ChevronDown, RotateCcw } from "lucide-react";

import { t } from "../i18n";
import { setSkinPreference, useDesktopShellPrefs } from "../system/desktop-prefs";
import {
  ACCENT_PRESETS,
  readCssVarColorHex,
  readEffectiveAccentHex,
  setAccentPreference,
  useAccentPreference,
} from "../theme/accent";
import { SKIN_OPTIONS, type SkinChoice } from "../theme/skin";
import { Icon } from "./ui/Icon";
import { Popover } from "./ui/Popover";

export function ThemeMenu() {
  // 皮肤状态唯一源在 desktop-prefs：启动 hydrate、localStorage 回退与标题栏主题同步共用同一份。
  const { skin } = useDesktopShellPrefs();
  const customAccent = useAccentPreference();

  const current = SKIN_OPTIONS.find((option) => option.value === skin) ?? SKIN_OPTIONS[0];
  const effectiveHex = customAccent ?? readEffectiveAccentHex();

  const chooseSkin = (next: SkinChoice) => {
    setSkinPreference(next);
  };

  return (
    <Popover
      align="end"
      contentTestId="theme-menu-content"
      contentClassName="wb-theme-menu__content"
      trigger={
        <button
          type="button"
          className="wb-theme-menu__trigger"
          data-testid="theme-menu-trigger"
          aria-label={t("theme.menu.trigger", { skin: t(current.labelKey) })}
        >
          <Icon icon={current.icon} size={16} className="wb-theme-menu__icon" />
          <span>{t(current.labelKey)}</span>
          <Icon icon={ChevronDown} size={14} />
        </button>
      }
    >
      <div role="menu" aria-label={t("theme.menu.label")}>
        {SKIN_OPTIONS.map((option) => {
          const active = option.value === skin;
          return (
            <button
              key={option.value}
              type="button"
              role="menuitemradio"
              aria-checked={active}
              data-active={active ? "true" : "false"}
              data-testid={`theme-menu-item-${option.value}`}
              className="wb-theme-menu__item"
              onClick={() => chooseSkin(option.value)}
            >
              <Icon icon={option.icon} size={15} className="wb-theme-menu__icon" />
              <span className="wb-theme-menu__item-label">{t(option.labelKey)}</span>
              {active ? <Icon icon={Check} size={14} className="wb-theme-menu__check" /> : null}
            </button>
          );
        })}
      </div>

      <div className="wb-theme-menu__divider" aria-hidden="true" />

      <div className="wb-theme-menu__palette" data-testid="theme-accent-palette">
        <div className="wb-theme-menu__palette-head">
          <span className="wb-theme-menu__palette-title">{t("theme.accent.title")}</span>
          {customAccent ? (
            <button
              type="button"
              className="wb-theme-menu__palette-reset"
              data-testid="theme-accent-reset"
              title={t("theme.accent.reset")}
              onClick={() => setAccentPreference(null)}
            >
              <Icon icon={RotateCcw} size={12} />
              <span>{t("theme.accent.reset")}</span>
            </button>
          ) : (
            <span className="wb-theme-menu__palette-tag">{t("theme.accent.skinDefault")}</span>
          )}
        </div>

        <div className="wb-theme-menu__swatches" role="group" aria-label={t("theme.accent.title")}>
          {ACCENT_PRESETS.map((preset) => {
            const presetHex = readCssVarColorHex(preset.cssVar);
            const active = Boolean(customAccent && presetHex && customAccent === presetHex);
            return (
              <button
                key={preset.id}
                type="button"
                className="wb-accent-swatch"
                data-active={active ? "true" : "false"}
                data-testid={`theme-accent-swatch-${preset.id}`}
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

        <label className="wb-theme-menu__picker">
          <input
            type="color"
            className="wb-accent-input"
            data-testid="theme-accent-picker"
            aria-label={t("theme.accent.custom")}
            value={effectiveHex || undefined}
            onChange={(event) => setAccentPreference(event.target.value)}
          />
          <span className="wb-theme-menu__picker-label">{t("theme.accent.custom")}</span>
          <span className="wb-theme-menu__picker-hex wb-mono">{effectiveHex}</span>
        </label>
      </div>
    </Popover>
  );
}
