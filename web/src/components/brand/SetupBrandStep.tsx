/** First-run setup's "Your brand" step (#2636), white-label edition only, right after Secure: name,
 *  Source once renamed, logo and accent in one compact form. Next saves through Settings → Brand's
 *  own route; a refusal keeps the draft and stays. Skip moves on and saves nothing. Lazy: a stock
 *  install never loads it. */
import { ArrowLeft, ArrowRight, Settings as SettingsIcon } from "lucide-react";
import { Link } from "react-router-dom";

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
      title="Your brand"
      desc="Name this deck and give it your logo and colour. You can skip this and change everything later in Settings → Brand. A new name needs a source link."
    >
      <div data-testid="setup-brand-step" aria-busy={!d.editor && !d.loadErr ? true : undefined}>
        {d.editor &&
          (d.ro ? (
            <BrandReadOnly d={d} />
          ) : (
            <div className={s.form}>
              <BrandNameLogo d={d} />
              <div className={s.field}>
                <span className={s.label}>Accent colour</span>
                <BrandColours d={d} />
              </div>
            </div>
          ))}
        <BrandSaveNote d={d} fields={[...NAME_LOGO_FIELDS, ...COLOUR_FIELDS]} />
        <p className={styles.copy}>
          <SettingsIcon size={13} aria-hidden="true" /> More in{" "}
          <Link to={settingsPath("brand")} onClick={onSettings}>
            Settings → Brand
          </Link>
          : tagline, links, link preview, wording.
        </p>
      </div>
      <Foot>
        <button type="button" className={styles.ghost} onClick={onNext} disabled={d.busy}>
          Skip
        </button>
        <span className={styles.grow} />
        <button type="button" className={styles.btn} onClick={onBack} disabled={d.busy}>
          <ArrowLeft size={14} /> Back
        </button>
        <button
          type="button"
          className={`${styles.pri} shine`}
          onClick={() => void next()}
          disabled={d.busy || (!d.editor && !d.loadErr)}
          data-testid="setup-brand-next"
        >
          Next <ArrowRight size={14} />
        </button>
      </Foot>
    </Step>
  );
}
