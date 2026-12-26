/** The compact brand form's draft (#2636): see `BrandQuick`. */
import { useCallback, useEffect, useMemo, useState } from "react";

import { useBrand } from "../../app/brand";
import { useConfigReload } from "../../app/config";
import { ApiError, api } from "../../lib/api";
import type { Said } from "../../lib/i18n/said";
import type {
  BrandDocument,
  BrandEditor,
  BrandPreview,
  BrandProblem,
  BrandRole,
} from "../../types/brandEditor";
import { checkFile, renameFrom } from "./brandForm";

const PREVIEW_DEBOUNCE_MS = 300;
export const LOGO_ROLES = ["lockup_dark", "lockup_light", "mark"] as const;

/** How a save ended: `managed` = the lock appeared (409) and the draft is now read-only. */
export type SaveOutcome = "saved" | "refused" | "managed" | "failed";

export type BrandDraft = ReturnType<typeof useBrandDraft>;

/** The wizard's three brand steps: `name` is everything but the colours and the wording (the name,
 *  what a rename carries with it, the logos); `colours` is the accents; `wording` the wording style
 *  (#2551 W4). Each saves and skips only its own. */
export type BrandView = "name" | "colours" | "wording";
const VIEWS: readonly BrandView[] = ["name", "colours", "wording"];

/** `base` with `view`'s fields taken from `from`. */
function take(base: BrandDocument, from: BrandDocument, view: BrandView): BrandDocument {
  const out =
    view === "colours"
      ? { ...base, colors: from.colors }
      : view === "wording"
        ? { ...base, wording: from.wording }
        : { ...from, colors: base.colors, wording: base.wording };
  if (out.colors === undefined) delete out.colors;
  return out;
}
const same = (a: BrandDocument, b: BrandDocument) => JSON.stringify(a) === JSON.stringify(b);

export function useBrandDraft() {
  const live = useBrand();
  const reloadConfig = useConfigReload();
  const [editor, setEditor] = useState<BrandEditor | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [doc, setDoc] = useState<BrandDocument | null>(null);
  const [staged, setStaged] = useState<Partial<Record<BrandRole, File>>>({});
  const [fileErr, setFileErr] = useState<Partial<Record<BrandRole, Said>>>({});
  const [preview, setPreview] = useState<BrandPreview | null>(null);
  const [saveProblem, setSaveProblem] = useState<BrandProblem | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const adopt = useCallback((ed: BrandEditor) => {
    setEditor(ed);
    setDoc(ed.document);
    setStaged({});
    setFileErr({});
    setSaveProblem(null);
  }, []);

  useEffect(() => {
    let alive = true;
    api.brandEditor().then(
      (ed) => alive && adopt(ed),
      (e) => alive && setLoadErr(e instanceof Error ? e.message : String(e)),
    );
    return () => {
      alive = false;
    };
  }, [adopt]);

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

  const stagedUrls = useMemo(() => {
    const out: Partial<Record<BrandRole, string>> = {};
    for (const r of LOGO_ROLES) if (staged[r]) out[r] = URL.createObjectURL(staged[r]!);
    return out;
  }, [staged]);
  useEffect(() => () => Object.values(stagedUrls).forEach((u) => URL.revokeObjectURL(u!)), [stagedUrls]);

  const ro = !editor?.editable;
  const problem = saveProblem ?? preview?.problem ?? null;
  const errFor = (...fields: string[]) =>
    problem && fields.some((f) => problem.field === f || problem.field.startsWith(`${f}.`))
      ? problem.message
      : null;
  const dirty = !!editor && !!doc && (!same(doc, editor.document) || Object.keys(staged).length > 0);
  /** Whether `view` holds changes not saved yet. */
  const dirtyIn = (view: BrandView) =>
    !!editor &&
    !!doc &&
    (!same(take(editor.document, doc, view), editor.document) ||
      (view === "name" && Object.keys(staged).length > 0));
  const urlOf = (r: BrandRole): string | null =>
    stagedUrls[r] ?? (!editor?.files[r].present ? null : r === "mark" ? live.urls.icon : (live.urls[r] ?? null));

  const edit = (next: BrandDocument) => {
    setDoc(next);
    setSaveProblem(null);
    setFailed(null);
  };
  const setName = (name: string) => editor && doc && edit(renameFrom(editor.document, doc, name));
  const set = (patch: Partial<BrandDocument>) => doc && edit({ ...doc, ...patch });
  const setSource = (v: string) => doc && edit({ ...doc, links: { ...doc.links, source_url: v } });
  const setAccent = (theme: "dark" | "light", v: string) => {
    if (!doc) return;
    const colors = { ...(doc.colors ?? {}) };
    const own = { ...(colors[theme] ?? {}) };
    if (v.trim()) own.accent = v.trim().toLowerCase();
    else delete own.accent;
    if (Object.keys(own).length) colors[theme] = own;
    else delete colors[theme];
    edit({ ...doc, colors });
  };
  const pick = async (role: BrandRole, file: File | undefined) => {
    if (!file || !editor) return;
    const refused = await checkFile(role, file, editor);
    setFileErr((e) => ({ ...e, [role]: refused ?? undefined }));
    if (refused) return; // the previous file stays
    setStaged((st) => ({ ...st, [role]: file }));
    setSaveProblem(null);
  };

  /** Puts `view` back to what was read (a skipped step): its fields, and for `name` the staged
   *  logos. The other step's unsaved changes stay. */
  const discard = (view: BrandView) => {
    if (!editor || !doc) return;
    setDoc(take(doc, editor.document, view));
    if (view === "name") {
      setStaged({});
      setFileErr({});
    }
    setSaveProblem(null);
    setFailed(null);
  };

  /** Saves the draft (or only `view`'s part of it) when it differs from what was read; an
   *  unchanged one saves nothing. The other step's unsaved changes stay in the draft. */
  const save = async (view?: BrandView): Promise<SaveOutcome> => {
    if (!editor || !doc) return "failed";
    if (ro) return "managed";
    if (view ? !dirtyIn(view) : !dirty) return "saved";
    const sent = view ? take(editor.document, doc, view) : doc;
    const files = view && view !== "name" ? {} : staged;
    setBusy(true);
    setFailed(null);
    try {
      const res = await api.saveBrand(sent, files, []);
      adopt(res.editor);
      if (view) {
        // The other steps' unsaved changes stay in the draft.
        setDoc(VIEWS.filter((v) => v !== view).reduce((acc, v) => take(acc, doc, v), res.editor.document));
        if (view !== "name") setStaged(staged);
      }
      await reloadConfig();
      return "saved";
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        // The managed lock appeared meanwhile: what is in force now is the pack's.
        await api.brandEditor().then(adopt, () => {});
        return "managed";
      }
      if (e instanceof ApiError && e.status === 422) {
        const d = e.record as BrandProblem | undefined;
        setSaveProblem(d && d.field ? d : { field: "", message: e.message });
        return "refused";
      }
      setFailed(e instanceof Error ? e.message : String(e));
      return "failed";
    } finally {
      setBusy(false);
    }
  };

  return {
    editor,
    loadErr,
    doc,
    ro,
    busy,
    dirty,
    dirtyIn,
    preview,
    problem,
    saveProblem,
    failed,
    fileErr,
    staged,
    errFor,
    urlOf,
    setName,
    set,
    setSource,
    setAccent,
    pick,
    save,
    discard,
  };
}

/** The fields each view shows, for `BrandSaveNote`. */
export const NAME_LOGO_FIELDS = ["name", "short_name", "links.source_url", ...LOGO_ROLES] as const;
export const COLOUR_FIELDS = ["colors"] as const;
export const WORDING_FIELDS = ["wording"] as const;
