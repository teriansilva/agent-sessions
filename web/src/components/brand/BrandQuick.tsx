/** The compact brand form (#2636, #2551 W5): name, logo and accent, for the "Make it yours" wizard
 *  and the first-run setup's "Your brand" step.
 *
 *  It holds no state of its own beyond the draft: it reads `GET /api/brand`, asks the server's
 *  preview for the verdict while typing (debounced, latest wins, as Settings → Brand does) and saves
 *  the whole document through the same `PUT /api/brand`. Fields it doesn't show (tagline, links,
 *  wording) go back exactly as they were read. File checks and the rename rule are Settings'
 *  own (`brandForm`). A managed pack is read-only: the views show what it sets, and nothing saves. */
import { Lock, Upload } from "lucide-react";
import { withSubject } from "../../lib/fieldSentence";
import { protect, rich } from "../../lib/i18n/rich";
import { said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import { useBrand } from "../../app/brand";
import { FallbackLogo } from "./Brand";
import { BUILTIN_NAME, ROLE_INLINE, ROLE_LABEL, draftBrand, fallbackAccent, kb } from "./brandForm";
import s from "./BrandQuick.module.css";
import { LOGO_ROLES, type BrandDraft } from "./useBrandDraft";

function Err({ label, error }: { label: string; error: string | null | undefined }) {
  if (!error) return null;
  return (
    <span className={s.err} role="alert">
      {withSubject(label, error)}
    </span>
  );
}

/** Name, short name, Source once renamed, and the three logo files. */
export function BrandNameLogo({ d }: { d: BrandDraft }) {
  const t = useT();
  const live = useBrand();
  const { editor, doc } = d;
  if (!editor || !doc) return null;
  const renamed = doc.name !== BUILTIN_NAME;
  const draft = draftBrand(live, doc, d.urlOf, d.preview?.generated_icon ?? null);
  return (
    <div className={s.form} data-testid="brand-quick-name">
      <div className={s.fields}>
        <label className={s.field}>
          <span className={s.label}>{t("brand.form.productName")}</span>
          <input
            className={s.input}
            value={doc.name}
            maxLength={editor.limits.name_max}
            aria-invalid={d.errFor("name") ? true : undefined}
            onChange={(e) => d.setName(e.target.value)}
          />
          <Err label={t("brand.form.productName")} error={d.errFor("name")} />
        </label>
        <label className={s.field}>
          <span className={s.label}>{t("brand.form.shortName")}</span>
          <input
            className={s.input}
            value={doc.short_name}
            maxLength={editor.limits.name_max}
            aria-invalid={d.errFor("short_name") ? true : undefined}
            onChange={(e) => d.set({ short_name: e.target.value })}
          />
          <Err label={t("brand.form.shortName")} error={d.errFor("short_name")} />
        </label>
        {renamed && (
          <label className={`${s.field} ${s.wide} ${s.source}`} data-testid="brand-quick-source">
            <span className={s.label}>
              {rich(t("brand.quick.sourceLabel"), [(x) => <span className={s.req}>{x}</span>])}
            </span>
            <input
              className={s.input}
              value={doc.links.source_url}
              placeholder={t("brand.form.sourcePlaceholder")}
              aria-required="true"
              aria-invalid={d.errFor("links.source_url") ? true : undefined}
              onChange={(e) => d.setSource(e.target.value)}
            />
            <Err label={t("brand.quick.sourceSubject")} error={d.errFor("links.source_url")} />
            <span className={s.hint}>
              <Lock size={12} aria-hidden="true" /> {t("brand.quick.sourceHint")}
            </span>
          </label>
        )}
      </div>
      <div className={s.field}>
        <span className={s.label}>
          {rich(t("brand.quick.logoLabel", protect({ size: kb(editor.limits.svg_max_bytes) })), [
            (x) => <span className={s.opt}>{x}</span>,
          ])}
        </span>
        <div className={s.logos}>
          {LOGO_ROLES.map((role) => {
            const url = d.urlOf(role);
            const file = d.staged[role];
            // An empty slot shows what the brand falls back to (the stock kit, or the name and icon).
            const fallback = url ? null : FallbackLogo({ brand: draft, role });
            return (
              <div key={role} className={`${s.logo} ${url ? "" : s.empty}`} data-testid={`brand-quick-${role}`}>
                <span className={`${s.thumb} ${role === "mark" ? s.square : ""}`} data-theme-scope={role === "lockup_light" ? "light" : "dark"}>
                  {url ? <img src={url} alt="" /> : (fallback ?? <span className={s.none}>{t("brand.form.noFile")}</span>)}
                </span>
                <span className={s.role}>{ROLE_LABEL[role]}</span>
                <span className={s.file}>
                  {file
                    ? t("brand.form.fileUnsaved", { name: file.name, size: kb(file.size) })
                    : url
                      ? t("brand.form.saved")
                      : role === "mark" && renamed
                        ? t("brand.quick.markFromName")
                        : fallback
                          ? t("brand.form.default")
                          : t("brand.form.none")}
                </span>
                <label className={s.upload}>
                  <Upload size={13} aria-hidden="true" /> {url ? t("brand.form.replace") : t("brand.form.upload")}
                  <input
                    type="file"
                    className={s.hiddenInput}
                    accept="image/svg+xml,image/png"
                    aria-label={
                      url
                        ? t("brand.form.replaceAria", { what: ROLE_INLINE[role] })
                        : t("brand.form.uploadAria", { what: ROLE_INLINE[role] })
                    }
                    onChange={(e) => {
                      void d.pick(role, e.target.files?.[0]);
                      e.target.value = "";
                    }}
                  />
                </label>
                {d.fileErr[role] && (
                  <span className={s.err} role="alert">
                    {said(t, d.fileErr[role])}
                  </span>
                )}
                <Err label={ROLE_LABEL[role]} error={d.errFor(role)} />
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

/** One accent per mode, with the server's contrast verdict. */
export function BrandColours({ d }: { d: BrandDraft }) {
  const t = useT();
  const { doc } = d;
  if (!doc) return null;
  return (
    <div className={s.accents} data-testid="brand-quick-colours">
      {(["dark", "light"] as const).map((theme) => {
        const verdict = d.preview?.themes[theme];
        const err = d.errFor(`colors.${theme}`);
        const fallback = fallbackAccent(doc, theme);
        return (
          <div className={s.accent} key={theme}>
            <span className={s.label}>{theme === "dark" ? t("brand.form.darkMode") : t("brand.form.lightMode")}</span>
            <span className={s.pair}>
              <span className={s.swatch} style={{ background: verdict?.family.accent ?? fallback }} aria-hidden="true" />
              <input
                className={`${s.input} ${s.hex}`}
                value={doc.colors?.[theme]?.accent ?? ""}
                placeholder={fallback}
                aria-label={theme === "dark" ? t("brand.form.accentDarkAria") : t("brand.form.accentLightAria")}
                aria-invalid={err ? true : undefined}
                onChange={(e) => d.setAccent(theme, e.target.value)}
              />
            </span>
            <span className={s.verdict} data-testid={`brand-quick-contrast-${theme}`}>
              {verdict && !err && (
                <>
                  {rich(t("brand.form.contrast", protect({ ratio: verdict.on_accent_contrast.toFixed(1) })), [
                    (x) => <span className={s.ok}>{x}</span>,
                  ])}
                </>
              )}
            </span>
            <Err label={theme === "dark" ? t("brand.quick.darkAccent") : t("brand.quick.lightAccent")} error={err} />
          </div>
        );
      })}
    </div>
  );
}

/** A managed pack: what it sets, and where that changes. Nothing here saves. */
export function BrandReadOnly({ d }: { d: BrandDraft }) {
  const t = useT();
  const { editor, doc } = d;
  if (!editor || !doc) return null;
  const lockup = d.urlOf("lockup_dark");
  return (
    <div className={s.form} data-testid="brand-quick-managed">
      <p className={s.lockline}>
        <Lock size={14} aria-hidden="true" />
        <span>{rich(t("brand.quick.managed", protect({ pack: editor.pack_id })), [(x) => <b>{x}</b>])}</span>
      </p>
      <dl className={s.ro}>
        <dt>{t("brand.quick.roName")}</dt>
        <dd>{doc.name}</dd>
        <dt>{t("brand.form.shortName")}</dt>
        <dd>{doc.short_name || doc.name}</dd>
        {doc.links.source_url && (
          <>
            <dt>{t("brand.quick.roSource")}</dt>
            <dd>{doc.links.source_url}</dd>
          </>
        )}
        {lockup && (
          <>
            <dt>{t("brand.quick.roLogo")}</dt>
            <dd>
              <span className={s.roLogo} data-theme-scope="dark">
                <img src={lockup} alt={t("brand.quick.logoAlt", { name: doc.name })} />
              </span>
            </dd>
          </>
        )}
        {(doc.colors?.dark?.accent || doc.colors?.light?.accent) && (
          <>
            <dt>{t("brand.quick.roAccent")}</dt>
            <dd className={s.roAccents}>
              {(["dark", "light"] as const).map((m) =>
                doc.colors?.[m]?.accent ? (
                  <span key={m}>
                    <span className={s.chip} style={{ background: doc.colors[m]!.accent }} aria-hidden="true" />
                    {m === "dark" ? t("brand.quick.roDark") : t("brand.quick.roLight")} {doc.colors[m]!.accent}
                  </span>
                ) : null,
              )}
            </dd>
          </>
        )}
      </dl>
    </div>
  );
}

/** A refusal on a field the step doesn't show, or a failed request: said, never swallowed. */
export function BrandSaveNote({ d, fields }: { d: BrandDraft; fields: readonly string[] }) {
  const t = useT();
  // Only a refusal Save got: the live preview's verdict on a field shown elsewhere is no news here.
  const p = d.saveProblem;
  const elsewhere =
    p && !fields.some((f) => p.field === f || p.field.startsWith(`${f}.`)) ? `${p.field ? `${p.field}: ` : ""}${p.message}` : null;
  const msg = d.failed ?? elsewhere;
  if (d.loadErr)
    return (
      <p className={s.err} role="alert">
        {t("brand.form.loadFailed", { error: d.loadErr })}
      </p>
    );
  if (!msg) return null;
  return (
    <p className={s.err} role="alert" data-testid="brand-quick-error">
      {t("brand.form.notSaved", { error: msg })}
    </p>
  );
}
