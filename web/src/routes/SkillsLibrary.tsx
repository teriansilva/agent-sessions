import { Suspense, useCallback, useEffect, useId, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { ArrowLeft, Copy, GalleryHorizontal, Pencil, Plus, Share2 } from "lucide-react";
import { useBrand } from "../app/brand";
import { api } from "../lib/api";
import { t as tr } from "../lib/i18n/runtime";
import { protect, rich } from "../lib/i18n/rich";
import { keep, said, type Said } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
import { SKILL_LOCAL_ID } from "../components/gallery/galleryRules";
import { GALLERY_SKILLS_PATH, OUTSIDE_VIEW, SKILLS_PATH } from "../lib/routes";
import { OutsideLibraries } from "../components/skills/OutsideLibraries";
import { LandingNote, ViewTabs } from "../components/gallery/ViewTabs";
import type { LocalSkill } from "../types/gallery";
import { usePlaybookRead } from "../components/playbooks/usePlaybooks";
import { ImportedMark } from "../components/share/ShareDialogs";
import { useExportEntry, useImportEntry } from "../components/share/useLibraryShare";
import {
  CardExport,
  Count,
  Dot,
  LibraryCard,
  type LibrarySource,
} from "../components/library/LibraryCard";
import {
  ActionBar,
  Fact,
  LibraryDetail,
  MoreMenu,
  SourceFact,
} from "../components/library/LibraryDetail";
import { LibraryGrid, LibraryHead, LibraryToolbar, type Facet } from "../components/library/LibraryGrid";
import lib from "../components/library/library.module.css";
import { useShareImports } from "../components/share/useShareImports";
import {
  FileRow,
  LeaveGuard,
  Origin,
  PendingOperation,
  RepoOrigin,
} from "../components/gallery/Shared";
import { beginOperation, finishOperation, errorText, ownValue } from "../components/gallery/operations";
import buttons from "../components/ui/actionButton.module.css";
import styles from "../components/gallery/gallery.module.css";
import { localBase, SHARED_VIEW, type MirroredItem } from "../lib/librarySharing";
import { LibraryShareDialog } from "../components/librarySharing/lazySheets";
import { MirrorNote } from "../components/librarySharing/MirrorNote";
import { SharedWithMe } from "../components/librarySharing/SharedWithMe";
import { skillCopyId } from "../components/librarySharing/localCopy";
import { mirrorOf, useLibraryShared } from "../components/librarySharing/useLibraryShared";
import { SharedMark } from "../components/librarySharing/SharedMark";

export default function SkillsLibrary() {
  const t = useT();
  const { skillId } = useParams();
  const [params] = useSearchParams();
  return (
    <main className={styles.page} data-testid="skills-page">
      <LandingNote />
      <PendingOperation />
      {skillId ? (
        <Detail key={skillId} id={skillId} />
      ) : params.get("view") === OUTSIDE_VIEW ? (
        <OutsideLibraries />
      ) : params.get("view") === SHARED_VIEW ? (
        <>
          <LibraryHead section={t("skills.kicker")} title={t("skills.title")} />
          <ViewTabs kind="skill" view="shared" />
          <SharedWithMe kind="skill" />
        </>
      ) : (
        <List />
      )}
    </main>
  );
}

type Show = "all" | LibrarySource;
/** The facets in display order; each label is read in the active language when it is shown. */
const FACETS: { value: Show; label: string }[] = [
  {
    value: "all",
    get label() {
      return tr("skills.facet.all");
    },
  },
  {
    value: "local",
    get label() {
      return tr("skills.facet.local");
    },
  },
  {
    value: "imported",
    get label() {
      return tr("skills.facet.imported");
    },
  },
  {
    value: "gallery",
    get label() {
      return tr("skills.facet.gallery");
    },
  },
  {
    value: "shared",
    get label() {
      return tr("skills.facet.shared");
    },
  },
];

/** What a local skill copy IS: from the public gallery (its recorded origin), a file (the
 *  share-import ledger) or this host. */
function skillSource(skill: LocalSkill, fromFile: boolean, mirrored = false): LibrarySource {
  if (mirrored) return "shared";
  if (skill.gallery_origin) return "gallery";
  return fromFile ? "imported" : "local";
}

/** Each file's size in bytes: a list row says it, an opened skill has the texts. */
function sizesOf(skill: LocalSkill): Record<string, number> {
  if (skill.sizes) return skill.sizes;
  return Object.fromEntries(Object.entries(skill.files ?? {}).map(([k, v]) => [k, new Blob([v]).size]));
}

/** Size of a skill's files as text. */
function sizeText(sizes: Record<string, number>): string {
  const bytes = Object.values(sizes).reduce((n, v) => n + v, 0);
  return bytes < 1024
    ? tr("skills.size.bytes", { n: String(bytes) })
    : tr("skills.size.kb", { n: (bytes / 1024).toFixed(1) });
}

function skillProvenance(
  t: (id: string, values?: Record<string, unknown>) => string,
  skill: LocalSkill,
  source: LibrarySource,
  sharedBy?: string,
) {
  if (source === "shared") return <SharedMark peer={sharedBy} />;
  if (source === "gallery")
    return (
      <>
        <GalleryHorizontal size={14} aria-hidden />
        {skill.gallery_origin?.publisher
          ? rich(t("skills.prov.galleryBy", protect({ publisher: skill.gallery_origin.publisher })), [
              (x) => <b>{x}</b>,
            ])
          : t("skills.prov.gallery")}
      </>
    );
  if (source === "imported") return <ImportedMark />;
  // Copied by HQ from a repository link (#2145): display-only, never verified.
  if (skill.repo_origin) return t("skills.prov.repo");
  return t("skills.prov.local");
}

/** One local skill on the Library grid (#2144). The list carries no summary or version of its
 *  own: the title is the gallery origin's (else the ID), and the meta row is what the list has. */
function SkillCard({
  skill,
  source,
  sharedBy,
}: {
  skill: LocalSkill;
  source: LibrarySource;
  sharedBy?: string;
}) {
  const t = useT();
  const title = skill.gallery_origin?.title ?? skill.id;
  const sizes = sizesOf(skill);
  const files = Object.keys(sizes).length;
  return (
    <LibraryCard
      testId={`skill-card-${skill.id}`}
      to={skill.error ? undefined : `${SKILLS_PATH}/${encodeURIComponent(skill.id)}`}
      title={title}
      kind={t("skills.kind")}
      version={skill.gallery_origin?.version}
      source={source}
      invalid={!!skill.error}
      meta={
        <>
          {title !== skill.id && (
            <>
              <span>{skill.id}</span>
              <Dot />
            </>
          )}
          <Count n={files} one={t("skills.card.fileOne")} many={t("skills.card.fileMany")} />
          <Dot />
          <b>{sizeText(sizes)}</b>
          {skill.revision && (
            <>
              <Dot />
              <span>{t("skills.card.rev", { rev: skill.revision.slice(0, 7) })}</span>
            </>
          )}
        </>
      }
      provenance={skillProvenance(t, skill, source, sharedBy)}
      actions={skill.error ? undefined : <CardExport kind="skill" id={skill.id} title={title} />}
    >
      {skill.error && (
        <p role="note" className={lib.note}>
          {skill.error}
        </p>
      )}
    </LibraryCard>
  );
}

function List() {
  const t = useT();
  const brand = useBrand();
  const read = usePlaybookRead(useCallback(() => api.localSkills(), []));
  const [round, setRound] = useState(0);
  const imported = useShareImports(round);
  const [search, setSearch] = useState("");
  const [show, setShow] = useState<Show>("all");
  const importer = useImportEntry(() => {
    setRound((n) => n + 1);
    void read.reload();
  });
  const { mirrors } = useLibraryShared({ poll: false });
  const rows = (read.data?.skills ?? []).map((skill) => {
    const mirror = mirrorOf(mirrors, "skill", skill.id);
    return {
      skill,
      mirror,
      source: skillSource(skill, imported.has(`skill:${skill.id}`), !!mirror),
    };
  });
  const needle = search.trim().toLowerCase();
  const matching = rows.filter(({ skill }) =>
    [skill.id, skill.gallery_origin?.title, ...Object.keys(skill.sizes ?? skill.files ?? {})]
      .filter(Boolean)
      .join(" ")
      .toLowerCase()
      .includes(needle),
  );
  const shown = matching.filter((r) => show === "all" || r.source === show);
  const facets: Facet<Show>[] = FACETS.map((f) => ({
    ...f,
    n: f.value === "all" ? matching.length : matching.filter((r) => r.source === f.value).length,
  })).filter((f) => f.value === "all" || f.value === show || f.n > 0);
  return (
    <>
      {/* No header primary and no New tile: creating a skill is HQ's (#1611), not a UI editor. */}
      <LibraryHead section={t("skills.kicker")} title={t("skills.title")} count={read.data ? rows.length : undefined} />
      <ViewTabs kind="skill" view="local" />
      <p className={lib.intro}>{t("skills.list.intro", { product: brand.name })}</p>
      <LibraryToolbar
        label={t("skills.list.search")}
        placeholder={t("skills.list.searchPlaceholder")}
        search={search}
        onSearch={setSearch}
        facets={read.data ? facets : undefined}
        facet={show}
        onFacet={setShow}
        count={read.data ? t("skills.list.count", { count: shown.length, n: String(shown.length) }) : undefined}
      />
      {read.error && (
        <p role="alert" className={styles.error}>
          {read.error}
        </p>
      )}
      {read.loading && !read.data && <p role="status">{t("skills.list.loading")}</p>}
      {read.data && !rows.length && (
        <section className={styles.empty}>
          <h2>{t("skills.list.emptyTitle")}</h2>
          <p>{rich(t("skills.list.emptyBody"), [(x) => <Link to={GALLERY_SKILLS_PATH}>{x}</Link>])}</p>
        </section>
      )}
      {read.data && !!rows.length && !shown.length && (
        <section className={styles.empty}>
          <p>{t("skills.list.noMatch")}</p>
          <button
            className={buttons.ghost}
            onClick={() => {
              setSearch("");
              setShow("all");
            }}
          >
            {t("skills.list.clearFilters")}
          </button>
        </section>
      )}
      {(read.data || read.error) && (
        <LibraryGrid
          list={`${show}\n${search}`}
          testId="skill-grid"
          onImport={importer.open}
          importHint={t("skills.list.importHint")}
        >
          {shown.map(({ skill, source, mirror }) => (
            <SkillCard key={skill.id} skill={skill} source={source} sharedBy={mirror?.peer_name} />
          ))}
        </LibraryGrid>
      )}
      {importer.dialog}
    </>
  );
}
function Detail({ id }: { id: string }) {
  const t = useT();
  const read = usePlaybookRead(useCallback(() => api.localSkill(id), [id]));
  const [round, setRound] = useState(0);
  const imported = useShareImports(round);
  // Import… here makes NEW copies only, so this skill is unchanged; the list re-reads on return.
  const importer = useImportEntry(() => setRound((n) => n + 1));
  const { mirrors } = useLibraryShared({ poll: false });
  const mirror = mirrorOf(mirrors, "skill", id);
  if (!read.data)
    return (
      <>
        <Link className={lib.back} to={SKILLS_PATH}>
          <ArrowLeft size={16} aria-hidden />
          {t("skills.detail.all")}
        </Link>
        <p
          role={read.error ? "alert" : "status"}
          className={read.error ? styles.error : undefined}
        >
          {read.error ?? t("skills.detail.loading")}
        </p>
      </>
    );
  return (
    <>
      <Editor
        initial={read.data}
        reload={read.reload}
        source={skillSource(read.data, imported.has(`skill:${read.data.id}`), !!mirror)}
        mirror={mirror}
        onImport={importer.open}
      />
      {importer.dialog}
    </>
  );
}

/** The skill detail's ⋯ (#2144): Duplicate saves an unchanged copy under a free ID (for a copy a
 *  peer keeps in sync, #2128, that is *Make a local copy*); Share with a peer… for a skill this
 *  instance owns. */
function SkillMenu({
  title,
  onDuplicate,
  onShare,
  held,
  mirrored,
}: {
  title: string;
  onDuplicate: () => void;
  onShare?: (from: HTMLElement) => void;
  held: boolean;
  mirrored: boolean;
}) {
  const t = useT();
  const trigger = () =>
    document.querySelector<HTMLElement>("[data-testid='library-more']") ?? document.body;
  return (
    <MoreMenu
      title={title}
      items={[
        {
          key: "duplicate",
          label: mirrored ? t("skills.menu.localCopy") : t("skills.menu.duplicate"),
          icon: <Copy size={16} aria-hidden />,
          disabled: held,
          onSelect: onDuplicate,
        },
        ...(onShare
          ? [
              {
                key: "share",
                label: t("skills.menu.share"),
                icon: <Share2 size={16} aria-hidden />,
                onSelect: () => onShare(trigger()),
                data: { "data-testid": "library-share-open" } as Record<`data-${string}`, string>,
              },
            ]
          : []),
      ]}
    />
  );
}

function Editor({
  initial,
  reload,
  source,
  mirror,
  onImport,
}: {
  initial: LocalSkill;
  reload: () => Promise<LocalSkill | null>;
  source: LibrarySource;
  /** A paired instance keeps this skill in sync here (#2128): every copy starts from its id. */
  mirror?: MirroredItem;
  onImport: () => void;
}) {
  const t = useT();
  const navigate = useNavigate();
  const exporter = useExportEntry("skill");
  const released = useRef(false);
  const [base, setBase] = useState(initial);
  const [files, setFiles] = useState(initial.files);
  const [path, setPath] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Said>("");
  const [notice, setNotice] = useState<Said>("");
  const [compared, setCompared] = useState(false);
  // A mirror's copies start from the owner's id: the reserved shape is never a local id (#2128).
  const [newId, setNewId] = useState(`${localBase(initial.id).slice(0, 41)}-edited`);
  const [sharing, setSharing] = useState<HTMLElement | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const hint = useId();
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const dirty = !done && JSON.stringify(files) !== JSON.stringify(base.files);
  const idOk = SKILL_LOCAL_ID.test(newId);
  const why = done
    ? ""
    : base.gallery_origin?.state === "unavailable"
      ? t("skills.editor.why.unavailable")
      : !dirty
        ? t("skills.editor.why.notDirty")
        : !idOk
          ? t("skills.editor.why.badId")
          : newId === base.id
            ? t("skills.editor.why.sameId")
            : "";
  const title = base.gallery_origin?.title ?? base.id;
  const duplicate = async () => {
    setBusy(true);
    setError("");
    try {
      const taken = new Set((await api.localSkills()).skills.map((s) => s.id));
      const copyId = skillCopyId(base.id, taken);
      const operation = beginOperation();
      const value = await api.saveLocalSkill(
        base.id, copyId, base.revision, base.gallery_origin?.pointer ?? null, base.files, operation,
      );
      finishOperation(value);
      if (!live.current) return;
      if (value.state === "complete" && value.result) {
        // The copy is saved and nothing here is unsaved: open it without the leave question,
        // even though `busy` is still true in the guard's last render.
        released.current = true;
        navigate(`${SKILLS_PATH}/${encodeURIComponent(value.result.id)}`);
      }
      else setError(value.message ?? keep("skills.editor.checkStatus"));
    } catch (e) {
      if (live.current) setError(errorText(e));
    } finally {
      if (live.current) setBusy(false);
    }
  };
  return (
    <LibraryDetail
      testId="skill-detail"
      back={{ to: SKILLS_PATH, label: t("skills.detail.all") }}
      kicker={t("skills.kicker")}
      kind={t("skills.kind")}
      version={base.gallery_origin?.version}
      source={source}
      title={title}
      by={title !== base.id ? <code>{base.id}</code> : undefined}
      bar={
        <ActionBar
          primary={
            <button
              type="button"
              className={buttons.primary}
              disabled={busy || !!done}
              onClick={() => {
                const draft = document.querySelector<HTMLTextAreaElement>(
                  "[data-testid='skill-detail'] textarea",
                );
                draft?.closest("details")?.setAttribute("open", "");
                draft?.focus();
              }}
            >
              <Pencil size={16} aria-hidden />
              {t("skills.editor.edit")}
            </button>
          }
          onExport={() => exporter.open(base.id)}
          onImport={onImport}
        >
          <SkillMenu
            title={title}
            held={busy || dirty || base.gallery_origin?.state === "unavailable"}
            mirrored={!!mirror}
            onDuplicate={() => void duplicate()}
            onShare={mirror ? undefined : (from) => setSharing(from)}
          />
        </ActionBar>
      }
      facts={
        <>
          <Fact label={t("skills.editor.version")}>
            {base.gallery_origin?.version ? `v${base.gallery_origin.version}` : t("skills.editor.unversioned")}
            <span className={lib.small}>{t("skills.editor.revision", { rev: base.revision.slice(0, 7) })}</span>
          </Fact>
          <SourceFact word={skillProvenance(t, base, source, mirror?.peer_name)} />
          <Fact label={t("skills.editor.filesFact", { n: String(Object.keys(base.files).length) })}>
            {sizeText(sizesOf(base))}
            <span className={lib.small}>{t("skills.editor.notActivated")}</span>
          </Fact>
        </>
      }
    >
      <LeaveGuard dirty={dirty || busy} released={released} />
      {mirror && <MirrorNote kind="skill" mirror={mirror} />}
      <Suspense fallback={null}>
        {sharing && (
          <LibraryShareDialog
            kind="skill"
            id={base.id}
            title={title}
            returnFocusTo={sharing}
            onClose={() => setSharing(null)}
          />
        )}
      </Suspense>
      <Origin
        value={base.gallery_origin}
        kind="skill"
        id={base.id}
        revision={base.revision}
      />
      <RepoOrigin value={base.repo_origin} />
      {error && (
        <p role="alert" className={styles.error}>
          {t("skills.editor.errorKept", { error: said(t, error) })}
        </p>
      )}
      {compared && (
        <p className={styles.notice}>{t("skills.editor.compared")}</p>
      )}
      <section className={styles.section}>
        <h2>{t("skills.editor.files")}</h2>
        {Object.entries(files).map(([name, value]) => (
          <FileRow key={name} name={name} open={name === "SKILL.md"}>
            {compared && (
              <div>
                <h3 className={styles.kicker}>{t("skills.editor.storedFile")}</h3>
                <pre>{ownValue(base.files, name) ?? t("skills.editor.fileAbsent")}</pre>
              </div>
            )}
            <label className={styles.field}>
              {t("skills.editor.draftOf", { name })}
              <textarea
                disabled={busy || !!done}
                value={value}
                spellCheck={false}
                onChange={(e) => {
                  setFiles((old) => ({ ...old, [name]: e.target.value }));
                  setNotice("");
                }}
              />
            </label>
            {name !== "SKILL.md" && (
              <button
                className={buttons.ghost}
                disabled={busy || !!done}
                onClick={() =>
                  setFiles((old) => {
                    const next = { ...old };
                    delete next[name];
                    return next;
                  })
                }
              >
                {t("skills.editor.removeDraft")}
              </button>
            )}
          </FileRow>
        ))}
        {compared &&
          Object.entries(base.files)
            .filter(([name]) => !Object.hasOwn(files, name))
            .map(([name, value]) => (
              <FileRow key={name} name={name} state={t("skills.editor.absentFromDraft")}>
                <pre>{value}</pre>
                <div className={styles.choice}>
                  <button
                    className={buttons.ghost}
                    disabled={busy || !!done}
                    onClick={() => setFiles((old) => ({ ...old, [name]: value }))}
                  >
                    {t("skills.editor.keepStored")}
                  </button>
                </div>
              </FileRow>
            ))}
        <div className={styles.addFile}>
          <label className={styles.field}>
            {t("skills.editor.newPath")}
            <input
              disabled={busy || !!done}
              value={path}
              onChange={(e) => setPath(e.target.value)}
              placeholder={t("skills.editor.pathPlaceholder")}
            />
          </label>
          <button
            className={buttons.ghost}
            disabled={busy || !!done || !path || Object.hasOwn(files, path)}
            onClick={() => {
              setFiles((old) => ({ ...old, [path]: "" }));
              setPath("");
            }}
          >
            <Plus size={14} aria-hidden />
            {t("skills.editor.addFile")}
          </button>
        </div>
      </section>
      <section className={styles.section} aria-label={t("skills.editor.saveCopy")}>
        <h2>{t("skills.editor.saveCopy")}</h2>
        <p>{t("skills.editor.saveCopyBody")}</p>
        <div className={styles.saveRow}>
          <label className={styles.field}>
            {t("skills.editor.newId")}
            <input
              disabled={busy || !!done}
              value={newId}
              pattern="[a-z0-9][a-z0-9-]{0,63}"
              onChange={(e) => setNewId(e.target.value)}
            />
          </label>
        </div>
        {notice && (
          <p role="status" className={styles.done}>
            {said(t, notice)}{" "}
            {done && <Link to={`${SKILLS_PATH}/${encodeURIComponent(done)}`}>{t("skills.editor.openCopy")}</Link>}
          </p>
        )}
      </section>
      <div className={styles.savebar} data-testid="gallery-savebar">
        <p className={`${styles.why} ${why ? "" : styles.ready}`} id={hint}>
          {why || (done ? "" : t("skills.editor.ready", { id: newId }))}
        </p>
          <div className={styles.actions}>
            <button
              className={buttons.ghost}
              disabled={busy || !!done}
              onClick={async () => {
                setBusy(true);
                try {
                  const value = await reload();
                  if (!value && live.current)
                    setError(keep("skills.editor.compareFailed"));
                  if (value && live.current) {
                    // Adopt stored changes only where this draft has no local edit.
                    // Own entries and computed keys keep every valid filename literal.
                    const names = new Set([
                      ...Object.keys(base.files),
                      ...Object.keys(files),
                      ...Object.keys(value.files),
                    ]);
                    setFiles(Object.fromEntries(
                      [...names].flatMap((name) => {
                        const draft = ownValue(files, name);
                        const result = draft === ownValue(base.files, name)
                          ? ownValue(value.files, name) : draft;
                        return result === undefined ? [] : [[name, result]];
                      }),
                    ));
                    setBase(value);
                    setCompared(true);
                    setError("");
                  }
                } finally {
                  if (live.current) setBusy(false);
                }
              }}
            >
              {t("skills.editor.compare")}
            </button>
            <button
              className={buttons.primary}
              aria-describedby={why ? hint : undefined}
              disabled={
                busy || !dirty || !!done || newId === base.id ||
                !idOk ||
                base.gallery_origin?.state === "unavailable"
              }
              onClick={async () => {
                setBusy(true);
                setError("");
                try {
                  const operation = beginOperation();
                  const value = await api.saveLocalSkill(
                    base.id, newId, base.revision, base.gallery_origin?.pointer ?? null, files, operation,
                  );
                  finishOperation(value);
                  if (live.current) {
                    if (value.state === "complete" && value.result) {
                      setDone(value.result.id);
                      setCompared(false);
                      setNotice(value.result.durable === false
                        ? keep("skills.editor.savedNotDurable", { reason: String(value.result.durable_reason) })
                        : keep("skills.editor.saved"));
                    } else setError(value.message ?? keep("skills.editor.checkStatus"));
                  }
                } catch (e) {
                  if (live.current) setError(errorText(e));
                } finally {
                  if (live.current) setBusy(false);
                }
              }}
            >
              <Copy size={16} aria-hidden />
              {t("skills.editor.saveEdited")}
            </button>
          </div>
      </div>
      {exporter.dialog}
    </LibraryDetail>
  );
}
