import { Check, ChevronDown } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { SKIN_OPTIONS, applySkin, isSkinChoice, readStoredSkin, type SkinChoice } from "../theme/skin";
import { Icon } from "./ui/Icon";
import { Popover } from "./ui/Popover";

export function ThemeMenu() {
  const [skin, setSkin] = useState<SkinChoice>(readStoredSkin);
  const userChosen = useRef(false);

  useEffect(() => {
    applySkin(skin);
  }, [skin]);

  // 挂载时从桌面桥接读取持久化偏好；无桥接/失败时保留 localStorage + studio 的本地降级。
  useEffect(() => {
    let cancelled = false;
    const bridge = window.wbDesktop;
    if (!bridge?.rpc) return;

    void bridge
      .rpc("app.desktop_prefs.get")
      .then((prefs) => {
        if (cancelled || userChosen.current || !isSkinChoice(prefs.skin)) return;
        setSkin(prefs.skin);
      })
      .catch(() => undefined);

    return () => {
      cancelled = true;
    };
  }, []);

  const current = SKIN_OPTIONS.find((option) => option.value === skin) ?? SKIN_OPTIONS[0];

  const chooseSkin = (next: SkinChoice) => {
    userChosen.current = true;
    setSkin(next);
    applySkin(next);
    try {
      const request = window.wbDesktop?.rpc("app.desktop_prefs.put", { skin: next });
      if (request) {
        void request.catch(() => undefined);
      }
    } catch {
      /* 浏览器预览/无桌面桥接时安全降级 */
    }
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
          aria-label={`切换皮肤，当前为${current.label}`}
        >
          <Icon icon={current.icon} size={16} className="wb-theme-menu__icon" />
          <span>{current.label}</span>
          <Icon icon={ChevronDown} size={14} />
        </button>
      }
    >
      <div role="menu" aria-label="皮肤">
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
              <span className="wb-theme-menu__item-label">{option.label}</span>
              {active ? <Icon icon={Check} size={14} className="wb-theme-menu__check" /> : null}
            </button>
          );
        })}
      </div>
    </Popover>
  );
}
