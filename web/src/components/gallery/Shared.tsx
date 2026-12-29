import { useEffect, useState, type ReactNode, type RefObject } from "react";
import { Link, useBlocker } from "react-router-dom";
import { ChevronRight, ExternalLink, GalleryHorizontal, GitBranch } from "lucide-react";
import { useBrand } from "../../app/brand";
import { ApiError, api } from "../../lib/api";
import { rich, protect } from "../../lib/i18n/rich";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import { galleryUpdatePath } from "../../lib/routes";
import type {
  GalleryFiles,
  GalleryKind,
  GalleryOperation,
  GalleryOrigin,
  RepoOrigin as RepoOriginT,
} from "../../types/gallery";
import { PlaybookDialog } from "../playbooks/PlaybookDialog";
import buttons from "../ui/actionButton.module.css";
import styles from "./gallery.module.css";
import { updateStatus } from "./galleryRules";
import { galleryWait, useGallery } from "./useGallery";
import {
  localPath,
  errorText,
  finishOperation,
  forgetOperation,
  pendingId,
  pendingLabel,
  usePendingId,
} from "./operations";

export function FileText({
  value,
}: {
  value: GalleryFiles[string] | undefined;
}) {
  const t = useT();
  return (
    <pre>
      {value === undefined
        ? t("gallery.file.absent")
        : typeof value === "string"
          ? value
          : t("gallery.file.binary", { n: String(value.base64.length) })}
    </pre>
  );
}
/** One ruled row per file. The summary's text is the file name alone (plus an optional state), so
 * a name stays findable on its own; the chevron is the only open/closed cue. */
export function FileRow({
  name,
  state,
  open,
  children,
}: {
  name: string;
  state?: ReactNode;
  open?: boolean;
  children: ReactNode;
}) {
  return (
    <details className={styles.file} open={open}>
      <summary>
        <ChevronRight size={16} aria-hidden />
        <span>{name}</span>
        {state && <span className={styles.state}>{state}</span>}
      </summary>
      <div className={styles.fileBody}>{children}</div>
    </details>
  );
}
/** Every digest, sequence, signature, source and history field lives in ONE collapsed disclosure
 *  (#1440). It may hold IDs; it never holds an action the operator needs to recover. */
export function TechnicalDetails({ children }: { children: ReactNode }) {
  const t = useT();
  return (
    <details
      className={`${styles.file} ${styles.evidence}`}
      data-testid="technical-details"
    >
      <summary>
        <ChevronRight size={16} aria-hidden />
        <span>{t("gallery.technicalDetails")}</span>
      </summary>
      <div className={`${styles.fileBody} ${styles.facts}`}>{children}</div>
    </details>
  );
}
/** A label + value row inside Technical details. */
export function Fact({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <div className={styles.fact}>
      <span>{label}</span>
      <div>{children}</div>
    </div>
  );
}
/** Shown on content the app verified against the installed gallery key. */
export function Verified() {
  const t = useT();
  return (
    <span className={styles.verified}>
      <span className="hud-led up" aria-hidden />
      {t("gallery.verified")}
    </span>
  );
}

/** Why a copy's update state is not "available" or "current", in the language shown. */
function originNote(
  t: (id: string) => string,
  state: "unreachable" | "stale" | "withdrawn" | "damaged",
): string {
  switch (state) {
    case "unreachable":
      return t("gallery.origin.unreachable");
    case "stale":
      return t("gallery.origin.stale");
    case "withdrawn":
      return t("gallery.origin.withdrawn");
    case "damaged":
      return t("gallery.origin.damaged");
  }
}

/** A local copy that came from the gallery: one line, an "Update available" badge when — and only
 *  when — `updateStatus` says so, and the evidence folded into Technical details (#1440). */
/** `host/owner/repo` of a repository link, as the import card showed it. */
function repoDisplay(url: string): string {
  try {
    const u = new URL(url);
    return `${u.host}${u.pathname}`.replace(/\/+$/, "").replace(/\.git$/, "");
  } catch {
    return url;
  }
}

/** Where an HQ import says a skill came from (#2145). Display-only and UNVERIFIED: never the
 *  gallery's Verified provenance, no update offer, nothing re-fetched. #2144 moves this line into
 *  the shared detail layout's origin slot. */
export function RepoOrigin({ value }: { value?: RepoOriginT | null }) {
  const t = useT();
  const brand = useBrand();
  if (!value) return null;
  const folder = value.path ? `${value.path}/` : "/";
  return (
    <section className={styles.origin} aria-label={t("gallery.repo.label")} data-testid="repo-origin">
      <p className={styles.originLine}>
        <GitBranch size={14} aria-hidden />
        <span>
          {t("gallery.repo.line", {
            repo: repoDisplay(value.url),
            commit: value.commit.slice(0, 7),
            folder,
          })}
        </span>
      </p>
      <p className={styles.why}>
        {rich(
          t(
            "gallery.repo.copied",
            protect({ url: value.url, commit: value.commit, product: brand.name }),
          ),
          [
            (s) => (
              <a href={value.url} target="_blank" rel="noopener noreferrer">
                {s}
              </a>
            ),
            (s) => <code>{s}</code>,
          ],
        )}
      </p>
    </section>
  );
}

export function Origin({
  value,
  kind,
  id,
  revision,
}: {
  value?: GalleryOrigin | null;
  kind: GalleryKind;
  id: string;
  revision?: string | null;
}) {
  const gallery = useGallery();
  const t = useT();
  if (!value) return null;
  // Only a listing the current check confirmed can say "Update available" (#1440).
  const status = updateStatus(
    value,
    galleryWait(gallery) ? null : gallery.data,
  );
  const damaged = value.state !== "verified";
  const edited = revision !== value.base_revision;
  return (
    <section className={styles.origin} aria-label={t("gallery.origin.label")}>
      <p className={styles.originLine}>
        <GalleryHorizontal size={14} aria-hidden />
        <span>
          {damaged
            ? t("gallery.origin.from")
            : edited
              ? t("gallery.origin.fromEdited", { version: value.version })
              : t("gallery.origin.fromUnchanged", { version: value.version })}
        </span>
        {status?.state === "available" && (
          <span className={styles.badge} data-testid="update-available">
            <span className="hud-led attention" aria-hidden />
            {t("gallery.origin.updateAvailable")}
          </span>
        )}
      </p>
      {status && status.state !== "available" && status.state !== "current" && (
        <p
          className={damaged ? styles.error : styles.why}
          role={damaged ? "alert" : undefined}
        >
          {status.state === "unreachable" && gallery.checking
            ? t("gallery.origin.checking")
            : originNote(t, status.state)}
        </p>
      )}
      {status?.state === "available" && (
        <div className={styles.actions}>
          <Link
            className={buttons.primary}
            to={galleryUpdatePath(kind, status.entry.digest, id)}
          >
            {t("gallery.origin.review", { version: status.entry.content.version })}
          </Link>
        </div>
      )}
      <TechnicalDetails>
        {damaged ? (
          <Fact label={t("gallery.origin.problem")}>
            {value.error ?? t("gallery.origin.historyUnavailable")}
          </Fact>
        ) : (
          <>
            <Fact label={t("gallery.origin.entry")}>
              {value.title ?? value.id} · {value.publisher}
            </Fact>
            {value.source && (
              <Fact label={t("gallery.origin.source")}>
                <a href={value.source} target="_blank" rel="noreferrer">
                  <ExternalLink size={12} aria-hidden /> {value.source}
                </a>
              </Fact>
            )}
            <Fact label={t("gallery.origin.digest")}>
              <code>{value.entry_digest}</code>
            </Fact>
            <Fact label={t("gallery.origin.base")}>
              <code>{value.base_revision}</code>
            </Fact>
          </>
        )}
      </TechnicalDetails>
    </section>
  );
}
export function LeaveGuard({
  dirty,
  released,
}: {
  dirty: boolean;
  /** Set to `true` just before a navigation the page itself starts on success (a saved copy
   *  opening): read when the navigation is attempted, so it holds even before `dirty` re-renders
   *  false (#2144 review). Never set it for a navigation the operator starts. */
  released?: RefObject<boolean>;
}) {
  const t = useT();
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) =>
      dirty &&
      !released?.current &&
      (currentLocation.pathname !== nextLocation.pathname ||
        currentLocation.search !== nextLocation.search),
  );
  useEffect(() => {
    const before = (e: BeforeUnloadEvent) => {
      if (dirty) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", before);
    return () => window.removeEventListener("beforeunload", before);
  }, [dirty]);
  return blocker.state === "blocked" ? (
    <PlaybookDialog
      tag={t("gallery.leave.tag")}
      title={t("gallery.leave.title")}
      confirmLabel={t("gallery.leave.confirm")}
      onCancel={() => blocker.reset()}
      onConfirm={() => blocker.proceed()}
    >
      <p>{t("gallery.leave.body")}</p>
    </PlaybookDialog>
  ) : null;
}
/** The uncertain-operation banner (#1440: never inside Technical details). While an add or update
 *  has no recorded outcome in this browser, every gallery write stays disabled (`beginOperation`
 *  refuses) until Check status settles it or the operator explicitly stops tracking it. */
export function PendingOperation({ children }: { children?: ReactNode }) {
  const t = useT();
  const [id, setId] = usePendingId();
  const [notice, setNotice] = useState<Said>("");
  const [detail, setDetail] = useState<Said>("");
  const [checked, setChecked] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [closing, setClosing] = useState(false);
  const [result, setResult] = useState<GalleryOperation | null>(null);
  if (!id)
    return (
      <>
        {children}
        {result?.state === "complete" && result.result && (
          <p role="status" className={styles.done}>
            {t("gallery.pending.added")}{" "}
            <Link to={localPath(result.result.kind, result.result.id)}>
              {t("gallery.open")}
            </Link>
            {result.result.durable === false
              ? ` ${t("gallery.saveUnconfirmed")}`
              : ""}
          </p>
        )}
      </>
    );
  const label = pendingLabel(id);
  return (
    <section
      className={styles.recovery}
      aria-label={t("gallery.pending.label")}
      data-testid="gallery-pending-operation"
    >
      <h2>
        <span className="hud-led attention" aria-hidden />
        {!label
          ? t("gallery.pending.titleLast")
          : label.update
            ? t("gallery.pending.titleUpdate", { label: label.label })
            : t("gallery.pending.titleAdding", { label: label.label })}
      </h2>
      <p>{t("gallery.pending.checkFirst")}</p>
      {notice && <p role="status">{said(t, notice)}</p>}
      <div className={styles.actions}>
        <button
          className={buttons.primary}
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            try {
              const value = await api.galleryOperation(id);
              setResult(value);
              finishOperation(value);
              setId(pendingId());
              setNotice(
                value.state === "complete"
                  ? ""
                  : keep("gallery.pending.stillUnknown"),
              );
              setDetail(value.message ?? "");
              setChecked(id);
            } catch (error) {
              const missing = error instanceof ApiError && error.status === 404;
              setNotice(
                missing
                  ? keep("gallery.pending.notRecorded")
                  : keep("gallery.pending.checkFailed"),
              );
              setDetail(errorText(error));
              setChecked(missing ? id : null);
            } finally {
              setBusy(false);
            }
          }}
        >
          {t("gallery.pending.checkStatus")}
        </button>
        {checked === id && (
          <button className={buttons.ghost} onClick={() => setClosing(true)}>
            {t("gallery.tryAgain")}
          </button>
        )}
      </div>
      <TechnicalDetails>
        <Fact label={t("gallery.pending.operation")}>
          <code>{id}</code>
        </Fact>
        {detail && <Fact label={t("gallery.serverAnswer")}>{said(t, detail)}</Fact>}
      </TechnicalDetails>
      {closing && (
        <PlaybookDialog
          tag={t("gallery.pending.retryTag")}
          title={t("gallery.pending.retryTitle")}
          confirmLabel={t("gallery.pending.retryConfirm")}
          onCancel={() => setClosing(false)}
          onConfirm={() => {
            forgetOperation(id);
            setClosing(false);
            setId(pendingId());
            setNotice("");
          }}
        >
          <p>{t("gallery.pending.retryBody")}</p>
        </PlaybookDialog>
      )}
    </section>
  );
}
