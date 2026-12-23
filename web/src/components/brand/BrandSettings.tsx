/** Settings → Brand (#2551 W2): the product's name, logo kit, accent, links, link preview and
 *  wording, edited in the app and saved as the brand's in-app layer.
 *
 *  Nothing reaches the live brand before Save. Picked files stay in the browser (previewed from
 *  object URLs) and go out with the document in one multipart `PUT`, which the server validates
 *  strictly and swaps in as one transaction. The verdict shown while typing is the server's own
 *  (`POST /api/brand/preview`, 300 ms after the last change, latest wins), so the page never
 *  computes a contrast or a rule of its own. After a save the config is re-read, which re-brands
 *  this tab at once (title, icon, top bar, accent); other tabs follow on their next read.
 *
 *  A managed pack makes the page read-only: the fields show its values but can't be edited, and
 *  there is no Save or Import; Export still works.
 *  The stock edition has nothing to change here; a deep link says so. */
import { FileDown, FileUp, Lock, Upload } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";

import { BrandCtx, docsUrl, useBrand, type BrandInfo } from "../../app/brand";
import { useConfigReload } from "../../app/config";
import { ApiError, api } from "../../lib/api";
import { withSubject } from "../../lib/fieldSentence";
import {
  BRAND_ROLES,
  type BrandDocument,
  type BrandEditor,
  type BrandPreview,
  type BrandProblem,
  type BrandRole,
} from "../../types/brandEditor";
import settings from "../../routes/Settings.module.css";
import { BUILTIN_NAME, ROLE_INLINE, ROLE_LABEL, checkFile, kb, mb, renameFrom } from "./brandForm";
import { useTheme } from "../../theme/themeStore";
import { protect, rich } from "../../lib/i18n/rich";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import { WordingStylePicker } from "./WordingStyle";
import { BrandLockup } from "./Brand";
import s from "./BrandSettings.module.css";

const PREVIEW_DEBOUNCE_MS = 300;

type Staged = Partial<Record<BrandRole, File>>;

/** The unsaved values as a brand the shared components can render (the preview). The icon is
 *  the unsaved mark, or without one the initial the server draws for the unsaved name. */
function draftBrand(
  live: BrandInfo,
  doc: BrandDocument,
  urlOf: (r: BrandRole) => string | null,
  generatedIcon: string | null,
): BrandInfo {
  const renamed = doc.name !== BUILTIN_NAME;
  const files = BRAND_ROLES.some((r) => urlOf(r) !== null);
  const custom = renamed || files;
  return {
    ...live,
    name: doc.name,
    short_name: doc.short_name || doc.name,
    tagline: doc.tagline,
    links: { site: doc.links.site, docs: doc.links.docs, support: doc.links.support, source: doc.links.source_url },
    attribution: { based_on: renamed, upstream: BUILTIN_NAME },
    urls: {
      ...live.urls,
      lockup_dark: urlOf("lockup_dark"),
      lockup_light: urlOf("lockup_light"),
      og: urlOf("og"),
      icon: urlOf("mark") ?? (custom ? (generatedIcon ?? live.urls.icon) : live.urls.icon),
      // A brand with its own files or name renders as custom (`isCustom`), as it will once saved.
      manifest: custom ? "/brand/draft/manifest.webmanifest" : live.urls.manifest,
    },
  };
}

/** A refusal under its field, as a sentence with the field as its subject. */
function subjectOf(label: ReactNode, error: string): string {
  return typeof label === "string" ? withSubject(label, error) : error;
}

function Field({
  label,
  hint,
  error,
  children,
  wide = false,
}: {
  label: ReactNode;
  hint?: ReactNode;
  error?: string | null;
  children: ReactNode;
  wide?: boolean;
}) {
  return (
    <label className={`${settings.aiField} ${s.field} ${wide ? s.wide : ""}`}>
      <span className={settings.aiFieldLabel}>{label}</span>
      {children}
      {hint && <span className={settings.hint}>{hint}</span>}
      {error && (
        <span className={settings.err} role="alert">
          {subjectOf(label, error)}
        </span>
      )}
    </label>
  );
}

/** The licence duties in the manual's white-label page (`docs/site/guide/white-label.md`). */
export const LICENCE_GUIDE_PATH = "guide/white-label#licence-duties";

export function BrandSettings() {
  const live = useBrand();
  // The white-label guide's licence section (#2809's follow-up), in BattleLab's own manual: shown
  // while this deck is still BattleLab, never on a renamed deck (its docs are its own, #2551 W1).
  const licenceGuide = live.attribution.based_on ? null : docsUrl(live, LICENCE_GUIDE_PATH);
  const reloadConfig = useConfigReload();
  const [editor, setEditor] = useState<BrandEditor | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [doc, setDoc] = useState<BrandDocument | null>(null);
  const [staged, setStaged] = useState<Staged>({});
  const [removed, setRemoved] = useState<BrandRole[]>([]);
  const [fileErr, setFileErr] = useState<Partial<Record<BrandRole, Said>>>({});
  const [preview, setPreview] = useState<BrandPreview | null>(null);
  const [saveProblem, setSaveProblem] = useState<BrandProblem | null>(null);
  const [importReasons, setImportReasons] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<Said | null>(null);
  const { theme } = useTheme();
  const t = useT();
  // The preview opens on the mode the app is in; the switch then flips it independently.
  const [mode, setMode] = useState<"dark" | "light">(theme);
  const importInput = useRef<HTMLInputElement>(null);

  const adopt = (ed: BrandEditor) => {
    setEditor(ed);
    setDoc(ed.document);
    setStaged({});
    setRemoved([]);
    setFileErr({});
    setSaveProblem(null);
  };

  useEffect(() => {
    let alive = true;
    api.brandEditor().then(
      (ed) => alive && adopt(ed),
      (e) => alive && setLoadErr(e instanceof Error ? e.message : String(e)),
    );
    return () => {
      alive = false;
    };
  }, []);

  // The server's verdict on the unsaved values, debounced; the newest request wins.
  useEffect(() => {
    if (!doc || !editor?.editable) return;
    const ctl = new AbortController();
    const t = window.setTimeout(() => {
      api.brandPreview(doc, ctl.signal).then(setPreview, () => {
        /* aborted by a newer edit, or offline: the last verdict stands */
      });
    }, PREVIEW_DEBOUNCE_MS);
    return () => {
      window.clearTimeout(t);
      ctl.abort();
    };
  }, [doc, editor?.editable]);

  // The pack's own file for each role the in-app layer overrides, so a removal previews what
  // Save will install (the pack's file comes back), as object URLs revoked with the editor.
  const [beneathUrls, setBeneathUrls] = useState<Partial<Record<BrandRole, string>>>({});
  useEffect(() => {
    const roles = editor?.editable ? BRAND_ROLES.filter((r) => editor.files[r].beneath && editor.files[r].source === "state") : [];
    // Entries of an earlier editor may linger (revoked by its cleanup); nothing reads them:
    // only a role whose in-app file is overridden here can be removed.
    if (!roles.length) return;
    const ctl = new AbortController();
    const made: string[] = [];
    void Promise.all(
      roles.map((r) =>
        api.brandBeneath(r, ctl.signal).then(
          (blob) => [r, URL.createObjectURL(blob)] as const,
          () => null,
        ),
      ),
    ).then((rows) => {
      const out: Partial<Record<BrandRole, string>> = {};
      for (const row of rows) {
        if (!row) continue;
        made.push(row[1]);
        out[row[0]] = row[1];
      }
      if (ctl.signal.aborted) made.forEach((u) => URL.revokeObjectURL(u));
      else setBeneathUrls(out);
    });
    return () => {
      ctl.abort();
      made.forEach((u) => URL.revokeObjectURL(u));
    };
  }, [editor]);

  // Object URLs for the staged files, revoked when they change.
  const stagedUrls = useMemo(() => {
    const out: Partial<Record<BrandRole, string>> = {};
    for (const r of BRAND_ROLES) if (staged[r]) out[r] = URL.createObjectURL(staged[r]!);
    return out;
  }, [staged]);
  useEffect(() => () => Object.values(stagedUrls).forEach((u) => URL.revokeObjectURL(u!)), [stagedUrls]);

  if (loadErr)
    return (
      <section className={settings.section} aria-labelledby="brand-h">
        <h2 id="brand-h">{t("brand.page.title")}</h2>
        <p className={settings.err} role="alert">
          {t("brand.form.loadFailed", { error: loadErr })}
        </p>
      </section>
    );
  if (!editor || !doc)
    return (
      <section className={settings.section} aria-labelledby="brand-h" aria-busy="true">
        <h2 id="brand-h">{t("brand.page.title")}</h2>
      </section>
    );

  if (live.edition !== "whitelabel" && !editor.managed && !editor.editable)
    return (
      <section className={settings.section} aria-labelledby="brand-h" data-testid="brand-settings">
        <h2 id="brand-h">{t("brand.page.title")}</h2>
        <p className={settings.hint}>{t("brand.page.stock")}</p>
      </section>
    );

  const ro = !editor.editable;
  const renamed = doc.name !== BUILTIN_NAME;
  // What Save will install for a role: the picked file; after a removal, the file the layers
  // below hold (a pack's), if any; otherwise the saved one.
  const urlOf = (r: BrandRole): string | null =>
    stagedUrls[r] ??
    (removed.includes(r)
      ? (beneathUrls[r] ?? null)
      : !editor.files[r].present
        ? null
        : r === "mark"
          ? live.urls.icon
          : (live.urls[r] ?? null));
  const draft = draftBrand(live, doc, urlOf, preview?.generated_icon ?? null);
  const problem = saveProblem ?? preview?.problem ?? null;
  const errFor = (...fields: string[]) =>
    problem && fields.some((f) => problem.field === f || problem.field.startsWith(`${f}.`)) ? problem.message : null;
  const dirty =
    (JSON.stringify(doc) !== JSON.stringify(editor.document) ? 1 : 0) +
    Object.keys(staged).length +
    removed.length;

  const set = (patch: Partial<BrandDocument>) => {
    setDoc({ ...doc, ...patch });
    setSaveProblem(null);
    setStatus(null);
  };
  const setLink = (k: keyof BrandDocument["links"], v: string) => set({ links: { ...doc.links, [k]: v } });
  const setAccent = (theme: "dark" | "light", v: string) => {
    const colors = { ...(doc.colors ?? {}) };
    const own = { ...(colors[theme] ?? {}) };
    if (v.trim()) own.accent = v.trim().toLowerCase();
    else delete own.accent;
    if (Object.keys(own).length) colors[theme] = own;
    else delete colors[theme];
    set({ colors });
  };

  const pick = async (role: BrandRole, file: File | undefined) => {
    if (!file) return;
    const refused = await checkFile(role, file, editor);
    setFileErr((e) => ({ ...e, [role]: refused ?? undefined }));
    if (refused) return; // the previous file stays
    setStaged((st) => ({ ...st, [role]: file }));
    setRemoved((rm) => rm.filter((r) => r !== role));
    setStatus(null);
  };
  const remove = (role: BrandRole) => {
    setStaged((st) => {
      const next = { ...st };
      delete next[role];
      return next;
    });
    if (editor.files[role].source === "state") setRemoved((rm) => [...new Set([...rm, role])]);
  };

  const settle = async (run: () => Promise<{ editor: BrandEditor; install_error?: string }>, done: Said) => {
    setBusy(true);
    setStatus(null);
    setImportReasons(null);
    try {
      const res = await run();
      adopt(res.editor);
      await reloadConfig();
      setStatus(
        res.install_error
          ? keep("brand.page.savedNotSwitched", { error: res.install_error })
          : done,
      );
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        api.brandEditor().then(adopt, () => {});
        setStatus(e.message);
      } else if (e instanceof ApiError && e.status === 422) {
        const d = e.record as BrandProblem | undefined;
        if (d?.reasons) setImportReasons(d.reasons);
        else setSaveProblem(d && d.field ? d : { field: "", message: e.message });
      } else setStatus(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const save = () => settle(() => api.saveBrand(doc, staged, removed), keep("brand.page.saved"));
  const importPack = (file: File | undefined) => {
    if (file) void settle(() => api.importBrand(file), keep("brand.page.imported", { name: file.name }));
  };
  const exportPack = async () => {
    const blob = await api.exportBrand();
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${doc.id || "brand"}-brand.zip`;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(a.href), 0);
  };

  const fileRow = (role: BrandRole) => {
    const url = urlOf(role);
    const info = editor.files[role];
    const name =
      staged[role]?.name ??
      (removed.includes(role)
        ? info.beneath
          ? t("brand.page.fromPackUnsaved")
          : t("brand.page.noneUnsaved")
        : url
          ? info.source === "pack"
            ? t("brand.page.fromPack")
            : t("brand.form.saved")
          : t("brand.form.none"));
    return (
      <div className={s.asset} key={role} data-testid={`brand-file-${role}`}>
        <span className={`${s.thumb} ${role === "mark" ? s.square : ""}`} data-theme-scope={role === "lockup_light" ? "light" : "dark"}>
          {url ? <img src={url} alt="" /> : <span className={s.none}>{t("brand.form.noFile")}</span>}
        </span>
        <span className={s.what}>
          <span className={s.role}>{ROLE_LABEL[role]}</span>
          <span className={s.file}>
            {name}
            {staged[role] ? t("brand.page.sizeUnsaved", { size: kb(staged[role]!.size) }) : ""}
          </span>
          {fileErr[role] && (
            <span className={settings.err} role="alert">
              {said(t, fileErr[role])} {url ? t("brand.page.previousStays") : ""}
            </span>
          )}
          {errFor(role) && (
            <span className={settings.err} role="alert">
              {errFor(role)}
            </span>
          )}
        </span>
        {!ro && (
          <span className={s.acts}>
            <label className={`${settings.secBtnGhost} ${s.upload}`}>
              <Upload size={14} aria-hidden="true" /> {url ? t("brand.form.replace") : t("brand.form.upload")}
              <input
                type="file"
                className={s.hiddenInput}
                accept={role === "og" ? "image/png,image/jpeg" : "image/svg+xml,image/png"}
                aria-label={
                  url
                    ? t("brand.form.replaceAria", { what: ROLE_INLINE[role] })
                    : t("brand.form.uploadAria", { what: ROLE_INLINE[role] })
                }
                onChange={(e) => {
                  void pick(role, e.target.files?.[0]);
                  e.target.value = "";
                }}
              />
            </label>
            {(staged[role] || info.source === "state") && !removed.includes(role) && (
              <button type="button" className={settings.secBtnGhost} onClick={() => remove(role)}>
                {t("brand.page.remove")}
              </button>
            )}
          </span>
        )}
      </div>
    );
  };

  const accentRow = (theme: "dark" | "light") => {
    const value = doc.colors?.[theme]?.accent ?? "";
    const verdict = preview?.themes[theme];
    return (
      <div className={s.accentRow} key={theme}>
        <span className={s.mode}>{theme === "dark" ? t("brand.form.darkMode") : t("brand.form.lightMode")}</span>
        <span className={s.swatch} style={verdict ? { background: verdict.family.accent } : undefined} aria-hidden="true" />
        <input
          className={`${settings.aiInput} ${s.hex}`}
          value={value}
          placeholder={theme === "light" ? t("brand.form.sameAsDark") : t("brand.form.hexPlaceholder")}
          aria-label={theme === "dark" ? t("brand.form.accentDarkAria") : t("brand.form.accentLightAria")}
          aria-invalid={errFor(`colors.${theme}`) ? true : undefined}
          readOnly={ro}
          onChange={(e) => setAccent(theme, e.target.value)}
        />
        <span className={s.contrast} data-testid={`brand-contrast-${theme}`}>
          {verdict && !errFor(`colors.${theme}`) && (
            <>
              {verdict.family.accent_text !== verdict.family.accent
                ? rich(
                    t(
                      "brand.page.contrastAsText",
                      protect({ ratio: verdict.on_accent_contrast.toFixed(1), color: verdict.family.accent_text }),
                    ),
                    [(x) => <span className={s.ok}>{x}</span>],
                  )
                : rich(t("brand.form.contrast", protect({ ratio: verdict.on_accent_contrast.toFixed(1) })), [
                    (x) => <span className={s.ok}>{x}</span>,
                  ])}
            </>
          )}
        </span>
        {errFor(`colors.${theme}`) && (
          <span className={`${settings.err} ${s.rowErr}`} role="alert">
            {errFor(`colors.${theme}`)}
          </span>
        )}
      </div>
    );
  };

  const vars = preview?.themes[mode]?.vars ?? {};
  return (
    <div className={`${s.page} ${ro ? s.readonly : ""}`} data-testid="brand-settings">
      {editor.managed && (
        <p className={s.lockline} data-testid="brand-managed">
          <Lock size={14} aria-hidden="true" />
          <span>{rich(t("brand.page.managed", protect({ pack: editor.pack_id })), [(x) => <b>{x}</b>])}</span>
        </p>
      )}
      {editor.problem && (
        <p className={settings.err} role="alert">
          {t("brand.page.problem", { problem: editor.problem })}
        </p>
      )}
      <div className={s.grid}>
        <div className={s.col}>
          <section className={settings.section} aria-labelledby="brand-name-h">
            <h2 id="brand-name-h">{t("brand.page.name")}</h2>
            <p className={settings.hint}>{t("brand.page.nameHint")}</p>
            <div className={s.fields}>
              <Field label={t("brand.form.productName")} error={errFor("name")}>
                <input className={settings.aiInput} value={doc.name} maxLength={editor.limits.name_max} readOnly={ro} onChange={(e) => {
                  setDoc(renameFrom(editor.document, doc, e.target.value));
                  setSaveProblem(null);
                  setStatus(null);
                }} />
              </Field>
              <Field
                label={t("brand.form.shortName")}
                hint={t("brand.page.shortNameHint", { max: String(editor.limits.name_max) })}
                error={errFor("short_name")}
              >
                <input className={settings.aiInput} value={doc.short_name} maxLength={editor.limits.name_max} readOnly={ro} onChange={(e) => set({ short_name: e.target.value })} />
              </Field>
              <Field label={t("brand.page.tagline")} error={errFor("tagline")} wide>
                <input className={settings.aiInput} value={doc.tagline} maxLength={editor.limits.tagline_max} readOnly={ro} onChange={(e) => set({ tagline: e.target.value })} />
              </Field>
              {renamed && (
                <Field
                  label={t("brand.page.source")}
                  hint={
                    <>
                      {t("brand.page.sourceHint", { name: doc.name, upstream: BUILTIN_NAME })}
                      {licenceGuide && (
                        <>
                          {" "}
                          <a
                            href={licenceGuide}
                            target="_blank"
                            rel="noopener noreferrer"
                            data-testid="brand-licence-guide"
                          >
                            {t("brand.page.licenceGuide")}
                          </a>
                        </>
                      )}
                    </>
                  }
                  error={errFor("links.source_url")}
                  wide
                >
                  <input className={settings.aiInput} value={doc.links.source_url} placeholder={t("brand.form.sourcePlaceholder")} readOnly={ro} aria-required="true" onChange={(e) => setLink("source_url", e.target.value)} />
                </Field>
              )}
            </div>
          </section>

          <section className={settings.section} aria-labelledby="brand-logo-h">
            <h2 id="brand-logo-h">{t("brand.page.logo")}</h2>
            <p className={settings.hint}>
              {t("brand.page.logoHint", { svg: kb(editor.limits.svg_max_bytes), png: mb(editor.limits.raster_max_bytes) })}
            </p>
            <div className={s.stack}>{(["lockup_dark", "lockup_light", "mark"] as const).map(fileRow)}</div>
          </section>

          <section className={settings.section} aria-labelledby="brand-accent-h">
            <h2 id="brand-accent-h">{t("brand.form.accentColour")}</h2>
            <p className={settings.hint}>{t("brand.page.accentHint")}</p>
            <div className={s.stack}>{(["dark", "light"] as const).map(accentRow)}</div>
          </section>

          <section className={settings.section} aria-labelledby="brand-links-h">
            <h2 id="brand-links-h">{t("brand.page.links")}</h2>
            <p className={settings.hint}>{t("brand.page.linksHint")}</p>
            <div className={s.fields}>
              <Field label={t("brand.page.website")} error={errFor("links.site")}>
                <input className={settings.aiInput} value={doc.links.site} placeholder={t("brand.page.urlPlaceholder")} readOnly={ro} onChange={(e) => setLink("site", e.target.value)} />
              </Field>
              <Field label={t("brand.page.support")} error={errFor("links.support")}>
                <input className={settings.aiInput} value={doc.links.support} placeholder={t("brand.page.supportPlaceholder")} readOnly={ro} onChange={(e) => setLink("support", e.target.value)} />
              </Field>
              <Field label={t("brand.page.docs")} error={errFor("links.docs")}>
                <input className={settings.aiInput} value={doc.links.docs} placeholder={t("brand.page.urlPlaceholder")} readOnly={ro} onChange={(e) => setLink("docs", e.target.value)} />
              </Field>
            </div>
          </section>

          <section className={settings.section} aria-labelledby="brand-og-h">
            <h2 id="brand-og-h">{t("brand.role.og")}</h2>
            <p className={settings.hint}>{t("brand.page.ogHint", { size: mb(editor.limits.raster_max_bytes) })}</p>
            <div className={s.stack}>{fileRow("og")}</div>
          </section>

          <section className={settings.section} aria-labelledby="brand-wording-h">
            <h2 id="brand-wording-h">{t("brand.page.wording")}</h2>
            <p className={settings.hint}>{t("brand.wording.hint")}</p>
            <WordingStylePicker
              value={doc.wording.style}
              disabled={ro}
              onChange={(style) => set({ wording: { style } })}
            />
            <p className={settings.hint}>{t("brand.wording.name")}</p>
          </section>

          {renamed && (
            <section className={settings.section} aria-labelledby="brand-attrib-h">
              <h2 id="brand-attrib-h">{t("brand.page.attribution")}</h2>
              <p className={s.attrib} data-testid="brand-attribution">
                <Lock size={14} aria-hidden="true" />
                <span>
                  {rich(t("brand.page.basedOn", protect({ name: doc.name, upstream: BUILTIN_NAME })), [
                    (x) =>
                      doc.links.source_url ? (
                        <a href={doc.links.source_url} target="_blank" rel="noopener noreferrer">
                          {x}
                        </a>
                      ) : (
                        x
                      ),
                  ])}
                </span>
              </p>
              <p className={settings.hint}>{t("brand.page.attributionHint")}</p>
            </section>
          )}
        </div>

        <aside className={s.preview} aria-label={t("brand.page.livePreview")}>
          <section className={settings.section} aria-labelledby="brand-preview-h">
            <h2 id="brand-preview-h">{t("brand.page.preview")}</h2>
            <div className={s.seg} role="radiogroup" aria-label={t("brand.page.previewMode")}>
              {(["dark", "light"] as const).map((m) => (
                <button key={m} type="button" role="radio" aria-checked={mode === m} className={mode === m ? s.on : ""} onClick={() => setMode(m)}>
                  {m === "dark" ? t("brand.page.dark") : t("brand.page.light")}
                </button>
              ))}
            </div>
            <BrandCtx.Provider value={draft}>
              <div className={s.mini} data-theme-scope={mode} style={vars as CSSProperties} data-testid="brand-preview">
                <div className={s.miniBar}>
                  <BrandLockup height={16} />
                  <span className={`${s.chip} ${s.chipOn}`}>01</span>
                  <span className={s.chip}>02</span>
                  <span className={s.chip}>03</span>
                </div>
                <div className={s.miniBody}>
                  <div className={s.signin}>
                    <BrandLockup height={22} className={s.signinLogo} />
                    {doc.tagline && <span className={s.tagline}>{doc.tagline}</span>}
                    <span className={s.fakeField}>{t("brand.page.username")}</span>
                    <span className={s.fakeField}>{t("brand.page.password")}</span>
                    <span className={s.go}>{t("brand.page.signIn")}</span>
                  </div>
                  {renamed && (
                    <span className={s.miniAttrib}>
                      {rich(t("brand.page.basedOn", protect({ name: doc.name, upstream: BUILTIN_NAME })), [(x) => x])}
                    </span>
                  )}
                </div>
              </div>
            </BrandCtx.Provider>
            <p className={settings.hint}>{t("brand.page.previewHint")}</p>
          </section>
        </aside>
      </div>

      {importReasons && (
        <div className={s.refused} role="alert" data-testid="brand-import-refused">
          <span className={s.refusedHead}>{t("brand.page.importRefused")}</span>
          <ul>
            {importReasons.map((r) => (
              <li key={r}>{r}</li>
            ))}
          </ul>
          <span className={settings.hint}>{t("brand.page.unchanged")}</span>
        </div>
      )}

      <div className={s.savebar} data-testid="brand-savebar">
        {!ro && (
          <label className={`${settings.secBtnGhost} ${s.upload}`}>
            <FileUp size={14} aria-hidden="true" />{" "}
            {rich(t("brand.page.import"), [(x) => <span className={s.long}>{x}</span>])}
            <input ref={importInput} type="file" accept=".zip,application/zip" className={s.hiddenInput} aria-label={t("brand.page.importAria")} onChange={(e) => { importPack(e.target.files?.[0]); e.target.value = ""; }} />
          </label>
        )}
        <button type="button" className={settings.secBtnGhost} onClick={() => void exportPack()}>
          <FileDown size={14} aria-hidden="true" />{" "}
          {rich(t("brand.page.export"), [(x) => <span className={s.long}>{x}</span>])}
        </button>
        <span className={s.grow} />
        <span className={`${s.state} ${problem && !ro ? s.bad : ""}`} role="status">
          {ro
            ? t("brand.page.managedReadOnly")
            : status != null
              ? said(t, status)
              : problem
                ? t("brand.page.fixField")
                : dirty
                  ? t("brand.page.unsavedChanges", { count: dirty, n: String(dirty) })
                  : t("brand.page.noChanges")}
        </span>
        {!ro && (
          <button type="button" className={settings.secBtn} disabled={busy || dirty === 0} onClick={() => void save()} data-testid="brand-save">
            {t("brand.page.save")}
          </button>
        )}
      </div>
    </div>
  );
}
