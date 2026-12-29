/** The wording style choice (#2551 W4): BattleLab or Neutral. One control for Settings → Brand and
 *  the "Make it yours" wizard's Wording step, so both say the same thing; each saves through
 *  `PUT /api/brand` as before. Only words change: the choice never alters a screen or a rule. */
import { useT } from "../../lib/i18n/useT";
import { BUILTIN_NAME } from "./brandForm";
import s from "./BrandSettings.module.css";

export type WordingStyle = "battlelab" | "neutral";

export function WordingStylePicker({
  value,
  onChange,
  disabled,
}: {
  value: WordingStyle;
  onChange: (style: WordingStyle) => void;
  disabled?: boolean;
}) {
  const t = useT();
  const options: [WordingStyle, string, string][] = [
    ["battlelab", BUILTIN_NAME, t("brand.wording.battlelab")],
    ["neutral", t("brand.wording.neutralName"), t("brand.wording.neutral")],
  ];
  return (
    <div className={s.styles} role="radiogroup" aria-label={t("brand.wording.label")} data-testid="brand-wording">
      {options.map(([style, label, desc]) => (
        <button
          key={style}
          type="button"
          role="radio"
          aria-checked={value === style}
          className={`${s.style} ${value === style ? s.on : ""}`}
          disabled={disabled}
          onClick={() => onChange(style)}
          data-testid={`brand-wording-${style}`}
        >
          <span className={s.styleName}>{label}</span>
          <span className={s.styleDesc}>{desc}</span>
        </button>
      ))}
    </div>
  );
}
