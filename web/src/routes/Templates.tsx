import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, Navigate, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { Copy, FileText, Pencil, Plus, Search, Send, Trash2 } from "lucide-react";
import { ConfirmDialog } from "../components/templates/ConfirmDialog";
import { SessionChooserModal } from "../components/templates/SessionChooserModal";
import { UploadImage } from "../components/templates/UploadImage";
import { SuggestionsPanel } from "../components/templates/SuggestionsPanel";
import { ImportedMark, ShareActions } from "../components/share/ShareDialogs";
import { useShareImports } from "../components/share/useShareImports";
import { SharedWithMe } from "../components/librarySharing/SharedWithMe";
import { mirrorOf, useLibraryShared } from "../components/librarySharing/useLibraryShared";
import { SHARED_VIEW } from "../lib/librarySharing";
import { LinkTabs } from "../components/ui/LinkTabs";
import { TEMPLATE_TABS, TEMPLATES_PATH, VARIABLES_PATH } from "../lib/routes";
import { api, ApiError } from "../lib/api";
import { keep, said, type Said } from "../lib/i18n/said";
import { protect, rich } from "../lib/i18n/rich";
import { useT } from "../lib/i18n/useT";
import { useGrowing } from "../lib/useGrowing";
import type {
  Template,
  TemplateLimits,
} from "../types/api";
import styles from "./Templates.module.css";
import { errMessage, metaLine } from "./templatesLib";

/** TEMPLATES — the gallery of instruction templates (#905 P2). Its own top-level route
 *  beside Pulse / Overview / Settings, not a settings sub-panel: cards, search, tag chips,
 *  NEW TEMPLATE, and per-card Edit / Duplicate / Delete. The list is the server's, most
 *  recently used first; search and the tag filter are client-side over that list (a library
 *  of at most 200 records). The chips count over the UNFILTERED set, as Pulse's do, so a tag
 *  never disappears because of the current selection.
 *
 *  Delete goes through a real confirm (not `window.confirm`): a template is authored text,
 *  not cheap metadata. It sends the card's `updated_at` as the fence, so a delete against a
 *  record another tab just edited is a 409 the gallery folds back in by reloading.
 *
 *  Variables now have their own Library destination (#1390); old tab links redirect there. */

function matches(t: Template, q: string): boolean {
  if (!q) return true;
  const hay = `${t.name}\n${t.description}\n${t.tags.join(" ")}\n${t.body}`.toLowerCase();
  return hay.includes(q);
}

export default function Templates() {
  const t = useT();
  const navigate = useNavigate();
  const location = useLocation();
  const [params, setParams] = useSearchParams();
  const tabParam = params.get("tab");
  // `?view=shared` (#2128 P4b): the templates paired instances share with this one.
  const tab =
    params.get("view") === SHARED_VIEW ? "shared" : tabParam === "suggested" ? "suggested" : "templates";
  // A peer's shared template is changed by its owner only: no Delete, and Edit reads Open.
  const { mirrors } = useLibraryShared({ poll: false });
  const [suggestedCount, setSuggestedCount] = useState<number | null>(null);
  const [templates, setTemplates] = useState<Template[] | null>(null);
  const [limits, setLimits] = useState<TemplateLimits | null>(null);
  const [error, setError] = useState<Said>("");
  // The editor navigates here with `state.note` after a save or delete (one-shot, not a URL).
  const [note, setNote] = useState<Said>(() => (location.state as { note?: Said } | null)?.note ?? "");
  const [query, setQuery] = useState("");
  const [tag, setTag] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<{
    t: Template;
    returnTo: HTMLElement | null;
  } | null>(null);
  // #905 P3: USE → pick a session → land there with the template staged.
  const [chooser, setChooser] = useState<{ t: Template; returnTo: HTMLElement | null } | null>(
    null,
  );

  // Share bundles (#1714 P3): which templates were imported from a file, re-read after an import.
  const [shareRound, setShareRound] = useState(0);
  const imported = useShareImports(shareRound);
  // Resolves to whether the refresh succeeded: a caller that just deleted or hit a conflict
  // must not claim "reloaded" over a failed reload (Hermes on #907, round 3).
  const load = useCallback(
    (): Promise<boolean> =>
      Promise.resolve()
        .then(() => api.templates())
        .then((r) => {
          setTemplates(r.templates);
          setLimits(r.limits);
          setError("");
          return true;
        })
        .catch((e: unknown) => {
          setError(errMessage(e, "") || keep("templates.gallery.loadFailed"));
          return false;
        }),
    [],
  );
  // A late duplicate response must not navigate once the operator has left this page.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const showTab = (next: "templates" | "suggested" | "shared") => {
    setParams(
      next === "templates" ? {} : next === "shared" ? { view: SHARED_VIEW } : { tab: next },
      { replace: true },
    );
  };

  const tagCounts = useMemo(() => {
    const m = new Map<string, number>();
    for (const t of templates ?? []) for (const g of t.tags) m.set(g, (m.get(g) ?? 0) + 1);
    return [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  }, [templates]);
  // A tag filter that no longer exists (its last template was deleted) is dropped.
  const effTag = tag && tagCounts.some(([g]) => g === tag) ? tag : null;

  // A template's place in the library (last used first), for the dossier's stamp line.
  const ordinal = useMemo(
    () => new Map((templates ?? []).map((t, i) => [t.id, i + 1] as const)),
    [templates],
  );
  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (templates ?? []).filter((t) => (!effTag || t.tags.includes(effTag)) && matches(t, q));
  }, [templates, effTag, query]);
  const { n: drawn, markAt, nearEnd } = useGrowing(visible.length, `${effTag ?? ""}\n${query}`);

  const duplicate = async (t: Template) => {
    setBusy(true);
    setError("");
    try {
      const max = limits?.name_max ?? 120;
      const rec = await api.createTemplate({
        name: `${t.name} (copy)`.slice(0, max),
        description: t.description,
        tags: t.tags,
        body: t.body,
        fields: t.fields,
        images: t.images,
      });
      if (!mountedRef.current) return;
      navigate(`/templates/${encodeURIComponent(rec.id)}`);
    } catch (e) {
      setError(errMessage(e, "") || keep("templates.editor.duplicateFailed"));
    } finally {
      setBusy(false);
    }
  };

  const confirmDelete = async () => {
    if (!pendingDelete) return;
    const { t } = pendingDelete;
    setBusy(true);
    setError("");
    try {
      await api.deleteTemplate(t.id, t.updated_at);
      setPendingDelete(null);
      // The row is gone server-side: drop it locally FIRST, so a failed refresh can never leave
      // a deleted card actionable; then refresh, and say what actually happened.
      setTemplates((ts) => (ts ? ts.filter((x) => x.id !== t.id) : ts));
      const ok = await load();
      setNote(
        ok
          ? keep("templates.gallery.deleted", { name: t.name })
          : keep("templates.gallery.deletedNoRefresh", { name: t.name }),
      );
    } catch (e) {
      setPendingDelete(null);
      // Reload FIRST, then state the outcome — including a refresh that failed, which must
      // never read as "reloaded".
      if (e instanceof ApiError && e.status === 409) {
        const ok = await load();
        setError(
          ok
            ? keep("templates.gallery.changedElsewhere", { name: t.name })
            : keep("templates.gallery.changedElsewhereNoRefresh", { name: t.name }),
        );
      } else if (e instanceof ApiError && e.status === 404) {
        // A 404 is the server saying the row is already gone — the same fact a successful
        // delete establishes, so the same rule: drop it locally FIRST, then refresh
        // best-effort. A failed refresh must never leave a card the server does not have
        // openable or deletable (Hermes on #907, round 4).
        setTemplates((ts) => (ts ? ts.filter((x) => x.id !== t.id) : ts));
        const ok = await load();
        setError(
          ok
            ? keep("templates.gallery.goneElsewhere", { name: t.name })
            : keep("templates.gallery.goneElsewhereNoRefresh", { name: t.name }),
        );
      } else {
        setError(errMessage(e, "") || keep("templates.editor.deleteFailed"));
      }
    } finally {
      setBusy(false);
    }
  };

  const total = templates?.length ?? 0;

  if (tabParam === "variables") return <Navigate to={VARIABLES_PATH} replace />;

  return (
    <div className={styles.page}>
      <header className={styles.head}>
        <div className={styles.headStack}>
          {/* The board's page head (#1574): the notch kicker names the section above the title. */}
          <p className={`nj-kicker ${styles.kicker}`}>
            <span className="nj-notch" aria-hidden="true" />
            {rich(t("templates.gallery.kicker"), [(s) => <b>{s}</b>])}
          </p>
          <div className={styles.titleRow}>
          <h1 className={styles.h1}>{t("templates.gallery.heading")}</h1>
          <span className={styles.sl} aria-hidden="true">
            //
          </span>
          <span className={styles.meta}>
            {templates === null
              ? error
                ? t("templates.gallery.notLoaded")
                : t("templates.gallery.loading")
              : t("templates.gallery.saved", { n: String(total) })}
          </span>
          {tab === "templates" && total > 0 && (
            <>
              <span className={styles.sl} aria-hidden="true">
                //
              </span>
              <span className={styles.meta}>{t("templates.gallery.sorted")}</span>
            </>
          )}
          </div>
        </div>
        <div className={styles.headRight}>
          <ShareActions
            kind="template"
            onImported={() => {
              setShareRound((n) => n + 1);
              void load();
            }}
          >
            <Link to="/templates/new" className={styles.cta}>
              <Plus size={14} aria-hidden="true" />
              {t("templates.gallery.new")}
            </Link>
          </ShareActions>
        </div>
      </header>

      {/* Variables are a page of this entry (#2626); the strip below switches this page's views. */}
      <LinkTabs label={t("templates.gallery.pages")} tabs={TEMPLATE_TABS} here={TEMPLATES_PATH} />

      <div className={styles.tabs} role="tablist" aria-label={t("templates.gallery.sections")}>
        <button
          type="button"
          role="tab"
          id="tpl-tab-templates"
          aria-selected={tab === "templates"}
          aria-controls="tpl-tabpanel"
          className={`${styles.tabBtn} ${tab === "templates" ? styles.tabOn : ""}`}
          onClick={() => showTab("templates")}
        >
          {t("templates.gallery.tabTemplates")} <span className={styles.chipN}>{templates?.length ?? "–"}</span>
        </button>
        <button
          type="button"
          role="tab"
          id="tpl-tab-suggested"
          aria-selected={tab === "suggested"}
          aria-controls="tpl-tabpanel"
          className={`${styles.tabBtn} ${tab === "suggested" ? styles.tabOn : ""}`}
          onClick={() => showTab("suggested")}
        >
          {t("templates.gallery.tabSuggested")} <span className={styles.chipN}>{suggestedCount ?? "–"}</span>
        </button>
        <button
          type="button"
          role="tab"
          id="tpl-tab-shared"
          aria-selected={tab === "shared"}
          aria-controls="tpl-tabpanel"
          className={`${styles.tabBtn} ${tab === "shared" ? styles.tabOn : ""}`}
          onClick={() => showTab("shared")}
        >
          {t("templates.gallery.tabShared")}
        </button>
      </div>

      {/* Keyed by the open tab, so a switch cross-fades the panel in (#1574). */}
      <div key={tab} id="tpl-tabpanel" className={styles.tabPanel} role="tabpanel" aria-labelledby={`tpl-tab-${tab}`}>
        {tab === "shared" ? (
          <SharedWithMe kind="template" />
        ) : tab === "suggested" ? (
          <SuggestionsPanel
            onCountChange={setSuggestedCount}
            onOpenTemplate={(draft) =>
              navigate("/templates/new", {
                state: {
                  prefill: {
                    name: draft.name,
                    description: draft.description,
                    body: draft.body,
                    fields: draft.fields.map((f) => ({ ...f, required: false })),
                    images: [],
                  },
                },
              })
            }
            onAddVariable={(sug) => navigate(VARIABLES_PATH, {
              state: { variablePrefill: { name: sug.name, value: sug.secret ? "" : sug.value, secret: !!sug.secret } },
            })}
          />
        ) : (
          <>
            {note && <p className={styles.note}>{said(t, note)}</p>}
            {error && (
              <p className={styles.err} role="alert">
                {said(t, error)}
                {templates === null && (
                  // The first load failed: there is no list to show, so say so (the header reads
                  // "not loaded", never "loading") and offer the retry (Hermes on #907, addendum).
                  <button
                    type="button"
                    className={styles.retry}
                    onClick={() => {
                      setError("");
                      void load();
                    }}
                  >
                    {t("templates.common.retry")}
                  </button>
                )}
              </p>
            )}

            {total > 0 && (
              <div className={styles.tools}>
                <label className={styles.search}>
                  <Search size={14} aria-hidden="true" />
                  <input
                    type="search"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder={t("templates.gallery.searchPlaceholder")}
                    aria-label={t("templates.picker.searchLabel")}
                  />
                </label>
                {tagCounts.length > 0 && (
                  <div className={styles.chips} role="group" aria-label={t("templates.gallery.filterByTag")}>
                    <button
                      type="button"
                      className={`${styles.chip} ${effTag === null ? styles.chipOn : ""}`}
                      aria-pressed={effTag === null}
                      onClick={() => setTag(null)}
                    >
                      {t("templates.gallery.all")} <span className={styles.chipN}>{total}</span>
                    </button>
                    {tagCounts.map(([g, n]) => (
                      <button
                        key={g}
                        type="button"
                        className={`${styles.chip} ${effTag === g ? styles.chipOn : ""}`}
                        aria-pressed={effTag === g}
                        onClick={() => setTag(effTag === g ? null : g)}
                      >
                        {g} <span className={styles.chipN}>{n}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            {templates !== null && total === 0 && (
              <div className={styles.empty}>
                <span className={styles.emptyGlyph} aria-hidden="true">
                  {">_"}
                </span>
                <p className={styles.emptyTitle}>{t("templates.gallery.emptyTitle")}</p>
                <p className={styles.emptyHint}>
                  {rich(t("templates.gallery.emptyHint", protect({ token: "{{fields}}" })), [
                    (s) => <code>{s}</code>,
                  ])}
                </p>
                <div className={styles.emptyActs}>
                  <Link to="/templates/new" className={styles.cta}>
                    <Plus size={14} aria-hidden="true" />
                    {t("templates.gallery.new")}
                  </Link>
                </div>
              </div>
            )}

            {total > 0 && visible.length === 0 && (
              <p className={styles.state}>{t("templates.picker.noMatch")}</p>
            )}

            {visible.length > 0 && (
              <ul className={styles.cards} aria-label={t("templates.picker.list")}>
                {visible.slice(0, drawn).map((tpl, i) => {
                  const mirrored = !!mirrorOf(mirrors, "template", tpl.id);
                  return (
                  <li key={tpl.id} ref={i === markAt ? nearEnd : undefined} className={styles.card} data-template-id={tpl.id}>
                    {/* The dossier's stamp line (#1574 board L1): kind, then the template's place
                        in the library (the list's order, last used first). */}
                    <div className={styles.dh} aria-hidden="true">
                      <FileText size={13} />
                      {t("templates.gallery.cardKind")}
                      <span className={styles.did}>T-{String(ordinal.get(tpl.id) ?? 0).padStart(2, "0")}</span>
                    </div>
                    {tpl.images.length > 0 && (
                    <div className={styles.thumb}>
                      <UploadImage
                        path={tpl.images[0].path}
                        alt=""
                        fallback={
                          <span className={styles.glyph} aria-hidden="true">
                            {">_"}
                          </span>
                        }
                      />
                      {tpl.images.length > 0 && (
                        <span className={styles.thumbN}>{t("templates.gallery.img", { n: String(tpl.images.length) })}</span>
                      )}
                    </div>
                    )}
                    <div className={styles.cbody}>
                      <h2 className={styles.cname}>
                        <Link to={`/templates/${encodeURIComponent(tpl.id)}`}>{tpl.name}</Link>
                      </h2>
                      {tpl.description && <p className={styles.cdesc}>{tpl.description}</p>}
                      {tpl.tags.length > 0 && (
                        <div className={styles.tags}>
                          {tpl.tags.map((g) => (
                            <span key={g} className={styles.tag}>
                              {g}
                            </span>
                          ))}
                        </div>
                      )}
                      <p className={styles.cmeta}>{metaLine(tpl)}</p>
                      {imported.has(`template:${tpl.id}`) && <ImportedMark />}
                    </div>
                    <div className={styles.acts}>
                      <button
                        type="button"
                        className={styles.actUse}
                        aria-label={t("templates.gallery.useAria", { name: tpl.name })}
                        onClick={(e) => setChooser({ t: tpl, returnTo: e.currentTarget })}
                      >
                        <Send size={13} aria-hidden="true" />
                        {t("templates.gallery.use")}
                      </button>
                      <Link
                        to={`/templates/${encodeURIComponent(tpl.id)}`}
                        className={styles.act}
                        aria-label={
                          mirrored
                            ? t("templates.gallery.openAria", { name: tpl.name })
                            : t("templates.gallery.editAria", { name: tpl.name })
                        }
                      >
                        <Pencil size={13} aria-hidden="true" />
                        {mirrored ? t("templates.gallery.open") : t("templates.gallery.edit")}
                      </Link>
                      {/* Duplicate and Delete are the board's icon plates; the name stays the
                          accessible label and the title says it on hover. */}
                      <button
                        type="button"
                        className={styles.actIcon}
                        aria-label={t("templates.gallery.duplicateAria", { name: tpl.name })}
                        title={t("templates.editor.duplicate")}
                        disabled={busy}
                        onClick={() => void duplicate(tpl)}
                      >
                        <Copy size={14} aria-hidden="true" />
                      </button>
                      {!mirrored && (
                        <button
                          type="button"
                          className={`${styles.actIcon} ${styles.actDanger}`}
                          aria-label={t("templates.gallery.deleteAria", { name: tpl.name })}
                          title={t("templates.editor.delete")}
                          disabled={busy}
                          onClick={(e) => setPendingDelete({ t: tpl, returnTo: e.currentTarget })}
                        >
                          <Trash2 size={14} aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  </li>
                  );
                })}
                {/* The dashed New card closes the grid (#1574 board L1). `role="none"`: it is a way
                    in, not a template, so the list's items stay the templates. */}
                <li role="none" className={styles.newCard}>
                  <Link to="/templates/new" className={styles.newLink}>
                    <Plus size={22} aria-hidden="true" />
                    <span className={styles.newTitle}>{t("templates.gallery.new")}</span>
                    <span className={styles.newHint}>{t("templates.gallery.newHint")}</span>
                  </Link>
                </li>
              </ul>
            )}
          </>
        )}
      </div>

      {chooser && (
        <SessionChooserModal
          template={chooser.t}
          onClose={() => setChooser(null)}
          returnFocusTo={chooser.returnTo}
        />
      )}

      {pendingDelete && (
        <ConfirmDialog
          tag={t("templates.editor.deleteTemplate")}
          title={pendingDelete.t.name}
          confirmLabel={t("templates.editor.delete")}
          danger
          busy={busy}
          onCancel={() => setPendingDelete(null)}
          onConfirm={() => void confirmDelete()}
          returnFocusTo={pendingDelete.returnTo}
        >
          <p>
            {pendingDelete.t.images.length > 0
              ? t("templates.gallery.deleteBodyImages", {
                  count: pendingDelete.t.images.length,
                  n: String(pendingDelete.t.images.length),
                })
              : t("templates.editor.deleteBody")}
          </p>
        </ConfirmDialog>
      )}
    </div>
  );
}
