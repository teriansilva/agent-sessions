/** Library → Playbooks / Skills → Browse gallery (#1440): the public, signed gallery for ONE kind,
 *  in plain language. Review comes before adding (requirements, what's inside, every file's full
 *  content), adding is one explicit confirmation, and every digest/signature/source fact is folded
 *  into Technical details. The server contract is unchanged: `acknowledge` is still required,
 *  NOREPLACE still refuses an occupied ID, and every write is still an explicit click. */
import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  Link,
  Navigate,
  useLocation,
  useParams,
  useSearchParams,
} from "react-router-dom";
import {
  ArrowLeft,
  ChevronRight,
  GitCompareArrows,
  Plus,
  RefreshCw,
} from "lucide-react";
import { ApiError, api } from "../lib/api";
import { protect, rich } from "../lib/i18n/rich";
import { keep, said, type Said } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
import {
  GALLERY_SKILLS_PATH,
  galleryEntryPath,
  galleryPath,
} from "../lib/routes";
import type {
  GalleryComparison,
  GalleryEntry,
  GalleryFiles,
  GalleryIndex,
  GalleryKind,
} from "../types/gallery";
import { usePlaybookRead } from "../components/playbooks/usePlaybooks";
import { PlaybookDialog } from "../components/playbooks/PlaybookDialog";
import {
  Fact as TechFact,
  FileRow,
  FileText,
  LeaveGuard,
  PendingOperation,
  TechnicalDetails,
  Verified,
} from "../components/gallery/Shared";
import { LandingNote, ViewTabs } from "../components/gallery/ViewTabs";
import { freeId, idRule, updateId } from "../components/gallery/galleryRules";
import { bindingRole, type PlaybookStep } from "../types/playbooks";
import {
  galleryWait,
  useGallery,
  type GalleryProblem,
} from "../components/gallery/useGallery";
import {
  beginOperation,
  errorText,
  finishOperation,
  localPath,
  ownValue,
  settleRefused,
  usePendingId,
} from "../components/gallery/operations";
import buttons from "../components/ui/actionButton.module.css";
import styles from "../components/gallery/gallery.module.css";
import lib from "../components/library/library.module.css";
import {
  Count,
  Dot,
  InLibraryMark,
  LibraryCard,
} from "../components/library/LibraryCard";
import {
  ActionBar,
  DetailSection,
  Fact,
  LibraryDetail,
  SourceFact,
} from "../components/library/LibraryDetail";
import {
  LibraryGrid,
  LibraryHead,
  LibraryToolbar,
  type Facet,
} from "../components/library/LibraryGrid";
import { NewPlaybookLink } from "../components/playbooks/PlaybookCard";

type T = (id: string, values?: Record<string, unknown>) => string;
/** A count's plural values: ICU picks by `count`, the text shows `n` as written. */
const pl = (count: number) => ({ count, n: String(count) });

/** #1654: a format 5 step's role in the preview, instead of an engine/model it no longer names. */
function roleText(t: T, step: PlaybookStep): string | null {
  const role = bindingRole(step);
  if (!role) return null;
  const grade =
    role.min_grade === "fast"
      ? t("gallery.role.gradeFast")
      : role.min_grade === "strong"
        ? t("gallery.role.gradeStrong")
        : role.min_grade === "frontier"
          ? t("gallery.role.gradeFrontier")
          : t("gallery.role.gradeAny");
  return role.skills.length
    ? t("gallery.role.skills", { skills: role.skills.join(", "), grade })
    : t("gallery.role.noSkills", { grade });
}

/** The local-ID rule's hint for a kind, in the language shown (`idRule`'s own text is English). */
const idHintText = (t: T, kind: GalleryKind) =>
  kind === "skill" ? t("gallery.id.hintSkill") : t("gallery.id.hintPlaybook");


/** IDs already used by this kind's library: playbook IDs are unique across bundled and local. */
function useTakenIds(kind: GalleryKind) {
  const read = usePlaybookRead(
    useCallback(
      async () =>
        new Set(
          kind === "playbook"
            ? (await api.playbooks()).playbooks.map((p) => p.id)
            : (await api.localSkills()).skills.map((s) => s.id),
        ),
      [kind],
    ),
  );
  return { taken: read.data, reloadTaken: read.reload };
}

/** Which public entries you already hold a copy of (#2144): a local copy's recorded gallery origin
 *  names the entry's publisher and ID. `null` while unknown (or unreadable): no entry is marked. */
function useHeld(kind: GalleryKind) {
  const read = usePlaybookRead(
    useCallback(async () => {
      const origins =
        kind === "playbook"
          ? (await api.playbooks()).playbooks.map((p) => p.gallery_origin)
          : (await api.localSkills()).skills.map((s) => s.gallery_origin);
      return new Set(
        origins
          .filter((o) => o?.state === "verified" && o.id)
          .map((o) => heldKey(o!.publisher, o!.id!)),
      );
    }, [kind]),
  );
  return read.data;
}
const heldKey = (publisher: string | undefined, id: string) => `${publisher ?? ""}\u0000${id}`;

type HeldFacet = "all" | "new" | "held";

/** What the listing state means to the operator, in one callout (or none). */
function ListingState({
  gallery,
  hasEntries,
}: {
  gallery: ReturnType<typeof useGallery>;
  hasEntries: boolean;
}) {
  const t = useT();
  const { problem, data, error, checking, check } = gallery;
  const retry = (
    <button
      className={buttons.ghost}
      disabled={checking}
      onClick={() => void check()}
    >
      <RefreshCw size={14} aria-hidden />
      {t("gallery.tryAgain")}
    </button>
  );
  const callout = (
    text: string,
    tone: "notice" | "error",
    p?: GalleryProblem | null,
    testid?: string,
  ) => (
    <div
      className={tone === "error" ? styles.error : styles.notice}
      role={tone === "error" ? "alert" : "status"}
      data-testid={testid}
    >
      <p>{text}</p>
      <div className={styles.actions}>{retry}</div>
      {p?.detail && (
        <TechnicalDetails>
          <TechFact label={t("gallery.serverAnswer")}>{said(t, p.detail)}</TechFact>
        </TechnicalDetails>
      )}
    </div>
  );
  if (error)
    return callout(
      t("gallery.listing.loadFailed", { error }),
      "error",
      null,
      "gallery-load-error",
    );
  if (data?.state === "unavailable")
    return callout(
      t("gallery.listing.unreadable"),
      "error",
      { kind: "refused", detail: data.error ?? "" },
      "gallery-local-unreadable",
    );
  if (problem?.kind === "unreachable")
    return callout(
      hasEntries
        ? t("gallery.listing.unreachableKept")
        : t("gallery.listing.unreachable"),
      "notice",
      problem,
      "gallery-unreachable",
    );
  if (problem?.kind === "refused")
    return callout(
      t("gallery.listing.refused"),
      "error",
      problem,
      "gallery-refused",
    );
  if (data?.state === "stale")
    return (
      <p
        className={`${styles.notice} ${styles.warn}`}
        data-testid="gallery-stale"
      >
        {t("gallery.stale")}
      </p>
    );
  return null;
}

export default function ContentGallery() {
  const t = useT();
  const { digest } = useParams();
  const [query] = useSearchParams();
  const location = useLocation();
  // One component for both views; the route says which kind it lists.
  const kind: GalleryKind =
    location.pathname === GALLERY_SKILLS_PATH ||
    location.pathname.startsWith(`${GALLERY_SKILLS_PATH}/`)
      ? "skill"
      : "playbook";
  const update = query.get("update");
  const target = update !== null && idRule(kind).re.test(update) ? update : null;
  const gallery = useGallery();
  const [search, setSearch] = useState("");
  const [facet, setFacet] = useState<HeldFacet>("all");
  const held = useHeld(kind);
  const all = gallery.data?.entries ?? [];
  const mine = all.filter((e) => e.content.kind === kind);
  const needle = search.trim().toLowerCase();
  const matches = mine.filter((e) =>
    [e.content.title, e.content.author, e.content.publisher, e.content.summary]
      .join(" ")
      .toLowerCase()
      .includes(needle),
  );
  const entry = digest ? all.find((e) => e.digest === digest) : undefined;
  // The kind comes from the signed entry, never the URL: an old link opened in the wrong view moves.
  if (entry && entry.content.kind !== kind)
    return (
      <Navigate
        replace
        to={`${galleryEntryPath(entry.content.kind, entry.digest)}${location.search}`}
        state={location.state}
      />
    );
  const settled = !gallery.loading && !gallery.checking;
  const isHeld = (e: GalleryEntry) => !!held?.has(heldKey(e.content.publisher, e.content.id));
  const shown = matches.filter(
    (e) => facet === "all" || (facet === "held") === isHeld(e),
  );
  const facets: Facet<HeldFacet>[] = held
    ? [
        { value: "all", label: t("gallery.facet.all"), n: matches.length },
        { value: "new", label: t("gallery.facet.new"), n: matches.filter((e) => !isHeld(e)).length },
        { value: "held", label: t("gallery.facet.held"), n: matches.filter(isHeld).length },
      ]
    : [{ value: "all", label: t("gallery.facet.all"), n: matches.length }];
  return (
    <main className={styles.page} data-testid="content-gallery">
      {!digest && (
        <>
          <LibraryHead
            section={kind === "playbook" ? t("gallery.section.playbook") : t("gallery.section.skill")}
            title={kind === "playbook" ? t("gallery.title.playbook") : t("gallery.title.skill")}
            count={gallery.data ? mine.length : undefined}
            primary={kind === "playbook" ? <NewPlaybookLink /> : undefined}
          />
          <ViewTabs kind={kind} view="gallery" />
          <p className={lib.intro}>
            {kind === "playbook" ? t("gallery.intro.playbook") : t("gallery.intro.skill")}
          </p>
        </>
      )}
      <LandingNote />
      <PendingOperation />
      <ListingState gallery={gallery} hasEntries={mine.length > 0} />
      {digest ? (
        entry ? (
          target ? (
            <Compare
              key={`${digest}:${target}`}
              entry={entry}
              id={target}
              wait={galleryWait(gallery)}
            />
          ) : (
            <Inspect
              key={digest}
              entry={entry}
              listing={gallery.data}
              wait={galleryWait(gallery)}
              held={isHeld(entry)}
            />
          )
        ) : !settled ? (
          <p role="status">{t("gallery.loading")}</p>
        ) : (
          <div className={styles.empty} data-testid="gallery-entry-missing">
            <h2>{t("gallery.entryMissing")}</h2>
            <Link className={buttons.ghost} to={galleryPath(kind)}>
              <ArrowLeft size={16} aria-hidden />
              {t("gallery.publicGallery")}
            </Link>
          </div>
        )
      ) : (
        <>
          {!!mine.length && (
            <LibraryToolbar
              label={t("gallery.search.label")}
              placeholder={t("gallery.search.placeholder")}
              search={search}
              onSearch={setSearch}
              facets={facets}
              facet={facet}
              onFacet={setFacet}
              count={
                kind === "playbook"
                  ? t("gallery.count.playbook", pl(shown.length))
                  : t("gallery.count.skill", pl(shown.length))
              }
            />
          )}
          {!mine.length && !settled && (
            <p role="status" data-testid="gallery-checking">
              {t("gallery.wait.checking")}
            </p>
          )}
          {settled &&
            gallery.data &&
            !mine.length &&
            !gallery.problem &&
            gallery.data.state !== "unavailable" && (
              <section className={styles.empty} data-testid="gallery-empty">
                <h2>
                  {all.length
                    ? kind === "playbook"
                      ? t("gallery.empty.noPlaybooks")
                      : t("gallery.empty.noSkills")
                    : t("gallery.empty.nothing")}
                </h2>
              </section>
            )}
          {!!mine.length && !shown.length && (
            <div className={styles.empty}>
              <p>{t("gallery.empty.noMatch")}</p>
              <button
                className={buttons.ghost}
                onClick={() => {
                  setSearch("");
                  setFacet("all");
                }}
              >
                {t("gallery.search.clear")}
              </button>
            </div>
          )}
          {/* No tiles on this tab: New and Import act on your library, not the gallery (#2144). */}
          <LibraryGrid testId="gallery-grid" list={`${kind}\n${facet}\n${search}`}>
            {shown.map((e) => (
              <PublicCard key={e.digest} entry={e} held={isHeld(e)} />
            ))}
          </LibraryGrid>
          <ListingFacts
            listing={gallery.data}
            checking={gallery.checking}
            onRefresh={() => void gallery.check()}
          />
        </>
      )}
    </main>
  );
}

/** Size of an entry's files as text, for a card's meta row. */
function sizeOf(files: GalleryFiles): string {
  const bytes = Object.values(files).reduce(
    (n, v) => n + (typeof v === "string" ? new Blob([v]).size : Math.floor((v.base64.length * 3) / 4)),
    0,
  );
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;
}

/** One public entry on the grid (#2144): the shared card. No Export (it isn't yours until added);
 *  the meta row shows only what the feed entry carries. */
function PublicCard({ entry: e, held }: { entry: GalleryEntry; held: boolean }) {
  const t = useT();
  const c = e.content;
  const files = Object.keys(c.files).length;
  return (
    <LibraryCard
      testId={`gallery-card-${c.id}`}
      to={galleryEntryPath(c.kind, e.digest)}
      title={c.title}
      kind={c.kind === "playbook" ? t("gallery.kind.playbook") : t("gallery.kind.skill")}
      version={c.version}
      source="gallery"
      summary={c.summary}
      meta={
        <>
          <Count n={files} one={t("gallery.card.fileOne")} many={t("gallery.card.fileMany")} />
          <Dot />
          <span>{sizeOf(c.files)}</span>
          <Dot />
          <span>
            {c.requirements.length
              ? t("gallery.card.needs", { requirements: c.requirements.join(", ") })
              : t("gallery.card.nothingExtra")}
          </span>
        </>
      }
      provenance={
        <>
          {rich(t("gallery.card.by", protect({ author: c.author, publisher: c.publisher })), [(s) => <b>{s}</b>])}
          {e.available ? (
            <Verified />
          ) : (
            <span className={`${styles.tag} ${styles.withdrawn}`}>{t("gallery.withdrawnViewOnly")}</span>
          )}
        </>
      }
      actions={held ? <InLibraryMark /> : undefined}
    />
  );
}

/** The signed listing's facts and its Refresh, one quiet line under the grid (#2144: Refresh left the
 *  header). */
function ListingFacts({
  listing,
  checking,
  onRefresh,
}: {
  listing: GalleryIndex | null;
  checking: boolean;
  onRefresh: () => void;
}) {
  const t = useT();
  const b = [(s: string) => <b>{s}</b>];
  return (
    <div className={lib.listing} data-testid="gallery-listing">
      <span>
        {listing?.sequence
          ? rich(t("gallery.listing.publication", protect({ sequence: String(listing.sequence) })), b)
          : rich(t("gallery.listing.publicationNone"), b)}
      </span>
      {listing?.expires_at && (
        <span>
          {rich(
            t("gallery.listing.validUntil", protect({ date: new Date(listing.expires_at * 1000).toLocaleString() })),
            b,
          )}
        </span>
      )}
      {listing?.digest && (
        <span title={listing.digest}>
          {rich(
            t("gallery.listing.index", protect({ start: listing.digest.slice(0, 4), end: listing.digest.slice(-4) })),
            b,
          )}
        </span>
      )}
      <a
        href="https://relay.battlelab.superstatus.io/catalogs/gallery"
        target="_blank"
        rel="noreferrer"
      >
        {t("gallery.listing.openPublic")}
      </a>
      <button className={buttons.ghost} disabled={checking} onClick={onRefresh}>
        <RefreshCw size={14} aria-hidden />
        {checking ? t("gallery.listing.checking") : t("gallery.listing.refresh")}
      </button>
    </div>
  );
}

/** One file, its complete content one click away in a viewer that scrolls by itself. */
function ReviewFile({
  name,
  value,
  open,
  onToggle,
}: {
  name: string;
  value: GalleryFiles[string];
  open: boolean;
  onToggle: (open: boolean) => void;
}) {
  const t = useT();
  const lines = typeof value === "string" ? value.split("\n").length : null;
  return (
    <details
      className={styles.file}
      open={open}
      onToggle={(e) => onToggle((e.currentTarget as HTMLDetailsElement).open)}
    >
      <summary>
        <ChevronRight size={16} aria-hidden />
        <span>{name}</span>
        <span className={styles.state}>
          {lines !== null && (
            <span className={styles.lines}>{t("gallery.file.lines", pl(lines))}</span>
          )}
          {open ? t("gallery.file.hide") : t("gallery.file.show")}
        </span>
      </summary>
      <div className={styles.fileBody}>
        <FileText value={value} />
      </div>
    </details>
  );
}

/** Ask for one explicit, reviewed click; re-propose a free ID when the server says it was taken,
 *  never retrying by itself. Shared by Add and Add updated copy. */
function useConfirmedWrite({
  kind,
  suggested,
  label,
  update = false,
  write,
}: {
  kind: GalleryKind;
  suggested: (taken: ReadonlySet<string>) => string;
  /** What the operation adds (a title), for the pending banner; `update` says it is an update's copy. */
  label: string;
  update?: boolean;
  write: (
    id: string,
    operation: string,
  ) => ReturnType<typeof api.importGallery>;
}) {
  const t = useT();
  const { taken, reloadTaken } = useTakenIds(kind);
  const [custom, setCustom] = useState<string | null>(null);
  const [taking, setTaking] = useState<{ was: string; next: string } | null>(
    null,
  );
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Said>("");
  const [done, setDone] = useState<{ id: string; durable: boolean } | null>(
    null,
  );
  const [pending] = usePendingId();
  const id = taking?.next ?? custom ?? (taken ? suggested(taken) : null);
  const rule = idRule(kind);
  const idProblem =
    custom !== null && !rule.re.test(custom)
      ? kind === "skill"
        ? t("gallery.id.problemSkill")
        : t("gallery.id.problemPlaybook")
      : custom !== null && taken?.has(custom)
        ? t("gallery.id.taken", { id: custom })
        : "";
  async function confirm() {
    if (!id) return;
    setBusy(true);
    setError("");
    let operation: string;
    try {
      operation = beginOperation(label, update);
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
      return;
    }
    try {
      const value = await write(id, operation);
      finishOperation(value);
      if (value.state === "complete") {
        setDone({
          id: value.result?.id ?? id,
          durable: value.result?.durable !== false,
        });
        setAsking(false);
        setTaking(null);
      } else {
        // No recorded outcome: the banner above takes over, and writes stay disabled.
        setAsking(false);
      }
    } catch (e) {
      if (e instanceof ApiError && (await settleRefused(operation))) {
        // The server answered and never recorded this attempt. If the ID is now taken, propose
        // the next free one; the operator has to click again.
        const now = await reloadTaken();
        if (e.status === 409 && now?.has(id)) {
          setTaking({ was: id, next: freeId(id.replace(/-\d+$/, ""), now, kind) });
          setCustom(null);
        } else setError(errorText(e));
      } else {
        setAsking(false);
        if (!(e instanceof ApiError)) setError("");
        else setError(errorText(e));
      }
    } finally {
      setBusy(false);
    }
  }
  return {
    id,
    custom,
    setCustom: (value: string | null) => {
      setCustom(value);
      setTaking(null);
    },
    idProblem,
    rule,
    taking,
    asking,
    setAsking,
    busy,
    error,
    setError,
    done,
    pending,
    confirm,
  };
}

function Inspect({
  entry,
  listing,
  wait,
  held,
}: {
  entry: GalleryEntry;
  listing: GalleryIndex | null;
  /** You already hold a copy of this entry (its Used by fact). */
  held: boolean;
  /** Non-empty while the current check is running or failed: a kept listing is never acted on. */
  wait: string;
}) {
  const t = useT();
  const c = entry.content;
  const names = Object.keys(c.files);
  const [open, setOpen] = useState<Record<string, boolean>>(() =>
    names.length ? { [names[0]]: true } : {},
  );
  const write = useConfirmedWrite({
    kind: c.kind,
    suggested: (taken) => freeId(c.id, taken, c.kind),
    label: c.title,
    write: (id, operation) =>
      api.importGallery(c.kind, id, entry.digest, operation),
  });
  const inspectId = write.id ?? c.id;
  const read = usePlaybookRead(
    useCallback(
      () => api.inspectGallery(entry.digest, inspectId),
      [entry.digest, inspectId],
    ),
  );
  const hint = useId();
  const idHint = useId();
  const stale = listing?.state === "stale";
  const why = write.done
    ? ""
    : write.pending
      ? t("gallery.write.pendingFirst")
      : wait
        ? wait
        : !entry.available
          ? t("gallery.inspect.withdrawn")
          : stale
            ? t("gallery.stale")
            : write.idProblem ||
              (read.data && !read.data.importable
                ? read.data.reason
                  ? t("gallery.inspect.cantAdd", { reason: read.data.reason })
                  : t("gallery.inspect.cantAddInvalid")
                : read.error
                  ? t("gallery.inspect.cantCheck", { error: read.error })
                  : "");
  const blocked =
    !!why || !write.id || read.loading || !read.data?.importable || write.busy;
  const allOpen = names.every((n) => ownValue(open, n) === true);
  const playbook = c.kind === "playbook";
  const code = [(s: string) => <code>{s}</code>];
  return (
    <>
      <LibraryDetail
        testId="gallery-detail"
        back={{ to: galleryPath(c.kind), label: t("gallery.publicGallery") }}
        kicker={playbook ? t("gallery.inspect.kickerPlaybook") : t("gallery.inspect.kickerSkill")}
        kind={playbook ? t("gallery.kind.playbook") : t("gallery.kind.skill")}
        version={c.version}
        source="gallery"
        badges={entry.available ? <Verified /> : undefined}
        title={c.title}
        by={t("gallery.inspect.by", { author: c.author, publisher: c.publisher })}
        bar={
          <ActionBar
            primary={
              write.done ? (
                <p role="status" className={styles.done}>
                  {rich(t("gallery.inspect.added"), [
                    (s) => <Link to={localPath(c.kind, write.done!.id)}>{s}</Link>,
                  ])}
                  {!write.done.durable && ` ${t("gallery.saveUnconfirmed")}`}
                </p>
              ) : (
                <button
                  className={buttons.primary}
                  aria-describedby={why ? hint : undefined}
                  disabled={blocked}
                  data-testid="gallery-add"
                  onClick={() => {
                    write.setError("");
                    write.setAsking(true);
                  }}
                >
                  <Plus size={16} aria-hidden />
                  {playbook ? t("gallery.inspect.addPlaybook") : t("gallery.inspect.addSkill")}
                </button>
              )
            }
          >
            {!write.done &&
              (why ? (
                <p className={lib.why} id={hint}>
                  {why}
                </p>
              ) : (
                write.id && (
                  <p className={lib.why}>
                    {rich(t("gallery.write.addsAs", protect({ id: write.id })), code)}
                  </p>
                )
              ))}
          </ActionBar>
        }
        notices={
          write.error && !write.asking && !write.done ? (
            <p className={lib.error} role="alert">
              {said(t, write.error)}
            </p>
          ) : undefined
        }
        lead={c.summary}
        reviewFirst
        after={
          <TechnicalDetails>
            <TechFact label={t("gallery.inspect.digest")}>
              <code>{entry.digest}</code>
            </TechFact>
            {listing?.sequence && (
              <TechFact label={t("gallery.inspect.publication")}>
                {listing.expires_at
                  ? t("gallery.inspect.sequenceUntil", {
                      sequence: String(listing.sequence),
                      date: new Date(listing.expires_at * 1000).toLocaleString(),
                    })
                  : t("gallery.inspect.sequence", { sequence: String(listing.sequence) })}
              </TechFact>
            )}
            <TechFact label={t("gallery.inspect.source")}>
              <a href={c.source} target="_blank" rel="noreferrer">
                {c.source}
              </a>
            </TechFact>
            {c.kind === "playbook" && (
              <TechFact label={t("gallery.inspect.playbookId")}>
                {t("gallery.inspect.playbookIdNote")}
              </TechFact>
            )}
            {!write.done && (
              <>
                <label className={styles.field}>
                  {t("gallery.inspect.localId")}
                  <input
                    disabled={write.busy}
                    value={write.custom ?? write.id ?? ""}
                    pattern={write.rule.pattern}
                    aria-describedby={idHint}
                    onChange={(e) => write.setCustom(e.target.value)}
                  />
                </label>
                <p className={styles.why} id={idHint}>
                  {idHintText(t, c.kind)}
                </p>
              </>
            )}
          </TechnicalDetails>
        }
        facts={
          <>
            <Fact label={t("gallery.inspect.version")}>v{c.version.replace(/^v/i, "")}</Fact>
            <SourceFact
              word={t("gallery.inspect.sourceWord", { publisher: c.publisher })}
              note={t("gallery.inspect.author", { author: c.author })}
            />
            <Fact label={t("gallery.inspect.signature")}>
              {entry.available ? <Verified /> : t("gallery.withdrawnViewOnly")}
              {listing?.sequence ? (
                <span className={lib.small}>
                  {t("gallery.inspect.signedNumber", { sequence: String(listing.sequence) })}
                </span>
              ) : null}
            </Fact>
            <Fact label={t("gallery.inspect.requires")}>
              {c.requirements.length ? (
                c.requirements.map((r, i) => <p key={i}>{r}</p>)
              ) : (
                <span className={lib.small}>{t("gallery.inspect.nothingExtra")}</span>
              )}
            </Fact>
            <Fact label={t("gallery.inspect.usedBy")}>
              {held ? t("gallery.facet.held") : t("gallery.inspect.notHeld")}
            </Fact>
          </>
        }
      >
        <LeaveGuard dirty={write.busy} />
        <DetailSection title={t("gallery.inspect.requirements")}>
          {c.requirements.length ? (
            <ul>
              {c.requirements.map((r, i) => (
                <li key={i}>{r}</li>
              ))}
            </ul>
          ) : (
            <p>{t("gallery.inspect.nothingExtra")}</p>
          )}
        </DetailSection>
        {read.data?.preview && (
          <DetailSection title={t("gallery.inspect.inside")} label={t("gallery.inspect.inside")}>
            {!!read.data.preview.inputs.length && (
              <>
                <h3>{t("gallery.inspect.inputs")}</h3>
                <ul>
                  {read.data.preview.inputs.map((input) => (
                    <li key={input.name}>
                      {input.label ?? input.name} ·{" "}
                      {input.required ? t("gallery.inspect.required") : t("gallery.inspect.optional")}
                    </li>
                  ))}
                </ul>
              </>
            )}
            {read.data.preview.flows?.map((flow) => (
              <div key={flow.id}>
                <h3>{flow.title}</h3>
                <ol>
                  {flow.steps.map((step) => (
                    <li key={step.id}>
                      {step.title} ·{" "}
                      {roleText(t, step) ??
                        step.actor.engine ??
                        step.actor.label ??
                        step.actor.kind}
                      {step.after.length
                        ? ` · ${t("gallery.inspect.after", { steps: step.after.join(", ") })}`
                        : ""}
                    </li>
                  ))}
                </ol>
              </div>
            ))}
          </DetailSection>
        )}
        <section className={lib.section} aria-label={t("gallery.inspect.files")}>
          <div className={styles.sectionHead}>
            <h2>{t("gallery.inspect.filesCount", { n: String(names.length) })}</h2>
            {names.length > 1 && (
              <button
                className={buttons.ghost}
                onClick={() =>
                  setOpen(Object.fromEntries(names.map((n) => [n, !allOpen])))
                }
              >
                {allOpen ? t("gallery.inspect.collapseAll") : t("gallery.inspect.expandAll")}
              </button>
            )}
          </div>
          {names.map((name) => (
            <ReviewFile
              key={name}
              name={name}
              value={c.files[name]}
              open={ownValue(open, name) === true}
              onToggle={(value) =>
                setOpen((old) => ({ ...old, [name]: value }))
              }
            />
          ))}
        </section>
      </LibraryDetail>
      {write.asking && write.id && (
        <PlaybookDialog
          tag={t("gallery.add.tag")}
          title={
            playbook
              ? t("gallery.add.titlePlaybook", { title: c.title })
              : t("gallery.add.titleSkill", { title: c.title })
          }
          confirmLabel={
            write.taking
              ? t("gallery.write.confirmAs", { id: write.id })
              : t("gallery.write.confirm")
          }
          busy={write.busy}
          // The gate is checked again here: the listing can go stale while the dialog is open.
          confirmDisabled={!!wait}
          onCancel={() => write.setAsking(false)}
          onConfirm={() => {
            if (!wait) void write.confirm();
          }}
        >
          {wait && (
            <p
              className={`${styles.notice} ${styles.warn}`}
              role="status"
              data-testid="gallery-confirm-wait"
            >
              {wait}
            </p>
          )}
          <p>{t("gallery.add.body")}</p>
          {write.taking ? (
            <p
              className={`${styles.notice} ${styles.warn}`}
              data-testid="gallery-id-taken"
            >
              {rich(
                t("gallery.write.taken", protect({ was: write.taking.was, next: write.taking.next })),
                [(s) => <code>{s}</code>, (s) => <code>{s}</code>],
              )}
            </p>
          ) : (
            <p>{rich(t("gallery.write.addsAs", protect({ id: write.id })), code)}</p>
          )}
          {write.error && (
            <p className={styles.error} role="alert">
              {said(t, write.error)}
            </p>
          )}
        </PlaybookDialog>
      )}
    </>
  );
}

function Compare({
  entry,
  id,
  wait,
}: {
  entry: GalleryEntry;
  id: string;
  wait: string;
}) {
  const t = useT();
  const kind = entry.content.kind;
  const read = usePlaybookRead(
    useCallback(
      () => api.compareGallery(kind, id, entry.digest),
      [kind, id, entry.digest],
    ),
  );
  if (!read.data)
    return (
      <p
        role={read.error ? "alert" : "status"}
        className={read.error ? styles.error : styles.notice}
      >
        {read.error ?? t("gallery.compare.loading")}
      </p>
    );
  return (
    <Merge
      initial={read.data}
      title={entry.content.title}
      reload={read.reload}
      wait={wait}
    />
  );
}

const CHOICES = ["local", "incoming", "base"] as const;
type Choice = (typeof CHOICES)[number];
const choiceLabel = (t: T, key: Choice) =>
  key === "local"
    ? t("gallery.merge.local")
    : key === "incoming"
      ? t("gallery.merge.incoming")
      : t("gallery.merge.base");
/** "using your edit": the choice's label in running text. */
const usingLabel = (t: T, key: Choice) =>
  key === "local"
    ? t("gallery.merge.usingLocal")
    : key === "incoming"
      ? t("gallery.merge.usingIncoming")
      : t("gallery.merge.usingBase");

function Merge({
  initial,
  title,
  reload,
  wait,
}: {
  initial: GalleryComparison;
  title: string;
  reload: () => Promise<GalleryComparison | null>;
  wait: string;
}) {
  const t = useT();
  const [view, setView] = useState(initial);
  const [files, setFiles] = useState<GalleryFiles>(() =>
    structuredClone(initial.proposed),
  );
  const [unresolved, setUnresolved] = useState(new Set(initial.conflicts));
  /** Files that need the operator: real conflicts, plus any retained draft difference after a
   *  recompare. It never shrinks when a choice is made, so a choice can be changed. */
  const [contested, setContested] = useState(new Set(initial.conflicts));
  const [dirty, setDirty] = useState(false);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const write = useConfirmedWrite({
    kind: view.kind,
    suggested: (taken) =>
      updateId(view.id, view.incoming_version, taken, view.kind),
    label: title,
    update: true,
    write: (newId, operation) =>
      api.updateGallery(
        view.kind,
        view.id,
        newId,
        view.incoming_digest,
        view.comparison,
        files,
        operation,
      ),
  });
  const hint = useId();
  const idHint = useId();
  /** While "Compare again" runs, the draft is frozen: the new comparison is measured against it. */
  const [comparing, setComparing] = useState(false);
  function choose(name: string, value: GalleryFiles[string] | undefined) {
    setFiles((old) => {
      if (value !== undefined) return { ...old, [name]: value };
      const next = { ...old };
      delete next[name];
      return next;
    });
    setUnresolved((old) => {
      const next = new Set(old);
      next.delete(name);
      return next;
    });
    setDirty(true);
  }
  const retainedDifferences = (proposal: GalleryFiles) =>
    [...new Set([...Object.keys(files), ...Object.keys(proposal)])].filter(
      (name) =>
        JSON.stringify(ownValue(files, name)) !==
        JSON.stringify(ownValue(proposal, name)),
    );
  const reviewedFiles = [
    ...new Set([
      ...view.changed_files,
      ...retainedDifferences(view.proposed),
      ...contested,
    ]),
  ].sort();
  const quiet = reviewedFiles.filter((name) => !contested.has(name));
  const loud = reviewedFiles.filter((name) => contested.has(name));
  const same = (a: unknown, b: unknown) =>
    JSON.stringify(a) === JSON.stringify(b);
  const firstUnresolved = [...unresolved].sort()[0];
  const why = write.done
    ? ""
    : write.pending
      ? t("gallery.write.pendingFirst")
      : wait
        ? wait
        : unresolved.size === 1
          ? t("gallery.merge.chooseOne", { name: firstUnresolved })
          : unresolved.size
            ? t("gallery.merge.chooseMany", pl(unresolved.size))
            : write.idProblem ||
              (write.id === view.id
                ? t("gallery.merge.differentId")
                : "");
  const playbook = view.kind === "playbook";
  const code = [(s: string) => <code>{s}</code>];
  return (
    <>
      <LeaveGuard dirty={(dirty && !write.done) || write.busy} />
      <Link
        className={`${buttons.ghost} ${styles.back}`}
        to={localPath(view.kind, view.id)}
      >
        <ArrowLeft size={16} aria-hidden />
        {t("gallery.merge.back", { id: view.id })}
      </Link>
      <header className={styles.detailHead}>
        <div className={styles.tag}>
          <GitCompareArrows size={14} aria-hidden />
          {t("gallery.merge.tag")}
        </div>
        <h1>{t("gallery.merge.title")}</h1>
        <p className={styles.versions}>
          {view.base_version ? `v${view.base_version} → ` : ""}v
          {view.incoming_version}
        </p>
        <p>
          {rich(t("gallery.merge.forCopy", protect({ id: view.id })), [
            (s) => <Link to={localPath(view.kind, view.id)}>{s}</Link>,
          ])}
        </p>
      </header>
      <p className={styles.summary} data-testid="gallery-update-summary">
        {loud.length ? (
          <>
            <span className="hud-led attention" aria-hidden />
            {t("gallery.merge.conflicts", pl(loud.length))}
          </>
        ) : reviewedFiles.length ? (
          t("gallery.merge.changes", pl(reviewedFiles.length))
        ) : (
          t("gallery.merge.noChanges")
        )}
      </p>
      {write.error && (
        <p role="alert" className={styles.error}>
          {t("gallery.merge.errorKept", { error: said(t, write.error) })}
        </p>
      )}
      {loud.map((name) => {
        const result = ownValue(files, name);
        const sources = {
          local: ownValue(view.local, name),
          incoming: ownValue(view.incoming, name),
          base: ownValue(view.base, name),
        };
        const using = unresolved.has(name)
          ? null
          : (CHOICES.find((key) => same(result, sources[key])) ??
            "edited");
        // A draft retained across "Compare again" can match none of the three versions; keeping
        // it must stay one explicit click, as typing into the result does.
        const ownResult =
          result !== undefined &&
          !CHOICES.some((key) => same(result, sources[key]));
        return (
          <FileRow
            key={name}
            name={name}
            open
            state={
              using === null ? (
                <>
                  <span className="hud-led attention" aria-hidden />
                  {t("gallery.merge.chooseResult")}
                </>
              ) : using === "edited" ? (
                t("gallery.merge.usingEdited")
              ) : (
                usingLabel(t, using)
              )
            }
          >
            <div className={styles.compare}>
              {CHOICES.map((key) => (
                <div key={key}>
                  <h3>{choiceLabel(t, key)}</h3>
                  <FileText value={sources[key]} />
                </div>
              ))}
            </div>
            <div className={styles.choice}>
              <span>{t("gallery.merge.result")}</span>
              <div
                className={styles.segmented}
                role="group"
                aria-label={t("gallery.merge.versionsOf", { name })}
              >
                {CHOICES.map((key) => (
                  <button
                    key={key}
                    className={buttons.ghost}
                    aria-pressed={using === key}
                    disabled={write.busy || comparing || !!write.done}
                    onClick={() => choose(name, sources[key])}
                  >
                    {choiceLabel(t, key)}
                  </button>
                ))}
                {ownResult && (
                  <button
                    className={buttons.ghost}
                    aria-pressed={using === "edited"}
                    disabled={write.busy || comparing || !!write.done}
                    onClick={() => choose(name, result)}
                  >
                    {t("gallery.merge.keepMine")}
                  </button>
                )}
              </div>
            </div>
            {typeof result === "string" && (
              <label className={styles.field}>
                {t("gallery.merge.resultFor", { name })}
                <textarea
                  disabled={write.busy || comparing || !!write.done}
                  value={result}
                  spellCheck={false}
                  onChange={(e) => choose(name, e.target.value)}
                />
              </label>
            )}
            {using !== null && result === undefined && (
              <p>{t("gallery.merge.removed")}</p>
            )}
          </FileRow>
        );
      })}
      {!!quiet.length && (
        <details
          className={`${styles.file} ${styles.quiet}`}
          data-testid="gallery-quiet-files"
        >
          <summary>
            <ChevronRight size={16} aria-hidden />
            <span>
              {loud.length
                ? t("gallery.merge.otherChanges", pl(quiet.length))
                : t("gallery.merge.showChanged", pl(quiet.length))}
            </span>
          </summary>
          <div className={styles.fileBody}>
            {quiet.map((name) => {
              const result = ownValue(files, name);
              return (
                <FileRow
                  key={name}
                  name={name}
                  state={result === undefined ? t("gallery.merge.stateRemoved") : undefined}
                >
                  <FileText value={result} />
                </FileRow>
              );
            })}
          </div>
        </details>
      )}
      <TechnicalDetails>
        <TechFact label={t("gallery.merge.comparison")}>
          <code>{view.comparison}</code>
        </TechFact>
        <TechFact label={t("gallery.merge.incomingDigest")}>
          <code>{view.incoming_digest}</code>
        </TechFact>
        <TechFact label={t("gallery.merge.revision")}>
          <code>{view.revision}</code>
        </TechFact>
        {!write.done && (
          <>
            <label className={styles.field}>
              {t("gallery.merge.newId")}
              <input
                disabled={write.busy}
                value={write.custom ?? write.id ?? ""}
                pattern={write.rule.pattern}
                aria-describedby={idHint}
                onChange={(e) => write.setCustom(e.target.value)}
              />
            </label>
            <p className={styles.why} id={idHint}>
              {idHintText(t, view.kind)}
            </p>
          </>
        )}
      </TechnicalDetails>
      <div className={styles.savebar} data-testid="gallery-savebar">
        {write.done ? (
          <p role="status" className={`${styles.why} ${styles.ready}`}>
            {rich(t("gallery.merge.added"), [
              (s) => <Link to={localPath(view.kind, write.done!.id)}>{s}</Link>,
            ])}
            {!write.done.durable && ` ${t("gallery.saveUnconfirmed")}`}
          </p>
        ) : (
          <p className={`${styles.why} ${why ? "" : styles.ready}`} id={hint}>
            {why || (write.id ? t("gallery.write.addsAsText", { id: write.id }) : "")}
          </p>
        )}
        <div className={styles.actions}>
          <button
            className={buttons.ghost}
            disabled={write.busy || comparing}
            onClick={async () => {
              setComparing(true);
              const next = await reload();
              if (!live.current) return;
              setComparing(false);
              if (!next) {
                write.setError(keep("gallery.merge.recompareFailed"));
                return;
              }
              const differing = retainedDifferences(next.proposed);
              setView(next);
              setUnresolved(new Set([...next.conflicts, ...differing]));
              setContested(new Set([...next.conflicts, ...differing]));
              write.setError("");
            }}
          >
            {comparing ? t("gallery.merge.comparing") : t("gallery.merge.compareAgain")}
          </button>
          {!write.done && (
            <button
              className={buttons.primary}
              aria-describedby={why ? hint : undefined}
              disabled={!!why || !write.id || write.busy || comparing}
              onClick={() => {
                write.setError("");
                write.setAsking(true);
              }}
            >
              <Plus size={16} aria-hidden />
              {t("gallery.merge.addCopy")}
            </button>
          )}
        </div>
      </div>
      {write.asking && write.id && (
        <PlaybookDialog
          tag={t("gallery.update.tag")}
          title={t("gallery.update.title")}
          confirmLabel={
            write.taking
              ? t("gallery.write.confirmAs", { id: write.id })
              : t("gallery.write.confirm")
          }
          busy={write.busy}
          // The gate is checked again here: the listing can go stale while the dialog is open.
          confirmDisabled={!!wait}
          onCancel={() => write.setAsking(false)}
          onConfirm={() => {
            if (!wait) void write.confirm();
          }}
        >
          {wait && (
            <p
              className={`${styles.notice} ${styles.warn}`}
              role="status"
              data-testid="gallery-confirm-wait"
            >
              {wait}
            </p>
          )}
          <p>
            {rich(
              playbook
                ? t("gallery.update.bodyPlaybook", protect({ id: view.id }))
                : t("gallery.update.bodySkill", protect({ id: view.id })),
              code,
            )}
          </p>
          {write.taking ? (
            <p
              className={`${styles.notice} ${styles.warn}`}
              data-testid="gallery-id-taken"
            >
              {rich(
                t("gallery.write.taken", protect({ was: write.taking.was, next: write.taking.next })),
                [(s) => <code>{s}</code>, (s) => <code>{s}</code>],
              )}
            </p>
          ) : (
            <p>{rich(t("gallery.write.addsAs", protect({ id: write.id })), code)}</p>
          )}
          {write.error && (
            <p className={styles.error} role="alert">
              {said(t, write.error)}
            </p>
          )}
        </PlaybookDialog>
      )}
    </>
  );
}
