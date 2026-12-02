/**
 * RouteAbout.tsx —— #/about 独立关于页。
 */
import type { ReactNode } from "react";
import { ArrowLeft } from "lucide-react";

import { t } from "../i18n";
import { PageFrame } from "./business-shared";
import { AboutSection } from "./settings/AboutSection";

export function RouteAbout(): ReactNode {
  return (
    <PageFrame testId="about-page" className="wb-page--about">
      <div className="wb-page__toolbar">
        <button type="button" className="wb-button wb-button--secondary" onClick={() => { window.location.hash = "#/"; }} data-testid="about-back">
          <ArrowLeft size={14} /> {t("about.back")}
        </button>
      </div>
      <AboutSection />
    </PageFrame>
  );
}
