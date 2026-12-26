/** One artifact's page (#1932 P2, board 3, decision 6): a full page at `/library/artifacts/<id>`, the
 *  stable deep link HQ's answers carry.
 *
 *  **The preview is the hosted page itself in a sandboxed frame.** The frame loads the operator's
 *  stable link (`/artifacts/<id>/`); the server checks the sign-in and redirects to a short-lived
 *  view token, and every hosted response carries `Content-Security-Policy: sandbox` without
 *  `allow-same-origin`. The frame repeats that sandbox on the client — scripts, forms, popups and
 *  downloads, NEVER `allow-same-origin` — and sends no referrer, so agent-written HTML is an opaque
 *  origin that cannot read BattleLab's cookies or any `/api` answer even if a header were lost.
 *
 *  Sharing is the deliberate step of `ShareDialogs.tsx`; revoking ends the link on the next request. */
import { useCallback, useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import {
  ChevronLeft,
  Copy,
  ExternalLink,
  File,
  FileImage,
  Folder,
  Globe,
  Lock,
  MoreHorizontal,
  ShieldCheck,
  Ban,
  Trash2,
} from "lucide-react";

import { serviceOf, useBrand } from "../app/brand";
import { useConfig } from "../app/config";
import { ApiError, api, isApiTunneled } from "../lib/api";
import { protect, rich } from "../lib/i18n/rich";
import { keep, said, type Said } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
import { appUrl } from "../lib/appBase";
import { sessionPathFromKey } from "../lib/format";
import { missionLink } from "../lib/missionLink";
import { ARTIFACTS_PATH, hostedArtifactPath } from "../lib/routes";
import type { Artifact, ArtifactDetail as Detail } from "../types/artifacts";
import { Led } from "../components/hud/Meters";
import { Loader } from "../components/hud/Loader";
import { RowMenu, type RowMenuEntry } from "../components/sidebar/RowMenu";
import { ConfirmDialog } from "../components/templates/ConfirmDialog";
import {
  KindTag,
  LinkFacts,
  VisibilityTag,
} from "../components/artifacts/ArtifactBits";
import {
  PublicOffDialog,
  SharePubliclyDialog,
} from "../components/artifacts/ShareDialogs";
import { TunneledPreview } from "../components/artifacts/TunneledPreview";
import { useArtifactNames } from "../components/artifacts/useArtifactNames";
import { usePeerNames } from "../components/artifacts/usePeerNames";
import {
  copyProvenance,
  isPeerCopyKey,
  noPublicCopy,
} from "../components/artifacts/remoteRepoModel";
import {
  absoluteLink,
  ago,
  breakAtHyphens,
  filesLabel,
  formatSize,
  PREVIEW_SANDBOX,
  publicLinksOff,
  sharesViaRelay,
  revLabel,
} from "../components/artifacts/artifactModel";
import styles from "../components/artifacts/artifacts.module.css";

/** The artifact id shape the server mints (`artifact_store.ID_RE`): checked before any request. */
const ID_RE = /^[1-9][0-9]{3}(?:-[1-9][0-9]{3}){3}$/;
const FILES_SHOWN = 6;

const when = (epoch: number) =>
  new Date(epoch * 1000).toLocaleString(undefined, {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
const message = (e: unknown): Said =>
  e instanceof Error ? e.message : keep("artifacts.failed");

type Dialog =
  | { kind: "share"; returnTo: HTMLElement | null }
  | { kind: "off"; reason?: string; returnTo: HTMLElement | null }
  | { kind: "revoke"; returnTo: HTMLElement | null }
  | { kind: "delete"; returnTo: HTMLElement | null };

export default function ArtifactDetail() {
  const t = useT();
  const brand = useBrand();
  const { artifactId = "" } = useParams();
  const navigate = useNavigate();
  const config = useConfig();
  const valid = ID_RE.test(artifactId);
  const [a, setA] = useState<Detail | null>(null);
  const [missing, setMissing] = useState(!valid);
  const [error, setError] = useState<Said>("");
  const [status, setStatus] = useState<Said>("");
  const [pinned, setPinned] = useState<number | null>(null);
  const [allFiles, setAllFiles] = useState(false);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [busy, setBusy] = useState(false);
  // A copy from a peer's repository (#2347 P2) has no session to name: its key is `peer:<id>`.
  const names = useArtifactNames(
    a && !a.provenance && !isPeerCopyKey(a.origin.session_key) ? [a.origin.session_key] : [],
  );
  const peerName = usePeerNames(!!a?.provenance);

  const load = useCallback(() => {
    if (!valid) return Promise.resolve();
    return api.artifact(artifactId).then(
      (next) => {
        setA(next);
        setError("");
      },
      (e: unknown) => {
        if (e instanceof ApiError && e.status === 404) setMissing(true);
        else setError(message(e));
      },
    );
  }, [artifactId, valid]);
  useEffect(() => {
    load().catch(() => {});
  }, [load]);

  if (missing)
    return (
      <div className={styles.page} data-testid="artifact-missing">
        <div className={styles.wrap}>
          <Link className={styles.back} to={ARTIFACTS_PATH}>
            <ChevronLeft size={14} aria-hidden="true" />
            {t("artifacts.page.title")}
          </Link>
          <h1 className={styles.h2}>{t("artifacts.detail.missingTitle")}</h1>
          <p className={styles.note}>{t("artifacts.detail.missingNote")}</p>
        </div>
      </div>
    );
  if (!a)
    return (
      <div className={styles.page}>
        {error ? (
          <p className={styles.error} role="alert">
            {said(t, error)}
          </p>
        ) : (
          <Loader kind="acquire" label={t("artifacts.detail.acquiring")} />
        )}
      </div>
    );

  const latest = a.revisions[0];
  const files = latest?.files ?? a.files?.length ?? 0;
  const bytes = latest?.bytes ?? 0;
  const origin = window.location.origin;
  const privateLink = absoluteLink(a.url, origin);
  const shown = pinned ?? null;
  const previewPath = hostedArtifactPath(a.id, shown ?? undefined);
  // Through the relay (#2508) a URL on this page's host never reaches the box: the address shown
  // and copied is the operator's link, and the preview comes over `/api` (`TunneledPreview`).
  const tunneled = isApiTunneled();
  const previewLink = tunneled
    ? privateLink
    : absoluteLink(previewPath, origin);
  const offHere = publicLinksOff(config?.auth_mode, config?.artifact_relay);
  const viaRelay = sharesViaRelay(config?.auth_mode, config?.artifact_relay);
  const sessionPath = sessionPathFromKey(a.origin.session_key);
  const sessionTitle = names.session(a.origin.session_key);
  const projectName = names.project(a.origin.project_id);
  const missionTitle = names.mission(a.origin.mission_id);
  const firstRev = a.revisions[a.revisions.length - 1];

  const merge = (next: Artifact) =>
    setA((cur) =>
      cur
        ? { ...cur, ...next, files: cur.files, revisions: cur.revisions }
        : cur,
    );
  /** `done`: what the status line says once the text is on the clipboard. */
  const copy = async (text: string, done: Said) => {
    try {
      await navigator.clipboard.writeText(text);
      setStatus(done);
    } catch {
      setStatus(keep("artifacts.status.copyFailedSelect"));
    }
  };
  const bold = (s: string) => <b>{s}</b>;
  const mono = (s: string) => <span className={styles.mono}>{s}</span>;
  const copiedPrivate = keep("artifacts.status.copiedPrivate");
  const copiedPublic = keep("artifacts.status.copiedPublic");
  const openShare = (returnTo: HTMLElement | null) =>
    setDialog(
      offHere ? { kind: "off", returnTo } : { kind: "share", returnTo },
    );

  const act = async () => {
    if (!dialog || busy) return;
    setBusy(true);
    try {
      if (dialog.kind === "revoke") {
        merge(await api.revokeArtifact(a.id));
        setStatus(keep("artifacts.status.ended"));
        setDialog(null);
      } else if (dialog.kind === "delete") {
        await api.deleteArtifact(a.id);
        navigate(ARTIFACTS_PATH, { replace: true });
      }
    } catch (e) {
      setStatus(message(e));
      setDialog(null);
    } finally {
      setBusy(false);
    }
  };

  const menu: RowMenuEntry[] = [
    {
      key: "copy-private",
      label: t("artifacts.detail.copyPrivate"),
      icon: <Copy size={15} />,
      onSelect: () => void copy(privateLink, copiedPrivate),
    },
    ...(a.visibility === "public"
      ? [
          {
            key: "revoke",
            label: t("artifacts.menu.revoke"),
            icon: <Ban size={15} />,
            danger: true,
            onSelect: () =>
              setDialog({
                kind: "revoke",
                returnTo: document.activeElement as HTMLElement | null,
              }),
          },
        ]
      : []),
    {
      key: "delete",
      label: t("artifacts.menu.delete"),
      icon: <Trash2 size={15} />,
      danger: true,
      onSelect: () =>
        setDialog({
          kind: "delete",
          returnTo: document.activeElement as HTMLElement | null,
        }),
    },
  ];
  const fileRows = a.files ?? [];

  return (
    <div className={styles.page} data-testid="artifact-detail">
      <div className={styles.wrap}>
        <div className={styles.dtop}>
          <div className={styles.dtitle}>
            <Link className={styles.back} to={ARTIFACTS_PATH}>
              <ChevronLeft size={14} aria-hidden="true" />
              {t("artifacts.page.title")}
            </Link>
            <div className={styles.tagRow}>
              <KindTag kind={a.kind} entry={a.entry} />
              <VisibilityTag visibility={a.visibility} />
              <span className={styles.meta}>
                <b>{revLabel(a.revision)}</b>
                <span className={styles.dot}>
                  {t("artifacts.detail.latestAgo", { when: ago(a.updated_at) })}
                </span>
                <span className={styles.dot}>
                  {filesLabel(files)} · {formatSize(bytes)}
                </span>
              </span>
            </div>
            <h1 className={styles.h2}>{a.title}</h1>
            <p className={styles.whyLine}>
              {a.why}{" "}
              <span className={styles.agentFlag}>
                {a.provenance
                  ? t("artifacts.detail.writtenOnHost")
                  : t("artifacts.detail.writtenByAgent")}
              </span>
            </p>
          </div>
          <div className={styles.dacts}>
            {!tunneled && (
              <a
                className={styles.ghost}
                href={appUrl(hostedArtifactPath(a.id))}
                target="_blank"
                rel="noopener noreferrer"
              >
                <ExternalLink size={14} aria-hidden="true" />
                {t("artifacts.open")}
              </a>
            )}
            {a.provenance ? null : a.visibility === "public" && a.public_url ? (
              <button
                type="button"
                className={styles.ghost}
                onClick={() =>
                  void copy(absoluteLink(a.public_url!, origin), copiedPublic)
                }
              >
                <Copy size={14} aria-hidden="true" />
                {t("artifacts.detail.copyPublic")}
              </button>
            ) : (
              <button
                type="button"
                className={offHere ? styles.ghost : styles.primary}
                onClick={(e) => openShare(e.currentTarget)}
                data-testid="artifact-share"
              >
                <Globe size={14} aria-hidden="true" />
                {t("artifacts.detail.share")}
              </button>
            )}
            <RowMenu
              items={menu}
              title={a.title}
              sheetTitle={t("artifacts.menu.sheet")}
              triggerLabel={t("artifacts.detail.more")}
              triggerIcon={<MoreHorizontal size={16} aria-hidden="true" />}
              triggerClassName={styles.iconBtn}
            />
          </div>
        </div>

        <div className={styles.detail}>
          <section className={styles.browser} aria-label={t("artifacts.detail.preview")}>
            <div className={styles.bbar}>
              <div className={styles.addr} title={previewLink}>
                <Lock size={12} aria-hidden="true" />
                <span>{previewLink}</span>
              </div>
              <button
                type="button"
                className={styles.rowIcon}
                aria-label={t("artifacts.detail.copyThis")}
                onClick={() => void copy(previewLink, keep("artifacts.status.copiedLink"))}
              >
                <Copy size={14} aria-hidden="true" />
              </button>
              {!tunneled && (
                <a
                  className={styles.rowIcon}
                  href={appUrl(previewPath)}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={t("artifacts.detail.openTab")}
                >
                  <ExternalLink size={14} aria-hidden="true" />
                </a>
              )}
            </div>
            {tunneled && (
              <p className={styles.relayHint} data-testid="artifact-relay-hint">
                {rich(
                  a.provenance
                    ? t("artifacts.detail.relayHintCopy")
                    : t("artifacts.detail.relayHint"),
                  [bold, bold],
                )}
              </p>
            )}
            <div className={styles.bstrip}>
              <span>
                <ShieldCheck size={12} aria-hidden="true" />
                {rich(t("artifacts.detail.sandboxed", protect({ product: brand.name })), [bold])}
              </span>
              <span>
                {t("artifacts.detail.showing")}{" "}
                <b>
                  {shown ? (
                    <span className={styles.rlabel}>{revLabel(shown)}</span>
                  ) : (
                    <>
                      {t("artifacts.detail.showingLatest")} (
                      <span className={styles.rlabel}>
                        {revLabel(a.revision)}
                      </span>
                      )
                    </>
                  )}
                </b>
              </span>
              {a.entry && <span>/{a.entry}</span>}
            </div>
            {tunneled ? (
              <TunneledPreview id={a.id} revision={shown} title={a.title} />
            ) : (
              <iframe
                key={previewPath}
                className={styles.frame}
                src={appUrl(previewPath)}
                title={t("artifacts.preview.title", { title: a.title })}
                sandbox={PREVIEW_SANDBOX}
                referrerPolicy="no-referrer"
                data-testid="artifact-preview"
              />
            )}
          </section>

          <div className={styles.side}>
            <section
              className={`${styles.section} ${styles.shareSection}`}
              aria-label={t("artifacts.sharing.title")}
              data-testid="artifact-sharing"
            >
              <h2 className={styles.secHead}>
                {t("artifacts.sharing.title")}
                {a.relay_uncertain ? (
                  <span>{t("artifacts.sharing.unconfirmed")}</span>
                ) : a.visibility === "public" ? (
                  <span className={styles.live}>
                    <Led tone="up" />
                    {t("artifacts.sharing.live")}
                  </span>
                ) : (
                  <span>{t("artifacts.sharing.private")}</span>
                )}
              </h2>
              {a.relay_uncertain ? (
                <div data-testid="artifact-relay-uncertain">
                  <p className={styles.note}>{t("artifacts.sharing.uncertain", { relay: serviceOf(brand, "relay") })}</p>
                  <button
                    type="button"
                    className={styles.dangerBtn}
                    onClick={(e) =>
                      setDialog({ kind: "revoke", returnTo: e.currentTarget })
                    }
                    data-testid="artifact-revoke"
                  >
                    <Ban size={14} aria-hidden="true" />
                    {t("artifacts.sharing.revokeCopy")}
                  </button>
                </div>
              ) : a.visibility === "public" && a.public_url ? (
                <>
                  <div className={styles.linkRow}>
                    <span
                      className={styles.linkField}
                      data-testid="artifact-public-url"
                    >
                      {absoluteLink(a.public_url, origin)}
                    </span>
                    <button
                      type="button"
                      className={styles.ghost}
                      onClick={() =>
                        void copy(
                          absoluteLink(a.public_url!, origin),
                          copiedPublic,
                        )
                      }
                    >
                      <Copy size={14} aria-hidden="true" />
                      {t("artifacts.sharing.copy")}
                    </button>
                  </div>
                  <LinkFacts artifact={a} />
                  <p className={styles.note}>
                    {a.public_since
                      ? `${t("artifacts.sharing.since", { when: when(a.public_since) })} `
                      : ""}
                    {a.public_has_password
                      ? t("artifacts.sharing.anyoneWithPassword")
                      : t("artifacts.sharing.anyone")}{" "}
                    {t("artifacts.sharing.latest")}
                    {a.public_has_password ||
                    a.public_expires_at ||
                    a.public_header === false
                      ? ` ${t("artifacts.sharing.toChange")}`
                      : ""}
                  </p>
                  <div>
                    <button
                      type="button"
                      className={styles.dangerBtn}
                      onClick={(e) =>
                        setDialog({ kind: "revoke", returnTo: e.currentTarget })
                      }
                      data-testid="artifact-revoke"
                    >
                      <Ban size={14} aria-hidden="true" />
                      {t("artifacts.menu.revoke")}
                    </button>
                  </div>
                  <p className={styles.note}>{t("artifacts.confirm.revokeBody")}</p>
                </>
              ) : (
                <>
                  <div className={styles.linkRow}>
                    <span className={styles.linkField}>
                      {breakAtHyphens(privateLink)}
                    </span>
                    <button
                      type="button"
                      className={styles.ghost}
                      onClick={() => void copy(privateLink, copiedPrivate)}
                    >
                      <Copy size={14} aria-hidden="true" />
                      {t("artifacts.sharing.copy")}
                    </button>
                  </div>
                  {a.public_expired && (
                    <div data-testid="artifact-link-expired">
                      <LinkFacts artifact={a} />
                      <p className={styles.note}>{t("artifacts.sharing.expired")}</p>
                    </div>
                  )}
                  {a.provenance ? (
                    <div className={styles.offBox} data-testid="artifact-copy-no-share">
                      <Ban size={14} aria-hidden="true" />
                      <p>{noPublicCopy(brand.name)}</p>
                    </div>
                  ) : offHere ? (
                    <div className={styles.offBox}>
                      <Ban size={14} aria-hidden="true" />
                      <p>
                        {rich(
                          t("artifacts.sharing.offHere", protect({ product: brand.name })),
                          [bold],
                        )}
                      </p>
                    </div>
                  ) : (
                    <p className={styles.note}>{t("artifacts.sharing.onlyYou")}</p>
                  )}
                </>
              )}
            </section>

            <section className={styles.section} aria-label={t("artifacts.revisions.title")}>
              <h2 className={styles.secHead}>
                {t("artifacts.revisions.title")}
                <span>{t("artifacts.revisions.sameLink", { n: String(a.revisions.length) })}</span>
              </h2>
              <ul className={styles.revs}>
                {a.revisions.map((r, i) => (
                  <li
                    key={r.n}
                    className={`${styles.rev} ${i === 0 ? styles.revLatest : ""}`}
                  >
                    <b>{revLabel(r.n)}</b>
                    <span className={styles.revMeta}>
                      {ago(r.created_at)} · {formatSize(r.bytes)} ·{" "}
                      {filesLabel(r.files)}
                    </span>
                    {i === 0 ? (
                      shown === null ? (
                        <span className={styles.latest}>{t("artifacts.revisions.latest")}</span>
                      ) : (
                        <button
                          type="button"
                          className={styles.pin}
                          onClick={() => setPinned(null)}
                        >
                          {t("artifacts.revisions.latest")}
                        </button>
                      )
                    ) : (
                      <button
                        type="button"
                        className={styles.pin}
                        aria-pressed={shown === r.n}
                        aria-label={t("artifacts.revisions.show", { rev: revLabel(r.n) })}
                        onClick={() => setPinned(r.n)}
                      >
                        @{r.n}
                      </button>
                    )}
                  </li>
                ))}
              </ul>
              <p className={styles.note}>
                {rich(
                  t(
                    "artifacts.revisions.note",
                    protect({ stable: "/artifacts/<id>/", pinned: "<id>@<n>" }),
                  ),
                  [mono, mono],
                )}
              </p>
            </section>

            <section className={styles.section} aria-label={t("artifacts.origin.title")}>
              <h2 className={styles.secHead}>{t("artifacts.origin.title")}</h2>
              {a.provenance ? (
                <dl className={styles.kv} data-testid="artifact-copy-provenance">
                  {(() => {
                    const p = a.provenance;
                    const lines = copyProvenance(p, peerName(p.peer_id));
                    return (
                      <>
                        <dt>{t("artifacts.origin.copy")}</dt>
                        <dd className={styles.copyFrom}>{lines.title}</dd>
                        <dt>{t("artifacts.origin.host")}</dt>
                        <dd className={styles.mono}>{lines.sub}</dd>
                        <dt>{t("artifacts.origin.copied")}</dt>
                        <dd className={styles.mono}>{when(a.created_at)}</dd>
                      </>
                    );
                  })()}
                </dl>
              ) : (
              <dl className={styles.kv}>
                <dt>{t("artifacts.origin.session")}</dt>
                <dd className={styles.provTop}>
                  <span className={styles.eng}>{a.origin.engine}</span>
                  {sessionPath ? (
                    <Link
                      className={`${styles.link} ${styles.ell}`}
                      to={sessionPath}
                    >
                      {sessionTitle ?? a.origin.session_key}
                    </Link>
                  ) : (
                    <span className={styles.ell}>{a.origin.session_key}</span>
                  )}
                </dd>
                {a.origin.project_id && (
                  <>
                    <dt>{t("artifacts.origin.project")}</dt>
                    <dd className={styles.provSub}>
                      <Folder size={12} aria-hidden="true" />
                      {projectName ?? a.origin.project_id}
                    </dd>
                  </>
                )}
                <dt>{t("artifacts.origin.folder")}</dt>
                <dd className={styles.mono}>{a.origin.cwd}</dd>
                {a.origin.mission_id && (
                  <>
                    <dt>{t("artifacts.origin.mission")}</dt>
                    <dd>
                      <Link
                        className={styles.link}
                        to={missionLink(a.origin.mission_id)}
                      >
                        {missionTitle ?? a.origin.mission_id}
                      </Link>
                    </dd>
                  </>
                )}
                <dt>{t("artifacts.origin.published")}</dt>
                <dd className={styles.mono}>
                  {when(a.updated_at)}
                  {firstRev && a.revisions.length > 1
                    ? ` (${revLabel(firstRev.n)} ${when(firstRev.created_at)})`
                    : ""}
                </dd>
              </dl>
              )}
            </section>

            {fileRows.length > 0 && (
              <section className={styles.section} aria-label={t("artifacts.files.title")}>
                <h2 className={styles.secHead}>
                  {t("artifacts.files.title")}
                  <span>
                    {fileRows.length} · {formatSize(bytes)}
                  </span>
                </h2>
                <ul className={styles.files}>
                  {(allFiles ? fileRows : fileRows.slice(0, FILES_SHOWN)).map(
                    (f) => (
                      <li key={f.path} className={styles.file}>
                        {f.type?.startsWith("image/") ? (
                          <FileImage size={14} aria-hidden="true" />
                        ) : (
                          <File size={14} aria-hidden="true" />
                        )}
                        <span className={styles.ell} title={f.path}>
                          {f.path}
                        </span>
                        <span className={styles.fs}>{formatSize(f.size)}</span>
                      </li>
                    ),
                  )}
                </ul>
                {fileRows.length > FILES_SHOWN && (
                  <button
                    type="button"
                    className={styles.textBtn}
                    onClick={() => setAllFiles((v) => !v)}
                  >
                    {allFiles
                      ? t("artifacts.files.fewer")
                      : t("artifacts.files.all", { n: String(fileRows.length) })}
                  </button>
                )}
              </section>
            )}
          </div>
        </div>
        <p className={styles.status} role="status">
          {said(t, status)}
        </p>
      </div>

      {dialog?.kind === "share" && (
        <SharePubliclyDialog
          artifact={a}
          viaRelay={viaRelay}
          files={files}
          bytes={bytes}
          returnFocusTo={dialog.returnTo}
          onCancel={() => setDialog(null)}
          onShared={(next) => {
            merge(next);
            setDialog(null);
            setStatus(keep("artifacts.status.shared"));
          }}
          onPublicOff={(reason) =>
            setDialog({ kind: "off", reason, returnTo: dialog.returnTo })
          }
        />
      )}
      {dialog?.kind === "off" && (
        <PublicOffDialog
          artifact={a}
          reason={dialog.reason}
          returnFocusTo={dialog.returnTo}
          onClose={() => setDialog(null)}
        />
      )}
      {(dialog?.kind === "revoke" || dialog?.kind === "delete") && (
        <ConfirmDialog
          tag={
            dialog.kind === "revoke" ? t("artifacts.menu.revoke") : t("artifacts.confirm.deleteTag")
          }
          title={
            dialog.kind === "revoke"
              ? t("artifacts.confirm.revokeTitle", { title: a.title })
              : t("artifacts.confirm.deleteTitle", { title: a.title })
          }
          confirmLabel={
            dialog.kind === "revoke" ? t("artifacts.confirm.revoke") : t("artifacts.confirm.delete")
          }
          danger={dialog.kind === "delete"}
          busy={busy}
          onCancel={() => setDialog(null)}
          onConfirm={() => void act()}
          returnFocusTo={dialog.returnTo}
          fallbackFocusSelector="[data-testid='artifact-detail'] h1"
          markers={{
            confirm: { "data-testid": `artifact-${dialog.kind}-confirm` },
          }}
        >
          <p className={styles.note}>
            {dialog.kind === "revoke"
              ? t("artifacts.confirm.revokeBody")
              : t("artifacts.confirm.deleteBodyDetail")}
          </p>
        </ConfirmDialog>
      )}
    </div>
  );
}
