/** Library → Skills → Outside libraries (#2849): skills other people publish, listed from a reviewed
 *  public source at one commit, read in full and copied into this Library.
 *
 *  Opening the tab shows the list at hand and reads the library again when that list is missing or
 *  over an hour old. A failed read keeps the list and says why. The import sends only the path, the
 *  ID to save as and the digest of what this page showed: the server reads the files itself and
 *  refuses a skill that changed since. Everything an outside skill says is rendered as text. */
import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { Download, RefreshCw } from "lucide-react";
import { useBrand } from "../../app/brand";
import { api, type ApiError } from "../../lib/api";
import { formatBytes, formatRelative } from "../../lib/i18n/format";
import { useT } from "../../lib/i18n/useT";
import { said, type Said } from "../../lib/i18n/said";
import { outsideSkillsPath, SKILLS_PATH } from "../../lib/routes";
import type { LocalSkill } from "../../types/gallery";
import type { OutsideSkill, SkillListing, SkillSource } from "../../types/skillSources";
import { freeId, SKILL_LOCAL_ID } from "../gallery/galleryRules";
import { FileRow } from "../gallery/Shared";
import { ViewTabs } from "../gallery/ViewTabs";
import { Count, Dot, InLibraryMark, LibraryCard } from "../library/LibraryCard";
import { DetailSection, Fact, LibraryDetail } from "../library/LibraryDetail";
import { LibraryGrid, LibraryHead, LibraryToolbar } from "../library/LibraryGrid";
import { errorSaid, usePlaybookRead } from "../playbooks/usePlaybooks";
import buttons from "../ui/actionButton.module.css";
import gallery from "../gallery/gallery.module.css";
import lib from "../library/library.module.css";

type T = ReturnType<typeof useT>;

const names = (list: string[]) => list.join(", ");
const host = (url: string) => url.replace(/^https:\/\//, "");
const usesOwn = (s: OutsideSkill) => s.uses.tools.length > 0 || s.uses.command || s.uses.home || s.toolsets.length > 0;

/** The local copies of this source's skills, by the path they came from. */
function copies(skills: LocalSkill[], source: SkillSource): Map<string, string> {
  return new Map(
    skills.flatMap((s) => (s.repo_origin?.url === source.url ? [[s.repo_origin.path, s.id] as const] : [])),
  );
}

export function OutsideLibraries() {
  const t = useT();
  const sources = usePlaybookRead(useCallback(() => api.skillSources(), []));
  const [params, setParams] = useSearchParams();
  const all = sources.data?.sources ?? [];
  const source = all.find((s) => s.id === params.get("source")) ?? all[0];
  if (!source)
    return (
      <>
        <Head />
        <p role={sources.error ? "alert" : "status"} className={sources.error ? gallery.error : undefined}>
          {sources.error ?? t("skills.list.loading")}
        </p>
      </>
    );
  return (
    <SourcePage
      key={source.id}
      source={source}
      path={params.get("skill")}
      picker={
        all.length > 1 && (
          <select
            className={`nj-field ${lib.pick}`}
            aria-label={t("skills.outside.library")}
            value={source.id}
            onChange={(e) => setParams({ view: "outside", source: e.target.value })}
          >
            {all.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        )
      }
    />
  );
}

function Head({ count }: { count?: number }) {
  const t = useT();
  return (
    <>
      <LibraryHead section={t("skills.kicker")} title={t("skills.title")} count={count} />
      <ViewTabs kind="skill" view="outside" />
    </>
  );
}

/** One library: its list, or one skill of it. The list and its filters stay while a skill is open. */
function SourcePage({ source, path, picker }: { source: SkillSource; path: string | null; picker?: React.ReactNode }) {
  const t = useT();
  const { listing, busy, error, refresh } = useListing(source);
  const local = usePlaybookRead(useCallback(() => api.localSkills(), []));
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState("");
  const mine = local.data?.skills ?? [];
  const skill = path !== null ? listing?.skills.find((s) => s.path === path) : undefined;
  if (path !== null && skill)
    return (
      <Skill
        key={skill.path}
        source={source}
        skill={skill}
        local={local.data ? mine : null}
        localError={local.error}
        reloadLocal={() => void local.reload()}
      />
    );
  return (
    <>
      <Head count={listing?.skills.length} />
      {path !== null && listing && !busy && (
        <p role="alert" className={gallery.error}>
          {t("skills.outside.gone")} <Link to={outsideSkillsPath()}>{t("skills.outside.back", { name: source.name })}</Link>
        </p>
      )}
      <Browse
        {...{ source, listing, busy, error, refresh, picker, search, setSearch, category, setCategory }}
        have={copies(mine, source)}
      />
    </>
  );
}

function useListing(source: SkillSource) {
  const [listing, setListing] = useState<SkillListing | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<Said | null>(null);
  const live = useRef(true);
  const refresh = useCallback(async () => {
    setBusy(true);
    try {
      const next = await api.refreshSkillSource(source.id);
      if (!live.current) return;
      setListing(next.listing);
      setError(null);
    } catch (e) {
      if (live.current) setError(errorSaid(e));
    } finally {
      if (live.current) setBusy(false);
    }
  }, [source.id]);
  useEffect(() => {
    live.current = true;
    void (async () => {
      try {
        const held = (await api.skillSource(source.id)).listing;
        if (!live.current) return;
        setListing(held);
        if (held && !held.stale) {
          setBusy(false);
          return;
        }
      } catch {
        // The read below says what is wrong.
      }
      if (live.current) await refresh();
    })();
    return () => {
      live.current = false;
    };
  }, [source.id, refresh]);
  return { listing, busy, error, refresh };
}

function Browse({
  source,
  listing,
  busy,
  error,
  refresh,
  picker,
  search,
  setSearch,
  category,
  setCategory,
  have,
}: {
  source: SkillSource;
  listing: SkillListing | null;
  busy: boolean;
  error: Said | null;
  refresh: () => Promise<void>;
  picker?: React.ReactNode;
  search: string;
  setSearch: (v: string) => void;
  category: string;
  setCategory: (v: string) => void;
  have: Map<string, string>;
}) {
  const t = useT();
  const brand = useBrand();
  const skills = listing?.skills ?? [];
  const counts = new Map<string, number>();
  for (const s of skills) counts.set(s.category, (counts.get(s.category) ?? 0) + 1);
  const chosen = counts.has(category) ? category : "";
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = skills.filter((s) => {
    const text = `${s.id} ${s.name} ${s.category} ${s.about}`.toLowerCase();
    return (!chosen || s.category === chosen) && words.every((w) => text.includes(w));
  });
  const when = listing ? formatRelative(listing.read_at * 1000) : "";
  return (
    <>
      <p className={lib.intro}>{t("skills.outside.intro", { product: brand.name })}</p>
      <p className={lib.intro}>
        <b>{source.name}</b> · <a href={source.url} target="_blank" rel="noopener noreferrer">{host(source.url)}</a>
      </p>
      <LibraryToolbar
        label={t("skills.outside.search")}
        placeholder={t("skills.outside.searchPlaceholder")}
        search={search}
        onSearch={setSearch}
        count={listing ? t("skills.list.count", { count: shown.length, n: String(shown.length) }) : undefined}
      >
        {picker}
        {listing && (
          <select
            className={`nj-field ${lib.pick}`}
            aria-label={t("skills.outside.category")}
            value={chosen}
            onChange={(e) => setCategory(e.target.value)}
          >
            <option value="">{t("skills.outside.allCategories", { n: String(skills.length) })}</option>
            {[...counts].sort(([a], [b]) => a.localeCompare(b)).map(([name, n]) => (
              <option key={name} value={name}>
                {t("skills.outside.categoryOption", { name, n: String(n) })}
              </option>
            ))}
          </select>
        )}
        <button className={buttons.ghost} disabled={busy} onClick={() => void refresh()}>
          <RefreshCw size={16} aria-hidden />
          {t("skills.outside.refresh")}
        </button>
      </LibraryToolbar>
      {error && !busy && (
        <p role="alert" className={gallery.error}>
          {said(t, error)}
          {listing && ` ${t("skills.outside.oldList", { when })}`}
        </p>
      )}
      <p role="status" className={lib.intro} data-testid="outside-read">
        {busy
          ? t(listing ? "skills.outside.readAgain" : "skills.outside.reading", { name: source.name })
          : listing && !error
            ? t("skills.outside.readFrom", { commit: listing.commit.slice(0, 7), when })
            : ""}
        {!!listing?.more && ` ${t("skills.outside.moreLeft", { n: String(listing.more) })}`}
      </p>
      {listing && !shown.length && (
        <section className={gallery.empty}>
          <p>{t("skills.outside.empty")}</p>
          <button
            className={buttons.ghost}
            onClick={() => {
              setSearch("");
              setCategory("");
            }}
          >
            {t("skills.list.clearFilters")}
          </button>
        </section>
      )}
      {!!shown.length && (
        <LibraryGrid testId="outside-grid" list={`${source.id}\n${chosen}\n${search}`}>
          {shown.map((s) => (
            <Card key={s.path} source={source} skill={s} have={have.has(s.path)} />
          ))}
        </LibraryGrid>
      )}
    </>
  );
}

/** What stands in the way of using it here, shortest first: the card names one thing. */
function hint(t: T, source: SkillSource, s: OutsideSkill): string {
  if (s.refused.length) return t("skills.outside.cardRefused");
  if (usesOwn(s)) return t("skills.outside.cardWrittenFor", { name: source.name });
  if (s.commands.length) return t("skills.outside.cardNeeds", { what: s.commands.slice(0, 3).join(", ") });
  return "";
}

function Card({ source, skill: s, have }: { source: SkillSource; skill: OutsideSkill; have: boolean }) {
  const t = useT();
  const warn = hint(t, source, s);
  return (
    <LibraryCard
      testId={`outside-${s.path}`}
      to={outsideSkillsPath(source.id, s.path)}
      title={s.name}
      kind={s.category}
      badges={have ? <InLibraryMark /> : undefined}
      summary={s.read ? s.about : t("skills.outside.cardUnread")}
      meta={[
        <>
          <Count n={s.files} one={t("skills.card.fileOne")} many={t("skills.card.fileMany")} />
          <Dot />
          <span>{formatBytes(s.bytes)}</span>
          {s.scripts > 0 && (
            <>
              <Dot />
              <b>{t("skills.outside.scripts", { count: s.scripts, n: String(s.scripts) })}</b>
            </>
          )}
        </>,
        ...(warn ? [<span className={lib.over}>{warn}</span>] : []),
      ]}
      provenance={s.read ? s.licence || t("skills.outside.noLicence") : undefined}
    />
  );
}

function Skill({
  source,
  skill: row,
  local,
  localError,
  reloadLocal,
}: {
  source: SkillSource;
  skill: OutsideSkill;
  /** Null until the Library's own list is read: the free ID depends on it. */
  local: LocalSkill[] | null;
  localError: string | null;
  reloadLocal: () => void;
}) {
  const t = useT();
  const product = useBrand().name;
  const read = usePlaybookRead(useCallback(() => api.outsideSkill(source.id, row.path), [source.id, row.path]));
  const [typed, setTyped] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Said | null>(null);
  const [done, setDone] = useState<string | null>(null);
  /** The copy is there, but the server couldn't confirm it reached the disk: why. */
  const [unsure, setUnsure] = useState<string | null>(null);
  /** The text on this page is only ever replaced after an import was refused for being of an older
   *  one, and then the page says so: never while it is being read. */
  const [changed, setChanged] = useState(false);
  const taken = new Set((local ?? []).map((s) => s.id));
  const newId = done ?? typed ?? freeId(row.id, taken, "skill");
  // What the full read says once it is there; until then what the list said.
  const s = read.data ?? row;
  const wrong = done ? "" : !SKILL_LOCAL_ID.test(newId) ? "skills.outside.badId" : taken.has(newId) ? "skills.outside.taken" : "";
  const have = local ? copies(local, source).get(row.path) : undefined;
  const needs = [
    s.commands.length ? t("skills.outside.needs.commands", { names: names(s.commands) }) : "",
    s.env.length ? t("skills.outside.needs.env", { names: names(s.env) }) : "",
    s.accounts.length ? t("skills.outside.needs.accounts", { names: names(s.accounts) }) : "",
    s.requires,
  ].filter(Boolean);
  const own = [
    s.uses.tools.length ? t("skills.outside.own.tools", { names: names(s.uses.tools) }) : "",
    s.toolsets.length ? t("skills.outside.own.toolsets", { names: names(s.toolsets) }) : "",
    s.uses.command ? t("skills.outside.own.command", { command: source.command }) : "",
    s.uses.home ? t("skills.outside.own.home", { name: source.name }) : "",
  ].filter(Boolean);
  const importIt = async () => {
    if (!read.data) return;
    setBusy(true);
    setError(null);
    setChanged(false);
    try {
      const saved = await api.importOutsideSkill(source.id, row.path, read.data.digest, newId);
      setDone(saved.id);
      setUnsure(saved.durable === false ? saved.durable_reason || "" : null);
      reloadLocal();
    } catch (e) {
      if (((e as ApiError).record as { reason?: string } | undefined)?.reason === "changed" && (await read.reload()))
        setChanged(true);
      else setError(errorSaid(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <LibraryDetail
      testId="outside-skill"
      back={{ to: outsideSkillsPath(), label: t("skills.outside.back", { name: source.name }) }}
      kicker={t("skills.kicker")}
      kind={row.category}
      version={s.version || undefined}
      badges={have ? <InLibraryMark /> : undefined}
      title={s.name}
      // On a phone the facts follow the import: where it is from and its licence come first.
      by={`${host(source.url)} · ${s.licence || t("skills.outside.noLicence")}`}
      lead={s.about || undefined}
      facts={
        <>
          <Fact label={t("skills.outside.fact.from")}>
            <a href={source.url} target="_blank" rel="noopener noreferrer">
              {host(source.url)}
            </a>
            <span className={lib.small}>{row.path}</span>
          </Fact>
          {read.data && (
            <Fact label={t("skills.outside.fact.commit")}>
              <code>{read.data.commit.slice(0, 12)}</code>
            </Fact>
          )}
          <Fact label={t("skills.outside.fact.licence")}>{s.licence || t("skills.outside.notStated")}</Fact>
          <Fact label={t("skills.outside.fact.by")}>{s.author || t("skills.outside.notStated")}</Fact>
          {s.platforms.length > 0 && <Fact label={t("skills.outside.fact.platforms")}>{s.platforms.join(", ")}</Fact>}
          {needs.length > 0 && (
            <Fact label={t("skills.outside.fact.needs")}>
              {needs.map((n) => (
                <span key={n} className={lib.small}>
                  {n}
                </span>
              ))}
            </Fact>
          )}
          <Fact label={t("skills.outside.fact.size")}>{formatBytes(s.bytes)}</Fact>
        </>
      }
    >
      {changed && (
        <p role="alert" className={gallery.error}>
          {t("skills.outside.changed")}
        </p>
      )}
      {own.length > 0 && (
        <DetailSection title={t("skills.outside.writtenFor", { name: source.name })} label={t("skills.outside.writtenFor", { name: source.name })}>
          <ul>
            {own.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
          <p>{t("skills.outside.writtenBody")}</p>
        </DetailSection>
      )}
      {read.error && (
        <p role="alert" className={gallery.error}>
          {read.error}{" "}
          <button className={buttons.ghost} disabled={read.loading} onClick={() => void read.reload()}>
            {t("skills.outside.refresh")}
          </button>
        </p>
      )}
      {!read.data && !read.error && <p role="status">{t("skills.outside.loadingSkill")}</p>}
      {s.refused.length > 0 && (
        <DetailSection title={t("skills.outside.refusedTitle")} label={t("skills.outside.refusedTitle")}>
          <ul>
            {s.refused.map((r) => (
              <li key={r}>{r}</li>
            ))}
          </ul>
        </DetailSection>
      )}
      {read.data && (
        <DetailSection title={t("skills.outside.files")} label={t("skills.outside.files")}>
          {read.data.contents.map((f) => (
            <FileRow
              key={f.path}
              name={f.path}
              open={f.path === "SKILL.md"}
              state={
                f.flag === "script"
                  ? t("skills.outside.scriptState", { size: formatBytes(f.bytes ?? 0) })
                  : f.lines
                    ? t("skills.outside.fileState", { lines: f.lines, n: String(f.lines), size: formatBytes(f.bytes ?? 0) })
                    : f.bytes !== null && formatBytes(f.bytes)
              }
            >
              {f.text !== null ? (
                <pre>{f.text}</pre>
              ) : (
                <p>{t(f.flag === "binary" ? "skills.outside.binary" : "skills.outside.notShown")}</p>
              )}
            </FileRow>
          ))}
        </DetailSection>
      )}
      {read.data && !read.data.refused.length && (
        <DetailSection title={t("skills.outside.import")} label={t("skills.outside.import")}>
          <p>{t("skills.outside.saveBody")}</p>
          <div className={gallery.saveRow}>
            <label className={gallery.field}>
              {t("skills.outside.saveAs")}
              <input
                value={newId}
                disabled={busy || !!done || !local}
                aria-invalid={!!wrong}
                aria-describedby={wrong ? "outside-id-why" : undefined}
                onChange={(e) => setTyped(e.target.value)}
              />
            </label>
            {!done && (
              <button className={buttons.primary} disabled={busy || !local || !!wrong} onClick={() => void importIt()}>
                <Download size={16} aria-hidden />
                {t(busy ? "skills.outside.importing" : "skills.outside.import")}
              </button>
            )}
          </div>
          {!local && localError && (
            <p role="alert" className={gallery.error}>
              {localError}{" "}
              <button className={buttons.ghost} onClick={reloadLocal}>
                {t("skills.outside.refresh")}
              </button>
            </p>
          )}
          {wrong && (
            <p id="outside-id-why" className={gallery.why}>
              {t(wrong)}
            </p>
          )}
          {error && (
            <p role="alert" className={gallery.error}>
              {said(t, error)}
            </p>
          )}
          {done && (
            <p role={unsure === null ? "status" : "alert"} className={unsure === null ? gallery.done : `${gallery.notice} ${gallery.warn}`}>
              {unsure === null
                ? t("skills.outside.done", { id: done })
                : t("skills.outside.doneUnsure", { id: done, reason: unsure, product })}{" "}
              <Link to={`${SKILLS_PATH}/${encodeURIComponent(done)}`}>{t("skills.outside.open")}</Link>
            </p>
          )}
        </DetailSection>
      )}
    </LibraryDetail>
  );
}
