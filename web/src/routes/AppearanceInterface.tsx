import { useState, type CSSProperties } from "react";
import { Link, useLocation } from "react-router-dom";
import { OpeningLinksSetting } from "../components/links/OpeningLinksSetting";
import { LanguageSetting } from "../components/settings/LanguageSetting";
import { SubagentModeSetting } from "../components/sidebar/SubagentModeSetting";
import { rich } from "../lib/i18n/rich";
import { keep, said, type Said } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
import { onRadioGroupKeyDown, rovingTabIndex } from "../lib/radioArrows";
import {
  accentPresetFor,
  ACCENT_PRESETS,
  DEFAULT_ACCENT,
  normalizeAccent,
  onAccentFor,
} from "../theme/accent";
import { brandAccent, useBrand } from "../app/brand";
import { useAccent } from "../theme/accentStore";
import type { ThemeChoice, ThemeId } from "../theme/themes";
import { useTheme } from "../theme/themeStore";
import { accentVars } from "../theme/applyAccent";
import type { MotionChoice } from "../theme/motion";
import { useMotion } from "../theme/motionStore";
import a from "./Appearance.module.css";
import styles from "./Settings.module.css";
import { settingsPath } from "./settingsTabs";

/** `label` and `description` are kept messages, rendered with the page's `t`. */
const MODES: { id: ThemeChoice; label: Said; description: Said }[] = [
  { id: "dark", label: keep("appearance.interface.mode.dark"), description: keep("appearance.interface.mode.darkDesc") },
  { id: "light", label: keep("appearance.interface.mode.light"), description: keep("appearance.interface.mode.lightDesc") },
  {
    id: "system",
    label: keep("appearance.interface.matchDevice"),
    description: keep("appearance.interface.mode.systemDesc"),
  },
];

/** The motion choices (#1531, docs/design.md v2 §8). `system` follows the device's
 *  prefers-reduced-motion (Reduced when it asks, else Full). `label` and `description` are
 *  kept messages. */
const MOTIONS: { value: MotionChoice; label: Said; description: Said }[] = [
  {
    value: "system",
    label: keep("appearance.interface.matchDevice"),
    description: keep("appearance.interface.motion.systemDesc"),
  },
  {
    value: "full",
    label: keep("appearance.interface.motion.full"),
    description: keep("appearance.interface.motion.fullDesc"),
  },
  {
    value: "reduced",
    label: keep("appearance.interface.motion.reduced"),
    description: keep("appearance.interface.motion.reducedDesc"),
  },
  {
    value: "off",
    label: keep("appearance.interface.motion.off"),
    description: keep("appearance.interface.motion.offDesc"),
  },
];
const MODE_WORD: Record<"full" | "reduced" | "off", Said> = {
  full: keep("appearance.interface.motion.full"),
  reduced: keep("appearance.interface.motion.reduced"),
  off: keep("appearance.interface.motion.off"),
};

/** A miniature of the app in one mode: sidebar, title, a panel with a CTA (no status LED — a
 *  preview is not a state, design §3). Its ground is the mode's OWN, read from the canonical tokens
 *  through `data-theme-scope` (tokens.css, #1574) — a card shows ITS mode, not the one in force —
 *  and a custom accent is re-applied for that mode (`accentVars`), so the preview is what you
 *  would actually get. */
export function MiniApp({ mode, own }: { mode: ThemeId; own: string | null }) {
  const brand = useBrand();
  // The operator's own accent, derived for THIS miniature's mode, and set inline over a brand's
  // sheet when one is in force (#2551), as the app does. With no choice of their own nothing is
  // inline: the brand's sheet (or Nightjar's tokens) styles each mode through data-theme-scope.
  const vars = own === null ? null : accentVars(own, mode, brandAccent(brand, mode) !== null);
  return (
    <span
      className={a.mini}
      data-theme-scope={mode}
      data-testid="mini-app"
      style={(vars ?? undefined) as CSSProperties | undefined}
      aria-hidden="true"
    >
      <span className={a.miniSide}>
        <span className={`${a.bar} ${a.barAccent}`} style={{ width: "70%" }} />
        <span className={a.bar} style={{ width: "85%" }} />
        <span className={a.bar} style={{ width: "60%" }} />
        <span className={a.bar} style={{ width: "75%" }} />
      </span>
      <span className={a.miniMain}>
        <span className={`${a.bar} ${a.barStrong}`} style={{ width: "40%" }} />
        <span className={a.miniPanel}>
          <span className={`${a.bar} ${a.barStrong}`} style={{ width: "80%" }} />
          <span className={a.bar} style={{ width: "62%" }} />
          <span className={a.miniFoot}>
            <span className={a.bar} style={{ width: "40%" }} />
            <span className={a.miniCta} />
          </span>
        </span>
      </span>
    </span>
  );
}

/** A small stage for a Motion card (#1574): a light and two rows. Each card's class decides what
 *  moves on it — Full sweeps and breathes, Reduced holds a just-arrived row dim, Off is still — and
 *  nothing moves past what the PAGE's mode allows (motion.css). Decorative: the card is the radio. */
function MotionStage() {
  return (
    <span className={`${a.motionStage} nj-ambient`} aria-hidden="true">
      <span className={a.motionRow}>
        <span className={`${a.motionLed} nj-ambient`} />
        <span className={`${a.bar} ${a.barStrong}`} />
      </span>
      <span className={a.motionRow}>
        <span className={a.bar} />
      </span>
    </span>
  );
}

/** Settings → Appearance → Interface (#1494): how BattleLab itself looks — language (#2614), mode, motion (#1531), accent, the
 *  primary HQ contact (#1525), and how outside links open. The terminal and API-session looks have their own pages. */
export function AppearanceInterface() {
  const t = useT();
  const brand = useBrand();
  const { choice, setTheme } = useTheme();
  const { accent, own: ownChoice, setAccent } = useAccent();
  const own = ownChoice === undefined ? accent : ownChoice;
  const motion = useMotion();
  const motionDesc = said(t, MOTIONS.find((m) => m.value === motion.choice)?.description);
  // Draft for the free-text hex field — committed on Enter/blur so mid-typing (e.g. a
  // transient valid #rgb prefix) doesn't churn the live accent or the server. When the
  // accent changes elsewhere (a preset, the colour well, another device) we reflect it into
  // the field via React's render-phase "adjust state on change" pattern (no effect needed).
  const [hexDraft, setHexDraft] = useState(accent);
  const [syncedAccent, setSyncedAccent] = useState(accent);
  if (accent !== syncedAccent) {
    setSyncedAccent(accent);
    setHexDraft(accent);
  }
  const commitHex = () => {
    const norm = normalizeAccent(hexDraft);
    if (norm) setAccent(norm);
    else setHexDraft(accent); // reset an invalid entry back to the active accent
  };
  const preset = accentPresetFor(accent);
  // Forwarded on the in-page link exactly as the sidebar forwards it, so the validated `returnTo`
  // (where the gear was tapped from) survives the hop and Back still lands there.
  const location = useLocation();

  return (
    <section className={styles.section} aria-labelledby="appearance-h">
      <h2 id="appearance-h">{t("appearance.interface.title")}</h2>
      <p className={styles.hint}>{t("appearance.interface.hint", { product: brand.name })}</p>

      <LanguageSetting />

      <h3 className={styles.subhead} id="mode-h">
        {t("appearance.interface.modeTitle")}
      </h3>
      <div
        className={a.modes}
        role="radiogroup"
        aria-labelledby="mode-h"
        onKeyDown={onRadioGroupKeyDown}
      >
        {MODES.map((m, i) => {
          const on = choice === m.id;
          return (
            <button
              key={m.id}
              type="button"
              role="radio"
              aria-checked={on}
              tabIndex={rovingTabIndex(on, i, MODES.some((x) => x.id === choice))}
              className={on ? `${a.mode} ${a.on}` : a.mode}
              onClick={() => setTheme(m.id)}
            >
              <span className={a.modePreview}>
                {m.id === "system" ? (
                  <>
                    <MiniApp mode="dark" own={own} />
                    <MiniApp mode="light" own={own} />
                  </>
                ) : (
                  <MiniApp mode={m.id} own={own} />
                )}
              </span>
              <span className={a.modeLabel}>
                <span className={a.radio} aria-hidden="true" />
                <span className={a.modeText}>
                  <span className={a.modeName}>{said(t, m.label)}</span>
                  <span className={a.modeDesc}>{said(t, m.description)}</span>
                </span>
              </span>
            </button>
          );
        })}
      </div>

      <h3 className={styles.subhead} id="motion-h">
        {t("appearance.interface.motionTitle")}
      </h3>
      <p className={styles.hint}>{t("appearance.interface.motionHint")}</p>
      <div
        className={a.motions}
        role="radiogroup"
        aria-labelledby="motion-h"
        onKeyDown={onRadioGroupKeyDown}
        data-testid="motion-seg"
      >
        {MOTIONS.map((m, i) => {
          const on = motion.choice === m.value;
          return (
            <button
              key={m.value}
              type="button"
              role="radio"
              aria-checked={on}
              tabIndex={rovingTabIndex(on, i, true)}
              className={`${a.motion} ${a[`motion_${m.value}`] ?? ""} ${on ? a.on : ""}`}
              onClick={() => motion.setMotion(m.value)}
            >
              <MotionStage />
              <span className={a.modeLabel}>
                <span className={a.radio} aria-hidden="true" />
                <span className={a.modeText}>
                  <span className={a.modeName}>{said(t, m.label)}</span>
                </span>
              </span>
            </button>
          );
        })}
      </div>
      <p className={styles.hint} data-testid="motion-desc" aria-live="polite">
        {motionDesc}
        {motion.choice === "system"
          ? ` ${t("appearance.interface.motionNow", { mode: said(t, MODE_WORD[motion.mode]) })}`
          : ""}
      </p>

      <h3 className={styles.subhead} id="accent-h">
        {t("appearance.interface.accent")}
      </h3>
      <p className={styles.hint}>{t("appearance.interface.accentHint")}</p>
      <div
        className={a.swatches}
        role="radiogroup"
        aria-labelledby="accent-h"
        onKeyDown={onRadioGroupKeyDown}
      >
        {ACCENT_PRESETS.map((p, i) => (
          <button
            key={p.id}
            type="button"
            role="radio"
            aria-checked={accent === p.hex}
            tabIndex={rovingTabIndex(accent === p.hex, i, !!preset)}
            aria-label={p.label}
            title={p.label}
            className={accent === p.hex ? `${a.swatch} ${a.on}` : a.swatch}
            style={
              { "--dot": p.hex, "--dot-ink": onAccentFor(p.hex) } as CSSProperties
            }
            onClick={() => setAccent(p.hex)}
          />
        ))}
      </div>
      <div className={a.customRow}>
        <label className={a.well} title={t("appearance.interface.customColour")}>
          <input
            type="color"
            aria-label={t("appearance.interface.customAccent")}
            value={accent}
            onChange={(e) => setAccent(e.target.value)}
          />
        </label>
        <input
          type="text"
          inputMode="text"
          spellCheck={false}
          className={a.hex}
          aria-label={t("appearance.interface.hexValue")}
          value={hexDraft}
          onChange={(e) => setHexDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              commitHex();
            }
          }}
          onBlur={commitHex}
        />
        <button
          type="button"
          className={a.reset}
          disabled={accent === DEFAULT_ACCENT}
          onClick={() => setAccent(DEFAULT_ACCENT)}
        >
          {t("appearance.interface.reset")}
        </button>
        <span className={a.chosen} data-testid="accent-name">
          {preset ? preset.label : t("appearance.interface.customAccentName")}
          {accent === DEFAULT_ACCENT ? ` · ${t("appearance.interface.default")}` : ""}
        </span>
      </div>


      <OpeningLinksSetting />

      <SubagentModeSetting />

      <p className={a.moved}>
        {rich(t("appearance.interface.moved"), [
          (s) => (
            <Link to={settingsPath("terminal-appearance")} state={location.state}>
              {s}
            </Link>
          ),
          (s) => (
            <Link to={settingsPath("api-appearance")} state={location.state}>
              {s}
            </Link>
          ),
        ])}
      </p>
    </section>
  );
}
