/** Settings → Appearance → Interface → Language (#2614): Automatic and every shipped language,
 *  each in its own name, a language still in beta marked so, and each card showing how a date and
 *  a number read in it.
 *
 *  The language is the instance's, not the device's (see `LanguageProvider`): a pick applies at
 *  once and is saved through the language store. A refused save moves the selection back to what
 *  is stored and says why; it never looks saved. An accepted save this page could not read back stays
 *  selected and says it is unconfirmed. */
import { useState } from "react";

import { formatDate, formatNumber, formattingLocale } from "../../lib/i18n/format";
import { AUTO, LANGUAGES, resolveLanguage } from "../../lib/i18n/languages";
import { useLanguage } from "../../lib/i18n/languageStore";
import { rich } from "../../lib/i18n/rich";
import { useT } from "../../lib/i18n/useT";
import { onRadioGroupKeyDown, rovingTabIndex } from "../../lib/radioArrows";
import styles from "../../routes/Settings.module.css";
import { LanguageUnconfirmed } from "./LanguageUnconfirmed";

/** The sample every card formats: a fixed day and a number with a fraction and a thousands step. */
const SAMPLE_DAY = new Date(2026, 11, 14);
const SAMPLE_NUMBER = 1234.5;

const nameOf = (code: string) => LANGUAGES.find((l) => l.code === code)?.name ?? code;

function sample(code: string): string {
  const locale = formattingLocale(code);
  return `${formatDate(SAMPLE_DAY, { dateStyle: "short" }, locale)} · ${formatNumber(SAMPLE_NUMBER, undefined, locale)}`;
}

export function LanguageSetting() {
  const t = useT();
  const { choice, saving, setChoice } = useLanguage();
  const [error, setError] = useState<string | null>(null);
  const options = [
    { code: AUTO, name: t("language.auto"), desc: t("language.autoFollows", { language: nameOf(resolveLanguage(AUTO)) }), beta: false },
    ...LANGUAGES.map((l) => ({ code: l.code, name: l.name, desc: sample(l.code), beta: l.beta })),
  ];
  const known = options.some((o) => o.code === choice);

  const pick = (code: string) => {
    if (code === choice || saving) return; // one save at a time

    setError(null);
    setChoice(code).catch((e: unknown) => {
      setError(t("language.saveFailed", { error: e instanceof Error && e.message ? e.message : "?" }));
    });
  };

  return (
    <>
      <h3 className={styles.subhead} id="language-h">
        {t("language.title")}
      </h3>
      <p className={styles.hint}>{t("language.hint")}</p>
      <div
        className={styles.themes}
        role="radiogroup"
        aria-labelledby="language-h"
        aria-busy={saving}
        onKeyDown={onRadioGroupKeyDown}
        data-testid="language-setting"
      >
        {options.map((o, i) => {
          const on = choice === o.code;
          return (
            <button
              key={o.code}
              type="button"
              role="radio"
              aria-checked={on}
              tabIndex={rovingTabIndex(on, i, known)}
              className={on ? `${styles.themeCard} ${styles.active}` : styles.themeCard}
              onClick={() => pick(o.code)}
              data-language={o.code}
            >
              <span className={styles.themeName}>
                <span lang={o.code === AUTO ? undefined : o.code}>{o.name}</span>
                {o.beta && <span className="nj-stamp is-hud">{t("language.beta")}</span>}
              </span>
              <span className={styles.themeDesc}>{o.desc}</span>
            </button>
          );
        })}
      </div>
      {error && (
        <p className="nj-error" role="alert">
          {error}
        </p>
      )}
      <LanguageUnconfirmed />
      <p className={styles.hint}>
        {t("language.formats")}
        {LANGUAGES.some((l) => l.beta) && (
          <>
            {" "}
            {rich(t("language.betaNote"), [(s) => <span className="nj-stamp is-hud">{s}</span>])}
          </>
        )}
      </p>
    </>
  );
}
