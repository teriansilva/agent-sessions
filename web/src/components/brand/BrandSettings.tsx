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

import { BrandCtx, STOCK_BRAND, useBrand, type BrandInfo } from "../../app/brand";
import { useConfigReload } from "../../app/config";
import { ApiError, api } from "../../lib/api";
import {
  BRAND_ROLES,
  type BrandDocument,
  type BrandEditor,
  type BrandPreview,
  type BrandProblem,
  type BrandRole,
} from "../../types/brandEditor";
import settings from "../../routes/Settings.module.css";
import { useTheme } from "../../theme/themeStore";
import { BrandLockup } from "./Brand";
import s from "./BrandSettings.module.css";

/** The upstream product every renamed brand is based on (its attribution, its wording style). */
const BUILTIN_NAME = STOCK_BRAND.name;
const PREVIEW_DEBOUNCE_MS = 300;

const ROLE_LABEL: Record<BrandRole, string> = {
  lockup_dark: "Lockup for a dark ground",
  lockup_light: "Lockup for a light ground",
  mark: "Square mark · app icon",
  og: "Link preview image",
};

type Staged = Partial<Record<BrandRole, File>>;

/** What a picked file is, by its first bytes (the server checks again, fully). */
async function kindOf(file: File): Promise<"png" | "jpeg" | "svg" | "webp" | null> {
  const head = new Uint8Array(await file.slice(0, 512).arrayBuffer());
  const starts = (...b: number[]) => b.every((v, i) => head[i] === v);
  if (starts(0x89, 0x50, 0x4e, 0x47)) return "png";
  if (starts(0xff, 0xd8, 0xff)) return "jpeg";
  if (starts(0x52, 0x49, 0x46, 0x46) && head[8] === 0x57 && head[9] === 0x45) return "webp";
  if (/<svg[\s>]/i.test(new TextDecoder().decode(head))) return "svg";
  return null;
}

const mb = (bytes: number) => `${Math.round(bytes / (1024 * 1024))} MB`;
const kb = (bytes: number) => `${Math.max(1, Math.round(bytes / 1024))} KB`;

/** A refusal for a picked file, or null when it may be staged. */
async function checkFile(role: BrandRole, file: File, ed: BrandEditor): Promise<string | null> {
  const kind = await kindOf(file);
  const { svg_max_bytes: svgMax, raster_max_bytes: rasterMax } = ed.limits;
  if (role === "og") {
    if (kind !== "png" && kind !== "jpeg") return `${file.name} isn't a PNG or JPEG image.`;
  } else if (kind !== "png" && kind !== "svg") {
    const named = /\.(png|svg)$/i.test(file.name) && kind ? ` (it is ${kind.toUpperCase()})` : "";
    return `${file.name} isn't an SVG or PNG image${named}. Use SVG or PNG.`;
  }
  const max = kind === "svg" ? svgMax : rasterMax;
  if (file.size > max)
    return `${file.name} is ${file.size > 1024 * 1024 ? mb(file.size) : kb(file.size)}; ${kind === "svg" ? "an SVG" : "the image"} can be at most ${kind === "svg" ? kb(max) : mb(max)}.`;
  return null;
}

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

/** The server words a refusal as a predicate ("is required when …"); the field's label is its
 *  subject, so the line under the field reads as a sentence. */
function subjectOf(label: ReactNode, error: string): string {
  if (typeof label !== "string" || !/^[a-z]/.test(error)) return error;
  return `${label.replace(/\s*\(.*\)$/, "")} ${error}`;
}

/** The identity a renamed brand must not inherit from BattleLab: the server starts a renamed
 *  brand from a neutral base, so the form does the same when the name moves off BattleLab. */
function renameFrom(saved: BrandDocument, doc: BrandDocument, name: string): BrandDocument {
  const leaving = doc.name === BUILTIN_NAME && name !== BUILTIN_NAME && saved.name === BUILTIN_NAME;
  const returning = doc.name !== BUILTIN_NAME && name === BUILTIN_NAME && saved.name === BUILTIN_NAME;
  if (leaving) {
    const keep = (v: string, stock: string) => (v === stock ? "" : v);
    return {
      ...doc,
      name,
      short_name: keep(doc.short_name, saved.short_name),
      tagline: keep(doc.tagline, saved.tagline),
      links: {
        site: keep(doc.links.site, saved.links.site),
        docs: keep(doc.links.docs, saved.links.docs),
        support: keep(doc.links.support, saved.links.support),
        source_url: keep(doc.links.source_url, saved.links.source_url),
      },
    };
  }
  if (returning) {
    const back = (v: string, stock: string) => v || stock;
    return {
      ...doc,
      name,
      short_name: back(doc.short_name, saved.short_name),
      tagline: back(doc.tagline, saved.tagline),
      links: {
        site: back(doc.links.site, saved.links.site),
        docs: back(doc.links.docs, saved.links.docs),
        support: back(doc.links.support, saved.links.support),
        source_url: back(doc.links.source_url, saved.links.source_url),
      },
    };
  }
  return { ...doc, name };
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

export function BrandSettings() {
  const live = useBrand();
  const reloadConfig = useConfigReload();
  const [editor, setEditor] = useState<BrandEditor | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [doc, setDoc] = useState<BrandDocument | null>(null);
  const [staged, setStaged] = useState<Staged>({});
  const [removed, setRemoved] = useState<BrandRole[]>([]);
  const [fileErr, setFileErr] = useState<Partial<Record<BrandRole, string>>>({});
  const [preview, setPreview] = useState<BrandPreview | null>(null);
  const [saveProblem, setSaveProblem] = useState<BrandProblem | null>(null);
  const [importReasons, setImportReasons] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const { theme } = useTheme();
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
        <h2 id="brand-h">Brand</h2>
        <p className={settings.err} role="alert">
          The brand didn't load: {loadErr}
        </p>
      </section>
    );
  if (!editor || !doc)
    return (
      <section className={settings.section} aria-labelledby="brand-h" aria-busy="true">
        <h2 id="brand-h">Brand</h2>
      </section>
    );

  if (live.edition !== "whitelabel" && !editor.managed && !editor.editable)
    return (
      <section className={settings.section} aria-labelledby="brand-h" data-testid="brand-settings">
        <h2 id="brand-h">Brand</h2>
        <p className={settings.hint}>
          This is the stock edition: its name, logo and colours are fixed. The white-label edition lets you set your own.
        </p>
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

  const settle = async (run: () => Promise<{ editor: BrandEditor; install_error?: string }>, done: string) => {
    setBusy(true);
    setStatus(null);
    setImportReasons(null);
    try {
      const res = await run();
      adopt(res.editor);
      await reloadConfig();
      setStatus(
        res.install_error
          ? `Saved, but this server couldn't switch to it (${res.install_error}). It takes effect on the next restart.`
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
  const save = () => settle(() => api.saveBrand(doc, staged, removed), "Saved. This tab shows the new brand now; other devices pick it up on their next reload.");
  const importPack = (file: File | undefined) => {
    if (file) void settle(() => api.importBrand(file), `Imported ${file.name}.`);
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
          ? "From the brand pack · unsaved"
          : "None · unsaved"
        : url
          ? info.source === "pack"
            ? "From the brand pack"
            : "Saved"
          : "None");
    return (
      <div className={s.asset} key={role} data-testid={`brand-file-${role}`}>
        <span className={`${s.thumb} ${role === "mark" ? s.square : ""}`} data-theme-scope={role === "lockup_light" ? "light" : "dark"}>
          {url ? <img src={url} alt="" /> : <span className={s.none}>No file</span>}
        </span>
        <span className={s.what}>
          <span className={s.role}>{ROLE_LABEL[role]}</span>
          <span className={s.file}>
            {name}
            {staged[role] ? ` · ${kb(staged[role]!.size)} · unsaved` : ""}
          </span>
          {fileErr[role] && (
            <span className={settings.err} role="alert">
              {fileErr[role]} {url ? "The previous file stays." : ""}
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
              <Upload size={14} aria-hidden="true" /> {url ? "Replace" : "Upload"}
              <input
                type="file"
                className={s.hiddenInput}
                accept={role === "og" ? "image/png,image/jpeg" : "image/svg+xml,image/png"}
                aria-label={`${url ? "Replace" : "Upload"} ${ROLE_LABEL[role].toLowerCase()}`}
                onChange={(e) => {
                  void pick(role, e.target.files?.[0]);
                  e.target.value = "";
                }}
              />
            </label>
            {(staged[role] || info.source === "state") && !removed.includes(role) && (
              <button type="button" className={settings.secBtnGhost} onClick={() => remove(role)}>
                Remove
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
        <span className={s.mode}>{theme === "dark" ? "Dark mode" : "Light mode"}</span>
        <span className={s.swatch} style={verdict ? { background: verdict.family.accent } : undefined} aria-hidden="true" />
        <input
          className={`${settings.aiInput} ${s.hex}`}
          value={value}
          placeholder={theme === "light" ? "same as dark" : "#rrggbb"}
          aria-label={`Accent colour, ${theme} mode`}
          aria-invalid={errFor(`colors.${theme}`) ? true : undefined}
          readOnly={ro}
          onChange={(e) => setAccent(theme, e.target.value)}
        />
        <span className={s.contrast} data-testid={`brand-contrast-${theme}`}>
          {verdict && !errFor(`colors.${theme}`) && (
            <>
              <span className={s.ok}>AA ✓</span> text on accent {verdict.on_accent_contrast.toFixed(1)}:1
              {verdict.family.accent_text !== verdict.family.accent && ` · as text ${verdict.family.accent_text}`}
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
          <span>
            This brand is managed by <b>{editor.pack_id}</b>, the brand pack your administrator installed. Ask them to change it.
          </span>
        </p>
      )}
      {editor.problem && (
        <p className={settings.err} role="alert">
          The saved brand stopped loading ({editor.problem}); the brand below it is shown until you save again.
        </p>
      )}
      <div className={s.grid}>
        <div className={s.col}>
          <section className={settings.section} aria-labelledby="brand-name-h">
            <h2 id="brand-name-h">Name</h2>
            <p className={settings.hint}>
              How this deck introduces itself: the top bar, the tab title, sign-in, notifications and the app installed on a phone. The design stays Nightjar; only these settings change.
            </p>
            <div className={s.fields}>
              <Field label="Product name" error={errFor("name")}>
                <input className={settings.aiInput} value={doc.name} maxLength={editor.limits.name_max} readOnly={ro} onChange={(e) => {
                  setDoc(renameFrom(editor.document, doc, e.target.value));
                  setSaveProblem(null);
                  setStatus(null);
                }} />
              </Field>
              <Field label="Short name" hint={`Phone home screen and narrow tabs. Up to ${editor.limits.name_max} characters; phones cut home-screen names at about 12.`} error={errFor("short_name")}>
                <input className={settings.aiInput} value={doc.short_name} maxLength={editor.limits.name_max} readOnly={ro} onChange={(e) => set({ short_name: e.target.value })} />
              </Field>
              <Field label="Tagline (optional)" error={errFor("tagline")} wide>
                <input className={settings.aiInput} value={doc.tagline} maxLength={editor.limits.tagline_max} readOnly={ro} onChange={(e) => set({ tagline: e.target.value })} />
              </Field>
              {renamed && (
                <Field label="Source code (required)" hint={`A renamed deck links to the source it runs (AGPL-3.0 §13), with your changes. The attribution "${doc.name} is based on ${BUILTIN_NAME} · Source" uses it and can't be removed.`} error={errFor("links.source_url")} wide>
                  <input className={settings.aiInput} value={doc.links.source_url} placeholder="https://git.example.com/your-fork" readOnly={ro} aria-required="true" onChange={(e) => setLink("source_url", e.target.value)} />
                </Field>
              )}
            </div>
          </section>

          <section className={settings.section} aria-labelledby="brand-logo-h">
            <h2 id="brand-logo-h">Logo</h2>
            <p className={settings.hint}>
              SVG up to {kb(editor.limits.svg_max_bytes)} or PNG up to {mb(editor.limits.raster_max_bytes)} each. Your files are shown as they are: never recoloured, rounded or stretched.
            </p>
            <div className={s.stack}>{(["lockup_dark", "lockup_light", "mark"] as const).map(fileRow)}</div>
          </section>

          <section className={settings.section} aria-labelledby="brand-accent-h">
            <h2 id="brand-accent-h">Accent colour</h2>
            <p className={settings.hint}>
              One colour per mode. Fills, focus rings and the chrome lines follow it; the text and line colours are derived from it so they stay readable. Status colours never change.
            </p>
            <div className={s.stack}>{(["dark", "light"] as const).map(accentRow)}</div>
          </section>

          <section className={settings.section} aria-labelledby="brand-links-h">
            <h2 id="brand-links-h">Links</h2>
            <p className={settings.hint}>Shown in the operator menu, Settings → About and on the sign-in page. Empty ones are hidden.</p>
            <div className={s.fields}>
              <Field label="Website" error={errFor("links.site")}>
                <input className={settings.aiInput} value={doc.links.site} placeholder="https://" readOnly={ro} onChange={(e) => setLink("site", e.target.value)} />
              </Field>
              <Field label="Support" error={errFor("links.support")}>
                <input className={settings.aiInput} value={doc.links.support} placeholder="https:// or mailto:" readOnly={ro} onChange={(e) => setLink("support", e.target.value)} />
              </Field>
              <Field label="Documentation" error={errFor("links.docs")}>
                <input className={settings.aiInput} value={doc.links.docs} placeholder="https://" readOnly={ro} onChange={(e) => setLink("docs", e.target.value)} />
              </Field>
            </div>
          </section>

          <section className={settings.section} aria-labelledby="brand-og-h">
            <h2 id="brand-og-h">Link preview image</h2>
            <p className={settings.hint}>
              Shown when someone shares a link to this deck. PNG or JPEG, 1200 × 630, up to {mb(editor.limits.raster_max_bytes)}. Without one, shared links show your name and tagline with no image.
            </p>
            <div className={s.stack}>{fileRow("og")}</div>
          </section>

          <section className={settings.section} aria-labelledby="brand-wording-h">
            <h2 id="brand-wording-h">Wording</h2>
            <p className={settings.hint}>
              How the app and HQ talk, in every language. Your choice is saved now and takes effect with the neutral wording update; until then the app keeps its current words.
            </p>
            <div className={s.styles} role="radiogroup" aria-label="Wording style">
              {(
                [
                  ["battlelab", BUILTIN_NAME, "Commander, Generals, deck: the command-centre voice."],
                  ["neutral", "Neutral", "Your name, contacts, workspace: plain words, no military terms."],
                ] as const
              ).map(([value, label, desc]) => (
                <button
                  key={value}
                  type="button"
                  role="radio"
                  aria-checked={doc.wording.style === value}
                  className={`${s.style} ${doc.wording.style === value ? s.on : ""}`}
                  disabled={ro}
                  onClick={() => set({ wording: { style: value } })}
                >
                  <span className={s.styleName}>{label}</span>
                  <span className={s.styleDesc}>{desc}</span>
                </button>
              ))}
            </div>
          </section>

          {renamed && (
            <section className={settings.section} aria-labelledby="brand-attrib-h">
              <h2 id="brand-attrib-h">Attribution</h2>
              <p className={s.attrib} data-testid="brand-attribution">
                <Lock size={14} aria-hidden="true" />
                <span>
                  {doc.name} is based on {BUILTIN_NAME} · {doc.links.source_url ? <a href={doc.links.source_url} target="_blank" rel="noopener noreferrer">Source</a> : "Source"}
                </span>
              </p>
              <p className={settings.hint}>Shown on the sign-in page and in Settings → About. It can't be turned off.</p>
            </section>
          )}
        </div>

        <aside className={s.preview} aria-label="Live preview">
          <section className={settings.section} aria-labelledby="brand-preview-h">
            <h2 id="brand-preview-h">Preview</h2>
            <div className={s.seg} role="radiogroup" aria-label="Preview mode">
              {(["dark", "light"] as const).map((m) => (
                <button key={m} type="button" role="radio" aria-checked={mode === m} className={mode === m ? s.on : ""} onClick={() => setMode(m)}>
                  {m === "dark" ? "Dark" : "Light"}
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
                    <span className={s.fakeField}>Username</span>
                    <span className={s.fakeField}>Password</span>
                    <span className={s.go}>Sign in</span>
                  </div>
                  {renamed && <span className={s.miniAttrib}>{doc.name} is based on {BUILTIN_NAME} · Source</span>}
                </div>
              </div>
            </BrandCtx.Provider>
            <p className={settings.hint}>Unsaved changes show here first. Nothing changes for anyone until you save.</p>
          </section>
        </aside>
      </div>

      {importReasons && (
        <div className={s.refused} role="alert" data-testid="brand-import-refused">
          <span className={s.refusedHead}>The brand pack wasn't imported</span>
          <ul>
            {importReasons.map((r) => (
              <li key={r}>{r}</li>
            ))}
          </ul>
          <span className={settings.hint}>Your current brand is unchanged.</span>
        </div>
      )}

      <div className={s.savebar} data-testid="brand-savebar">
        {!ro && (
          <label className={`${settings.secBtnGhost} ${s.upload}`}>
            <FileUp size={14} aria-hidden="true" /> Import<span className={s.long}> brand pack</span>
            <input ref={importInput} type="file" accept=".zip,application/zip" className={s.hiddenInput} aria-label="Import brand pack" onChange={(e) => { importPack(e.target.files?.[0]); e.target.value = ""; }} />
          </label>
        )}
        <button type="button" className={settings.secBtnGhost} onClick={() => void exportPack()}>
          <FileDown size={14} aria-hidden="true" /> Export<span className={s.long}> brand pack</span>
        </button>
        <span className={s.grow} />
        <span className={`${s.state} ${problem && !ro ? s.bad : ""}`} role="status">
          {ro
            ? "Managed · read-only"
            : status ?? (problem ? "Not saved: fix the field marked above" : dirty ? `${dirty} unsaved change${dirty === 1 ? "" : "s"}` : "No unsaved changes")}
        </span>
        {!ro && (
          <button type="button" className={settings.secBtn} disabled={busy || dirty === 0} onClick={() => void save()} data-testid="brand-save">
            Save
          </button>
        )}
      </div>
    </div>
  );
}
