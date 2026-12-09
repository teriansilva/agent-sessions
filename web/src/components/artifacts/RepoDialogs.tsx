/** The repository dialogs (#2347 P1, P3): New repository, "Add an artifact…" on a repository's
 *  page, and "Add one of my artifacts…" on a repository a paired instance lets this one add to.
 *  All are the artifacts dialog chrome (`ArtifactDialog`: modal, focus contained and returned, a
 *  bottom sheet at ≤800px). A refusal shows the server's own words and keeps the dialog open. */
import { useEffect, useId, useMemo, useState, type FormEvent } from "react";
import { Search } from "lucide-react";

import { ApiError, api } from "../../lib/api";
import type {
  Artifact,
  ArtifactRepo,
  ArtifactRepoItem,
} from "../../types/artifacts";
import type { RemoteRepoDetail, RepoOffer } from "../../types/remoteRepos";
import { ArtifactDialog } from "./ArtifactDialog";
import { KindTag } from "./ArtifactBits";
import { formatSize, revLabel } from "./artifactModel";
import { REPO_NAME_HINT } from "./repoModel";
import { isOfferable } from "./remoteRepoModel";
import styles from "./artifacts.module.css";

const message = (e: unknown) =>
  e instanceof ApiError || e instanceof Error
    ? e.message
    : "The request failed. Try again.";

export function NewRepoDialog({
  onClose,
  onCreated,
  returnFocusTo,
}: {
  onClose: () => void;
  onCreated: (repo: ArtifactRepo) => void;
  returnFocusTo?: HTMLElement | null;
}) {
  const formId = useId();
  const hintId = useId();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || !name.trim()) return;
    setBusy(true);
    setError("");
    try {
      onCreated(await api.createArtifactRepo(name.trim(), description.trim()));
    } catch (err) {
      setError(message(err));
      setBusy(false);
    }
  };
  return (
    <ArtifactDialog
      tag="New repository"
      title="A named collection of artifacts, hosted on this BattleLab"
      onClose={onClose}
      returnFocusTo={returnFocusTo}
      testId="repo-new-dialog"
      actions={
        <>
          <button type="button" className={styles.ghost} onClick={onClose}>
            Cancel
          </button>
          <button
            type="submit"
            form={formId}
            className={styles.primary}
            disabled={busy || !name.trim()}
          >
            {busy ? "Creating…" : "Create repository"}
          </button>
        </>
      }
    >
      <form id={formId} className={styles.repoForm} onSubmit={(e) => void submit(e)}>
        <label className={styles.fieldLbl}>
          Name
          <input
            className={styles.optInput}
            value={name}
            maxLength={64}
            autoComplete="off"
            spellCheck={false}
            aria-describedby={hintId}
            onChange={(e) => setName(e.target.value)}
            placeholder="design-assets"
          />
        </label>
        <p id={hintId} className={styles.note}>
          {REPO_NAME_HINT}
        </p>
        <label className={styles.fieldLbl}>
          Description (optional)
          <input
            className={styles.optInput}
            value={description}
            maxLength={300}
            onChange={(e) => setDescription(e.target.value)}
          />
        </label>
        <p className={styles.note}>
          Adding an artifact copies no bytes: the repository keeps that revision even after the
          artifact itself is deleted. It holds up to 2 GB.
        </p>
        {error && (
          <p className={styles.error} role="alert">
            {error}
          </p>
        )}
      </form>
    </ArtifactDialog>
  );
}

/** The operator's artifacts, searched by the server as they type (250 ms settle). */
function useArtifactSearch() {
  const [q, setQ] = useState("");
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<Artifact[] | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    const t = window.setTimeout(() => setQuery(q.trim()), 250);
    return () => window.clearTimeout(t);
  }, [q]);
  useEffect(() => {
    const ctl = new AbortController();
    api
      .artifacts(query ? { q: query } : {}, ctl.signal)
      .then((page) => setFound(page.items))
      .catch((e: unknown) => {
        if (!ctl.signal.aborted) setError(message(e));
      });
    return () => ctl.abort();
  }, [query]);
  return { q, setQ, query, found, error };
}

/** The search box and the radio list of artifacts both repository dialogs pick from. */
function ArtifactPicker({
  search,
  shown,
  pick,
  onPick,
  label,
  emptyNote,
  testId,
}: {
  search: ReturnType<typeof useArtifactSearch>;
  /** The artifacts the list offers (the search's, possibly narrowed). */
  shown: Artifact[] | null;
  pick: string;
  onPick: (id: string) => void;
  label: string;
  emptyNote: string;
  testId: string;
}) {
  const groupName = useId();
  return (
    <>
      <label className={styles.search}>
        <Search size={14} className={styles.searchIcon} aria-hidden="true" />
        <input
          className="nj-field"
          type="search"
          placeholder="Search your artifacts…"
          aria-label="Search your artifacts"
          value={search.q}
          onChange={(e) => search.setQ(e.target.value)}
        />
      </label>
      <div className={styles.pickList} role="radiogroup" aria-label={label} data-testid={testId}>
        {shown === null && !search.error ? (
          <p className={styles.note}>Reading your artifacts…</p>
        ) : shown && shown.length === 0 ? (
          <p className={styles.note}>{search.query ? "No artifact matches." : emptyNote}</p>
        ) : (
          (shown ?? []).map((a) => (
            <label key={a.id} className={styles.pickRow} data-pick={a.id}>
              <input
                type="radio"
                name={groupName}
                checked={pick === a.id}
                onChange={() => onPick(a.id)}
              />
              <KindTag kind={a.kind} entry={a.entry} />
              <span className={styles.pickTitle}>{a.title}</span>
              <span className={styles.pickMeta}>
                {revLabel(a.revision)} · {formatSize(a.bytes)}
              </span>
            </label>
          ))
        )}
      </div>
    </>
  );
}

/** "Add as": a new item, or a new revision of an item of the chosen artifact's kind (an item
 *  keeps its kind). */
function AddAsSelect({
  value,
  onChange,
  targets,
}: {
  value: string;
  onChange: (id: string) => void;
  targets: { id: string; title: string; revision: number }[];
}) {
  return (
    <label className={styles.fieldLbl}>
      Add as
      <select
        className={`nj-field ${styles.select} ${styles.optInput}`}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      >
        <option value="">A new item</option>
        {targets.map((i) => (
          <option key={i.id} value={i.id}>
            A new revision of “{i.title}” ({revLabel(i.revision)})
          </option>
        ))}
      </select>
    </label>
  );
}

/** Pick one of the operator's artifacts (the server searches), and add its latest revision as a
 *  new item or as a new revision of an item already in the repository. */
export function AddArtifactDialog({
  repo,
  items,
  onClose,
  onAdded,
  returnFocusTo,
}: {
  repo: ArtifactRepo;
  items: ArtifactRepoItem[];
  onClose: () => void;
  onAdded: (item: ArtifactRepoItem) => void;
  returnFocusTo?: HTMLElement | null;
}) {
  const search = useArtifactSearch();
  const { found } = search;
  const [pick, setPick] = useState("");
  const [target, setTarget] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState("");
  const error = failed || search.error;

  const chosen = useMemo(
    () => found?.find((a) => a.id === pick) ?? null,
    [found, pick],
  );
  // A new revision keeps its item's kind: only items of the chosen artifact's kind are offered.
  const targets = useMemo(
    () => (chosen ? items.filter((i) => i.kind === chosen.kind) : []),
    [chosen, items],
  );
  // A target the newly chosen artifact cannot revise (another kind) reads as "a new item".
  const into = targets.some((i) => i.id === target) ? target : "";

  const add = async () => {
    if (!chosen || busy) return;
    setBusy(true);
    setFailed("");
    try {
      onAdded(await api.addToArtifactRepo(repo.id, chosen.id, into || undefined));
    } catch (e) {
      setFailed(message(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <ArtifactDialog
      tag="Add an artifact"
      value={repo.name}
      title={`Add one of your artifacts to “${repo.name}”`}
      onClose={onClose}
      returnFocusTo={returnFocusTo}
      testId="repo-add-dialog"
      actions={
        <>
          <button type="button" className={styles.ghost} onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className={styles.primary}
            disabled={!chosen || busy}
            onClick={() => void add()}
          >
            {busy ? "Adding…" : "Add to repository"}
          </button>
        </>
      }
    >
      <ArtifactPicker
        search={search}
        shown={found}
        pick={pick}
        onPick={setPick}
        label="Artifact to add"
        emptyNote="You have no artifacts yet."
        testId="repo-add-list"
      />
      {chosen && <AddAsSelect value={into} onChange={setTarget} targets={targets} />}
      <p className={styles.note}>
        Its latest revision is added; no bytes are copied.
      </p>
      {error && (
        <p className={styles.error} role="alert">
          {error}
        </p>
      )}
    </ArtifactDialog>
  );
}

/** "Add one of my artifacts…" on a repository a paired instance gives this BattleLab Contribute
 *  access to (#2347 P3, mockup frame 4): pick one of THIS BattleLab's own artifacts (never a copy
 *  from another instance's repository: BattleLab does not pass copies on) and offer its latest
 *  revision as a new item, or as a new revision of an item of the same kind. The host fetches the
 *  files and checks them before it stores anything; the page then shows the offer's progress. */
export function OfferArtifactDialog({
  repo,
  onClose,
  onOffered,
  returnFocusTo,
}: {
  repo: RemoteRepoDetail;
  onClose: () => void;
  onOffered: (offer: RepoOffer) => void;
  returnFocusTo?: HTMLElement | null;
}) {
  const search = useArtifactSearch();
  const { found } = search;
  const mine = useMemo(() => (found ? found.filter(isOfferable) : null), [found]);
  const [pick, setPick] = useState("");
  const [target, setTarget] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState("");
  const error = failed || search.error;

  const chosen = useMemo(() => mine?.find((a) => a.id === pick) ?? null, [mine, pick]);
  const targets = useMemo(
    () =>
      chosen
        ? repo.items
            .filter((i) => i.kind === chosen.kind)
            .map((i) => ({ id: i.item_id, title: i.title, revision: i.revision }))
        : [],
    [chosen, repo.items],
  );
  const into = targets.some((i) => i.id === target) ? target : "";
  const host = repo.peer_name || "the host";

  const offer = async () => {
    if (!chosen || busy) return;
    setBusy(true);
    setFailed("");
    try {
      const { offer: made } = await api.offerToRemoteRepo(
        repo.peer_id,
        repo.repo_id,
        chosen.id,
        into || undefined,
      );
      onOffered(made);
    } catch (e) {
      setFailed(message(e));
      setBusy(false);
    }
  };

  return (
    <ArtifactDialog
      tag="Add an artifact"
      value={repo.name}
      title={`Add one of your artifacts to “${repo.name}” on ${host}`}
      onClose={onClose}
      returnFocusTo={returnFocusTo}
      testId="repo-offer-dialog"
      actions={
        <>
          <button type="button" className={styles.ghost} onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className={styles.primary}
            disabled={!chosen || busy}
            onClick={() => void offer()}
          >
            {busy ? "Sending…" : "Add to repository"}
          </button>
        </>
      }
    >
      <ArtifactPicker
        search={search}
        shown={mine}
        pick={pick}
        onPick={setPick}
        label="Artifact to add"
        emptyNote="You have no artifacts of your own yet. Copies from another instance's repository can't be added."
        testId="repo-offer-list"
      />
      {chosen && <AddAsSelect value={into} onChange={setTarget} targets={targets} />}
      <p className={styles.note}>
        Its latest revision is offered. {host} fetches the files from this BattleLab and checks
        them before it stores anything, so keep this BattleLab connected until it is added. Copies
        from another instance's repository are not listed: BattleLab doesn't pass copies on.
      </p>
      {error && (
        <p className={styles.error} role="alert">
          {error}
        </p>
      )}
    </ArtifactDialog>
  );
}
