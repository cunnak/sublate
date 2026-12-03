import { Check, ChevronDown } from "lucide-react";

import { t } from "../i18n";
import { setSkinPreference, useDesktopShellPrefs } from "../system/desktop-prefs";
import { SKIN_OPTIONS, type SkinChoice } from "../theme/skin";
import { Icon } from "./ui/Icon";
import { Popover } from "./ui/Popover";

export function ThemeMenu() {
  // 皮肤状态唯一源在 desktop-prefs：启动 hydrate、localStorage 回退与标题栏主题同步共用同一份。
  const { skin } = useDesktopShellPrefs();

  const current = SKIN_OPTIONS.find((option) => option.value === skin) ?? SKIN_OPTIONS[0];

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
    </Popover>
  );
}
