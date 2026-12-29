/** First-run setup's "Your brand" step (#2636), white-label edition only, right after Secure: name,
 *  Source once renamed, logo and accent in one compact form. Next saves through Settings → Brand's
 *  own route; a refusal keeps the draft and stays. Skip moves on and saves nothing. Lazy: a stock
 *  install never loads it. */
import { ArrowLeft, ArrowRight, Settings as SettingsIcon } from "lucide-react";
import { Link } from "react-router-dom";

import { rich } from "../../lib/i18n/rich";
import { useT } from "../../lib/i18n/useT";
import { settingsPath } from "../../routes/settingsTabs";
import styles from "../../routes/Onboarding.module.css";
import { Foot, Step } from "../onboarding/chrome";
import {
  BrandColours,
  BrandNameLogo,
  BrandReadOnly,
  BrandSaveNote,
} from "./BrandQuick";
import { COLOUR_FIELDS, NAME_LOGO_FIELDS, useBrandDraft } from "./useBrandDraft";
import s from "./BrandQuick.module.css";

export default function SetupBrandStep({
  onBack,
  onNext,
  onSettings,
}: {
  onBack: () => void;
  onNext: () => void;
  /** The link to the full Brand page: closing setup first is the caller's call. */
  onSettings: () => void;
}) {
  const d = useBrandDraft();
  const t = useT();
  const next = async () => {
    // A brand that didn't load can't be saved here: setup goes on; Settings → Brand is the place.
    if (d.loadErr) return onNext();
    // Already read-only (a managed pack): there is nothing to save, so Next goes on. A lock that
    // appears during this save turns the step into guidance first; the next press goes on.
    if (d.ro) return onNext();
    if ((await d.save()) === "saved") onNext();
  };
  return (
    <Step
      title={t("brand.setup.title")}
      desc={t("brand.setup.desc")}
    >
      <div data-testid="setup-brand-step" aria-busy={!d.editor && !d.loadErr ? true : undefined}>
        {d.editor &&
          (d.ro ? (
            <BrandReadOnly d={d} />
          ) : (
            <div className={s.form}>
              <BrandNameLogo d={d} />
              <div className={s.field}>
                <span className={s.label}>{t("brand.form.accentColour")}</span>
                <BrandColours d={d} />
              </div>
            </div>
          ))}
        <BrandSaveNote d={d} fields={[...NAME_LOGO_FIELDS, ...COLOUR_FIELDS]} />
        <p className={styles.copy}>
          <SettingsIcon size={13} aria-hidden="true" />{" "}
          {rich(t("brand.setup.more"), [
            (x) => (
              <Link to={settingsPath("brand")} onClick={onSettings}>
                {x}
              </Link>
            ),
          ])}
        </p>
      </div>
      <Foot>
        <button type="button" className={styles.ghost} onClick={onNext} disabled={d.busy}>
          {t("brand.common.skip")}
        </button>
        <span className={styles.grow} />
        <button type="button" className={styles.btn} onClick={onBack} disabled={d.busy}>
          <ArrowLeft size={14} /> {t("brand.common.back")}
        </button>
        <button
          type="button"
          className={`${styles.pri} shine`}
          onClick={() => void next()}
          disabled={d.busy || (!d.editor && !d.loadErr)}
          data-testid="setup-brand-next"
        >
          {t("brand.common.next")} <ArrowRight size={14} />
        </button>
      </Foot>
    </Step>
  );
}
