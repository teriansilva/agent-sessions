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
import { BUILTIN_NAME, ROLE_LABEL, kb } from "./brandForm";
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
  const { editor, doc } = d;
  if (!editor || !doc) return null;
  const renamed = doc.name !== BUILTIN_NAME;
  return (
    <div className={s.form} data-testid="brand-quick-name">
      <div className={s.fields}>
        <label className={s.field}>
          <span className={s.label}>Product name</span>
          <input
            className={s.input}
            value={doc.name}
            maxLength={editor.limits.name_max}
            aria-invalid={d.errFor("name") ? true : undefined}
            onChange={(e) => d.setName(e.target.value)}
          />
          <Err label="Product name" error={d.errFor("name")} />
        </label>
        <label className={s.field}>
          <span className={s.label}>Short name</span>
          <input
            className={s.input}
            value={doc.short_name}
            maxLength={editor.limits.name_max}
            aria-invalid={d.errFor("short_name") ? true : undefined}
            onChange={(e) => d.set({ short_name: e.target.value })}
          />
          <Err label="Short name" error={d.errFor("short_name")} />
        </label>
        {renamed && (
          <label className={`${s.field} ${s.wide} ${s.source}`} data-testid="brand-quick-source">
            <span className={s.label}>
              Source code <span className={s.req}>{"// required once renamed"}</span>
            </span>
            <input
              className={s.input}
              value={doc.links.source_url}
              placeholder="https://git.example.com/your-fork"
              aria-required="true"
              aria-invalid={d.errFor("links.source_url") ? true : undefined}
              onChange={(e) => d.setSource(e.target.value)}
            />
            <Err label="Source code" error={d.errFor("links.source_url")} />
            <span className={s.hint}>
              <Lock size={12} aria-hidden="true" /> AGPL: a renamed deck links to the source it runs, with your changes. This link always
              shows.
            </span>
          </label>
        )}
      </div>
      <div className={s.field}>
        <span className={s.label}>
          Logo <span className={s.opt}>{`// SVG up to ${kb(editor.limits.svg_max_bytes)} or PNG`}</span>
        </span>
        <div className={s.logos}>
          {LOGO_ROLES.map((role) => {
            const url = d.urlOf(role);
            const file = d.staged[role];
            return (
              <div key={role} className={`${s.logo} ${url ? "" : s.empty}`} data-testid={`brand-quick-${role}`}>
                <span className={`${s.thumb} ${role === "mark" ? s.square : ""}`} data-theme-scope={role === "lockup_light" ? "light" : "dark"}>
                  {url ? <img src={url} alt="" /> : <span className={s.none}>No file</span>}
                </span>
                <span className={s.role}>{ROLE_LABEL[role]}</span>
                <span className={s.file}>
                  {file ? `${file.name} · ${kb(file.size)} · unsaved` : url ? "Saved" : role === "mark" ? "Made from the name if empty" : "None"}
                </span>
                <label className={s.upload}>
                  <Upload size={13} aria-hidden="true" /> {url ? "Replace" : "Upload"}
                  <input
                    type="file"
                    className={s.hiddenInput}
                    accept="image/svg+xml,image/png"
                    aria-label={`${url ? "Replace" : "Upload"} ${ROLE_LABEL[role].toLowerCase()}`}
                    onChange={(e) => {
                      void d.pick(role, e.target.files?.[0]);
                      e.target.value = "";
                    }}
                  />
                </label>
                {d.fileErr[role] && (
                  <span className={s.err} role="alert">
                    {d.fileErr[role]}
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
  const { doc } = d;
  if (!doc) return null;
  return (
    <div className={s.accents} data-testid="brand-quick-colours">
      {(["dark", "light"] as const).map((theme) => {
        const verdict = d.preview?.themes[theme];
        const err = d.errFor(`colors.${theme}`);
        return (
          <div className={s.accent} key={theme}>
            <span className={s.label}>{theme === "dark" ? "Dark mode" : "Light mode"}</span>
            <span className={s.pair}>
              <span className={s.swatch} style={verdict ? { background: verdict.family.accent } : undefined} aria-hidden="true" />
              <input
                className={`${s.input} ${s.hex}`}
                value={doc.colors?.[theme]?.accent ?? ""}
                placeholder={theme === "light" ? "same as dark" : "#rrggbb"}
                aria-label={`Accent colour, ${theme} mode`}
                aria-invalid={err ? true : undefined}
                onChange={(e) => d.setAccent(theme, e.target.value)}
              />
            </span>
            <span className={s.verdict} data-testid={`brand-quick-contrast-${theme}`}>
              {verdict && !err && (
                <>
                  <span className={s.ok}>AA ✓</span> text on accent {verdict.on_accent_contrast.toFixed(1)}:1
                </>
              )}
            </span>
            <Err label={`The ${theme} accent`} error={err} />
          </div>
        );
      })}
    </div>
  );
}

/** A managed pack: what it sets, and where that changes. Nothing here saves. */
export function BrandReadOnly({ d }: { d: BrandDraft }) {
  const { editor, doc } = d;
  if (!editor || !doc) return null;
  const lockup = d.urlOf("lockup_dark");
  return (
    <div className={s.form} data-testid="brand-quick-managed">
      <p className={s.lockline}>
        <Lock size={14} aria-hidden="true" />
        <span>
          This deck's brand comes from the pack <b>{editor.pack_id}</b>, which this server manages. Change it where the pack is
          built, then redeploy. Settings → Brand shows the same values read-only.
        </span>
      </p>
      <dl className={s.ro}>
        <dt>Name</dt>
        <dd>{doc.name}</dd>
        <dt>Short name</dt>
        <dd>{doc.short_name || doc.name}</dd>
        {doc.links.source_url && (
          <>
            <dt>Source</dt>
            <dd>{doc.links.source_url}</dd>
          </>
        )}
        {lockup && (
          <>
            <dt>Logo</dt>
            <dd>
              <span className={s.roLogo} data-theme-scope="dark">
                <img src={lockup} alt={`${doc.name} logo`} />
              </span>
            </dd>
          </>
        )}
        {(doc.colors?.dark?.accent || doc.colors?.light?.accent) && (
          <>
            <dt>Accent</dt>
            <dd className={s.roAccents}>
              {(["dark", "light"] as const).map((t) =>
                doc.colors?.[t]?.accent ? (
                  <span key={t}>
                    <span className={s.chip} style={{ background: doc.colors[t]!.accent }} aria-hidden="true" />
                    {t} {doc.colors[t]!.accent}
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
  // Only a refusal Save got: the live preview's verdict on a field shown elsewhere is no news here.
  const p = d.saveProblem;
  const elsewhere =
    p && !fields.some((f) => p.field === f || p.field.startsWith(`${f}.`)) ? `${p.field ? `${p.field}: ` : ""}${p.message}` : null;
  const msg = d.failed ?? elsewhere;
  if (d.loadErr)
    return (
      <p className={s.err} role="alert">
        The brand didn't load: {d.loadErr}
      </p>
    );
  if (!msg) return null;
  return (
    <p className={s.err} role="alert" data-testid="brand-quick-error">
      Not saved: {msg}
    </p>
  );
}
