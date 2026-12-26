/** The compact language picker on setup's first step (#2614): Automatic and every shipped
 *  language in its own name, a language still in beta marked so.
 *
 *  **It shows what is in force.** A fresh install follows the browser (`auto`, seeded by the
 *  installer), so a German browser opens setup in German and this reads "Deutsch (beta)", not
 *  "Automatic": the operator sees their language, and that it is the one they are reading. Where
 *  the browser's language does not ship, or is English, it reads Automatic. An explicit choice
 *  shows itself. Nothing is saved until the operator picks.
 *
 *  A pick applies at once and is saved for the instance through the language store (the same
 *  path as Settings → Appearance → Language). A refused save falls back to what is stored and
 *  says so: it never looks saved. An accepted save the page could not read back stays shown and
 *  says it is unconfirmed (`LanguageUnconfirmed`). */
import { ChevronDown, Globe } from "lucide-react";
import { useState } from "react";

import { AUTO, LANGUAGES, resolveLanguage, SOURCE_LANGUAGE } from "../../lib/i18n/languages";
import { useLanguage } from "../../lib/i18n/languageStore";
import { useT } from "../../lib/i18n/useT";
import styles from "../../routes/Onboarding.module.css";
import { LanguageUnconfirmed } from "../settings/LanguageUnconfirmed";

const nameOf = (code: string) => LANGUAGES.find((l) => l.code === code)?.name ?? code;

export function LanguageSelect() {
  const t = useT();
  const { choice, language, saving, setChoice } = useLanguage();
  /** Whether the operator picked Automatic here. Everything else this shows comes from the
   *  language store (the pick being saved, an accepted one, else the server's), so it can never
   *  disagree with the language in force; this only keeps an explicit Automatic reading Automatic
   *  where a non-English browser would otherwise show its language. */
  const [autoPicked, setAutoPicked] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const shown = choice !== AUTO ? choice : autoPicked || language === SOURCE_LANGUAGE ? AUTO : language;

  const pick = (next: string) => {
    if (saving) return; // one save at a time: the select stays on the pick being saved
    setAutoPicked(next === AUTO);
    setError(null);
    setChoice(next).catch((e: unknown) => {
      setAutoPicked(false);
      setError(t("language.saveFailed", { error: e instanceof Error && e.message ? e.message : "?" }));
    });
  };

  return (
    <div>
      <span className={styles.lang}>
        <Globe size={14} className={styles.langIcon} aria-hidden="true" />
        <select
          className="nj-field"
          aria-label={t("language.title")}
          value={shown}
          aria-busy={saving}
          onChange={(e) => pick(e.target.value)}
          data-testid="setup-language"
        >
          <option value={AUTO}>{t("language.autoOption", { language: nameOf(resolveLanguage(AUTO)) })}</option>
          {LANGUAGES.map((l) => (
            <option key={l.code} value={l.code} lang={l.code}>
              {l.beta ? t("language.withBeta", { name: l.name }) : l.name}
            </option>
          ))}
        </select>
        <ChevronDown size={14} className={styles.langChevron} aria-hidden="true" />
      </span>
      {error && (
        <p className={styles.err} role="alert">
          {error}
        </p>
      )}
      <LanguageUnconfirmed />
    </div>
  );
}
