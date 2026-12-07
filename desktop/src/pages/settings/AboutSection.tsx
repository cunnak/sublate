/**
 * AboutSection.tsx —— 关于页（M6-1）。
 * 版本号取 app.info，许可与字体声明逐字保留；上游致谢只出现在这一块。
 */
import type { ReactNode } from "react";
import { ExternalLink, Heart, RotateCcw } from "lucide-react";

import { SublateMark } from "../../components/SublateMark";
import { t } from "../../i18n";
import { useAsyncData } from "../../pages/business-shared";
import { callRawRpc } from "../../system/rpc";
import { asRecord, pickString } from "../../pages/business-shared";

export function AboutSection(): ReactNode {
  const info = useAsyncData(async () => asRecord(await callRawRpc("app.info")), []);
  const version = pickString(info.data ?? {}, ["version"]) || "—";
  const name = t("app.name");

  return (
    <div className="about" data-testid="about-section">
      <section className="about__hero">
        <div className="about__mark" aria-hidden="true">
          <SublateMark size={34} />
        </div>
        <div>
          <h1 className="about__name">{name}</h1>
          <p className="about__version wb-mono">v{version}</p>
          <p className="about__tagline">{t("about.tagline")}</p>
        </div>
      </section>

      <section className="about__card" data-testid="about-license">
        <h2 className="about__card-title">{t("about.license.title")}</h2>
        <p className="about__text">{t("about.license.body")}</p>
        <p className="about__links">
          <a className="about__link" href="https://opensource.org/licenses/MIT" target="_blank" rel="noreferrer">
            MIT License <ExternalLink size={12} />
          </a>
        </p>
      </section>

      <section className="about__card" data-testid="about-third-party">
        <h2 className="about__card-title">{t("about.thirdParty.title")}</h2>
        <p className="about__text">{t("about.thirdParty.body")}</p>
        <dl className="about__grid">
          <dt>{t("about.thirdParty.ffmpeg")}</dt><dd>{t("about.thirdParty.ffmpegNote")}</dd>
          <dt>{t("about.thirdParty.fonts")}</dt><dd>{t("about.thirdParty.fontsNote")}</dd>
          <dt>{t("about.thirdParty.runtime")}</dt><dd>{t("about.thirdParty.runtimeNote")}</dd>
        </dl>
        <p className="about__text about__text--muted">{t("about.thirdParty.notices")}</p>
      </section>

      <section className="about__card" data-testid="about-font">
        <h2 className="about__card-title">{t("about.font.title")}</h2>
        <p className="about__text about__text--verbatim" data-testid="about-font-statement">{t("about.font.statement")}</p>
      </section>

      <section className="about__card" data-testid="about-thanks">
        <h2 className="about__card-title"><Heart size={14} /> {t("about.thanks.title")}</h2>
        <p className="about__text">{t("about.thanks.body")}</p>
        <p className="about__text about__text--muted">{t("about.thanks.upstream")}</p>
      </section>

      <section className="about__card" data-testid="about-onboard">
        <h2 className="about__card-title">{t("settings.reopenOnboard.title")}</h2>
        <p className="about__text">{t("settings.reopenOnboard.hint")}</p>
        <p className="about__links">
          <button
            type="button"
            className="wb-button wb-button--secondary"
            data-testid="settings-reopen-onboard"
            onClick={() => { window.location.hash = "#/onboard"; }}
          >
            <RotateCcw size={14} /> {t("settings.reopenOnboard.button")}
          </button>
        </p>
      </section>

      <section className="about__card" data-testid="about-build">
        <h2 className="about__card-title">{t("about.build.title")}</h2>
        <dl className="about__grid">
          <dt>{t("about.build.version")}</dt><dd className="wb-mono">{version}</dd>
          <dt>{t("about.build.runtime")}</dt><dd className="wb-mono">Electron + React + TypeScript</dd>
          <dt>{t("about.build.channel")}</dt><dd>{t("about.build.channelValue")}</dd>
        </dl>
      </section>
    </div>
  );
}
