import { FileRow, Origin } from "../gallery/Shared";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import ReactMarkdown from "react-markdown";
import { ApiError, api } from "../../lib/api";
import {
  PLAYBOOKS_PATH,
  playbookPath,
  playbookEditPath,
} from "../../lib/routes";
import type {
  PlaybookDetail,
  PlaybookWriteResult,
} from "../../types/playbooks";
import { PlaybookDialog } from "./PlaybookDialog";
import { playbookProvenance, playbookSource } from "./playbookSource";
import { ArrowLeft, Copy, Pencil, Share2, Star, Trash2 } from "lucide-react";
import { LibraryShareDialog } from "../librarySharing/lazySheets";
import { MirrorNote } from "../librarySharing/MirrorNote";
import { mirrorOf, useLibraryShared } from "../librarySharing/useLibraryShared";
import type { RowMenuEntry } from "../sidebar/RowMenu";
import { DefaultMark, type LibrarySource } from "../library/LibraryCard";
import {
  ActionBar,
  DetailSection,
  Fact,
  LibraryDetail,
  MoreMenu,
  SourceFact,
} from "../library/LibraryDetail";
import lib from "../library/library.module.css";
import { useExportEntry, useImportEntry } from "../share/useLibraryShare";
import { useShareImports } from "../share/useShareImports";
import { PlaybookFlowPreview } from "./PlaybookFlowPreview";
import { flowPath, type Step } from "./playbookDraft";
import { PlaybookFleetView } from "./PlaybookFleet";
import { errorSaid, usePlaybookRead } from "./usePlaybooks";
import buttons from "../ui/actionButton.module.css";
import styles from "./playbooks.module.css";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";

function warnings(result: PlaybookWriteResult) {
  return (
    result.durable === false ||
    result.state_durable === false ||
    result.recovery_durable === false
  );
}

/** `done`, with the not-durable warning after it when the write says so. */
const withWarnings = (done: Said, result: PlaybookWriteResult): Said =>
  warnings(result) ? keep("playbooks.detail.notDurable", { done }) : done;

export function PlaybookDetailPage({ id }: { id: string }) {
  const t = useT();
  const navigate = useNavigate();
  const detail = usePlaybookRead(useCallback(() => api.playbook(id), [id]));
  const gallery = usePlaybookRead(useCallback(() => api.playbooks(), []));
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Said>("");
  const [error, setError] = useState<Said>("");
  const [conflict, setConflict] = useState(false);
  const [deleting, setDeleting] = useState<HTMLElement | null>(null);
  const [deleteError, setDeleteError] = useState<Said>("");
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const pb = detail.data;
  const [round, setRound] = useState(0);
  const imported = useShareImports(round);
  // Import… here makes NEW copies only, so this playbook is unchanged; closing results that
  // created something re-reads the list behind it (the gallery shows the copy without a reload).
  const importer = useImportEntry(() => {
    setRound((n) => n + 1);
    void gallery.reload();
  });
  const exporter = useExportEntry("playbook");
  // A copy a paired instance keeps in sync here (#2128): read-only, with its local copy offered.
  const { mirrors } = useLibraryShared({ poll: false });
  const mirror = mirrorOf(mirrors, "playbook", id);
  const [sharing, setSharing] = useState<HTMLElement | null>(null);

  async function reload() {
    const [fresh, list] = await Promise.all([
      detail.reload(),
      gallery.reload(),
    ]);
    if (live.current && fresh && list) {
      setConflict(false);
      setError("");
      setDeleteError("");
    }
  }
  async function act(kind: "duplicate" | "default" | "delete") {
    if (!pb?.revision || busy || conflict) return;
    setBusy(true);
    setError("");
    setDeleteError("");
    setNotice("");
    try {
      if (kind === "duplicate") {
        const copy = await api.duplicatePlaybook(id, pb.revision);
        if (live.current) {
          if (warnings(copy)) {
            setNotice(withWarnings(keep("playbooks.detail.created", { name: copy.name || copy.id }), copy));
            await reload();
          } else navigate(playbookPath(copy.id));
        }
      } else if (kind === "delete") {
        const result = await api.deletePlaybook(id, pb.revision);
        if (live.current) {
          setDeleting(null);
          if (warnings(result)) {
            setNotice(withWarnings(keep("playbooks.detail.deleted", { name: pb.name || id }), result));
            await reload();
          } else navigate(PLAYBOOKS_PATH);
        }
      } else {
        if (!gallery.data || gallery.error || gallery.loading) return;
        const result =
          gallery.data.default === id
            ? await api.clearDefaultPlaybook(id)
            : await api.setDefaultPlaybook(
                id,
                pb.revision,
                gallery.data.default,
              );
        if (live.current) {
          setNotice(withWarnings(keep("playbooks.detail.defaultUpdated"), result));
          await reload();
        }
      }
    } catch (e) {
      if (!live.current) return;
      let text = errorSaid(e);
      const record =
        e instanceof ApiError
          ? (e.record as
              { projects?: { id: string; name?: string }[] } | undefined)
          : undefined;
      if (record?.projects?.length)
        text = keep("playbooks.detail.removeDeployments", {
          error: text,
          projects: record.projects.map((p) => p.name || p.id).join(", "),
        });
      if (kind === "delete") setDeleteError(text);
      else setError(text);
      if (e instanceof ApiError && e.status === 409) setConflict(true);
    } finally {
      if (live.current) setBusy(false);
    }
  }
  const source = pb ? playbookSource(pb, imported.has(`playbook:${pb.id}`), !!mirror) : "local";
  const isDefault = gallery.data ? gallery.data.default === id : !!pb?.default;
  const reloadAlert = detail.error && (
    <div role="alert" className={lib.error}>
      {detail.error}
      {pb ? ` ${t("playbooks.detail.lastRead")}` : ""}
      <button className={buttons.ghost} onClick={() => void reload()}>
        {t("playbooks.detail.reload")}
      </button>
    </div>
  );
  return (
    <>
      {!pb && (
        <>
          <Link className={lib.back} to={PLAYBOOKS_PATH}>
            <ArrowLeft size={16} aria-hidden />
            {t("playbooks.detail.all")}
          </Link>
          {reloadAlert}
          {detail.loading && <p role="status">{t("playbooks.detail.loading")}</p>}
        </>
      )}
      {pb && (
        <LibraryDetail
          testId="playbook-detail"
          back={{ to: PLAYBOOKS_PATH, label: t("playbooks.detail.all") }}
          kicker={t("playbooks.detail.kicker")}
          kind={t("playbooks.card.kind")}
          version={pb.version}
          source={source}
          badges={isDefault ? <DefaultMark /> : undefined}
          title={pb.name || pb.id}
          bar={
            <ActionBar
              primary={
                pb.ok && pb.editable ? (
                  <Link className={buttons.primary} to={playbookEditPath(id)}>
                    <Pencil size={16} aria-hidden />
                    {t("playbooks.detail.edit")}
                  </Link>
                ) : pb.ok ? (
                  <button
                    type="button"
                    className={buttons.primary}
                    disabled={busy || conflict || !pb.revision}
                    onClick={() => void act("duplicate")}
                  >
                    <Copy size={16} aria-hidden />
                    {mirror ? t("playbooks.detail.localCopy") : t("playbooks.detail.duplicateLocal")}
                  </button>
                ) : undefined
              }
              onExport={pb.ok && pb.source === "local" ? () => exporter.open(id) : undefined}
              onImport={importer.open}
            >
              <PlaybookMenu
                title={pb.name || pb.id}
                ok={pb.ok}
                editable={pb.editable}
                isDefault={isDefault}
                shareable={pb.ok && pb.source === "local" && !mirror}
                writeHeld={busy || conflict || !pb.revision}
                defaultHeld={
                  busy || conflict || gallery.loading || !!gallery.error || !gallery.data
                }
                onAction={(kind, from) =>
                  kind === "delete"
                    ? setDeleting(from)
                    : kind === "share"
                      ? setSharing(from)
                      : void act(kind)
                }
              />
            </ActionBar>
          }
          notices={
            <>
              {reloadAlert}
              {notice && <p role="status">{said(t, notice)}</p>}
              {(error || gallery.error) && (
                <div role="alert" className={lib.error}>
                  {said(t, error) || gallery.error}
                  <button
                    className={buttons.ghost}
                    disabled={busy || detail.loading || gallery.loading}
                    onClick={() => void reload()}
                  >
                    {t("playbooks.detail.reload")}
                  </button>
                </div>
              )}
            </>
          }
          lead={pb.summary}
          facts={
            <BundleFacts pb={pb} source={source} isDefault={isDefault} sharedBy={mirror?.peer_name} />
          }
        >
          {mirror && <MirrorNote kind="playbook" mirror={mirror} />}
          <Origin value={pb.gallery_origin} kind="playbook" id={pb.id} revision={pb.revision} />
          {!pb.ok ? (
            <p role="alert" className={lib.error}>
              {pb.error}
            </p>
          ) : (
            <>
              {(pb.flows ?? []).map((flow) => (
                <DetailSection key={flow.id} title={t("playbooks.detail.flow", { title: flow.title })}>
                  <PlaybookFlowPreview
                    steps={(pb.documents?.[flowPath(flow.id)]?.steps ?? flow.steps) as Step[]}
                  />
                </DetailSection>
              ))}
              {!pb.flows?.length && <p>{t("playbooks.detail.noFlow")}</p>}
              <p className={lib.intro}>{t("playbooks.detail.formatNote")}</p>
              <DetailSection title={t("playbooks.detail.instructions")}>
                <div className={styles.markdown}>
                  {pb.readme ? (
                    <ReactMarkdown
                      skipHtml
                      components={{
                        h1: ({ children }) => <h3>{children}</h3>,
                        h2: ({ children }) => <h3>{children}</h3>,
                      }}
                      allowedElements={[
                        "p",
                        "h1",
                        "h2",
                        "h3",
                        "h4",
                        "ul",
                        "ol",
                        "li",
                        "strong",
                        "em",
                        "code",
                        "pre",
                        "blockquote",
                        "br",
                        "hr",
                      ]}
                      unwrapDisallowed
                    >
                      {pb.readme}
                    </ReactMarkdown>
                  ) : (
                    <p>{t("playbooks.detail.noReadme")}</p>
                  )}
                </div>
              </DetailSection>
              <BundleFiles pb={pb} />
              <PlaybookFleetView key={`${pb.id}:${pb.revision}`} id={id} />
            </>
          )}
        </LibraryDetail>
      )}
      {importer.dialog}
      {exporter.dialog}
      <Suspense fallback={null}>
        {sharing && pb && (
          <LibraryShareDialog
            kind="playbook"
            id={pb.id}
            title={pb.name || pb.id}
            returnFocusTo={sharing}
            onClose={() => setSharing(null)}
          />
        )}
      </Suspense>
      {deleting && pb && (
        <PlaybookDialog
          tag={t("playbooks.detail.deleteTag")}
          title={t("playbooks.detail.deleteTitle", { name: pb.name || id })}
          danger
          busy={busy || detail.loading || gallery.loading}
          returnFocusTo={deleting}
          confirmLabel={conflict ? t("playbooks.detail.reloadFirst") : t("playbooks.detail.deleteTag")}
          onCancel={() => {
            setDeleting(null);
            if (conflict) void reload();
          }}
          onConfirm={() => (conflict ? void reload() : void act("delete"))}
        >
          <p>{t("playbooks.detail.deleteBody")}</p>
          {deleteError && (
            <p role="alert" className={styles.error}>
              {said(t, deleteError)}
            </p>
          )}
        </PlaybookDialog>
      )}
    </>
  );
}

/** The ⋯ menu: what the action bar doesn't lead with (#2144). Only actions that exist today. */
function PlaybookMenu({
  title,
  ok,
  editable,
  isDefault,
  shareable,
  writeHeld,
  defaultHeld,
  onAction,
}: {
  title: string;
  ok: boolean;
  editable: boolean;
  isDefault: boolean;
  /** A local playbook this instance owns: it can be shared with a paired instance (#2128). */
  shareable: boolean;
  writeHeld: boolean;
  defaultHeld: boolean;
  /** `from` is the ⋯ trigger, for the delete confirm to hand focus back to. */
  onAction: (kind: "duplicate" | "default" | "delete" | "share", from: HTMLElement) => void;
}) {
  const t = useT();
  const trigger = () =>
    document.querySelector<HTMLElement>("[data-testid='library-more']") ?? document.body;
  const items: RowMenuEntry[] = [];
  if (ok && editable)
    items.push({
      key: "duplicate",
      label: t("playbooks.menu.duplicate"),
      icon: <Copy size={16} aria-hidden />,
      disabled: writeHeld,
      onSelect: () => onAction("duplicate", trigger()),
    });
  if (shareable)
    items.push({
      key: "share",
      label: t("playbooks.menu.share"),
      icon: <Share2 size={16} aria-hidden />,
      onSelect: () => onAction("share", trigger()),
      data: { "data-testid": "library-share-open" },
    });
  if (ok)
    items.push({
      key: "default",
      label: isDefault ? t("playbooks.menu.clearDefault") : t("playbooks.menu.setDefault"),
      icon: <Star size={16} aria-hidden />,
      disabled: defaultHeld,
      onSelect: () => onAction("default", trigger()),
    });
  if (editable)
    items.push("separator", {
      key: "delete",
      label: t("playbooks.menu.delete"),
      icon: <Trash2 size={16} aria-hidden />,
      danger: true,
      disabled: writeHeld,
      onSelect: () => onAction("delete", trigger()),
    });
  return <MoreMenu items={items} title={title} />;
}

/** The files a playbook ships, each a disclosure with its text (the README is Instructions). */
function BundleFiles({ pb }: { pb: PlaybookDetail }) {
  const t = useT();
  const files = Object.entries(pb.files ?? {}).filter(
    ([p]) => p.startsWith("template/") || p.startsWith("templates/") || p.startsWith("runbooks/"),
  );
  if (!files.length) return null;
  return (
    <DetailSection title={t("playbooks.detail.files", { n: String(files.length) })}>
      {files.map(([path, content]) => (
        <FileRow key={path} name={path}>
          {typeof content === "string" ? <pre>{content}</pre> : <p>{t("playbooks.detail.binary")}</p>}
        </FileRow>
      ))}
    </DetailSection>
  );
}

/** The quiet side panel: version, source, requirements, variables and what it ships. */
function BundleFacts({
  pb,
  source,
  isDefault,
  sharedBy,
}: {
  pb: PlaybookDetail;
  source: LibrarySource;
  isDefault: boolean;
  sharedBy?: string;
}) {
  const t = useT();
  const manifest = pb.documents?.["playbook.toml"] ?? {};
  const variables = (manifest.variables ?? []) as {
    name: string;
    kind?: string;
    type?: string;
    required?: boolean;
    default?: unknown;
  }[];
  const materials = (manifest.materials ?? []) as {
    path: string;
    disposition?: string;
    kind?: string;
    target?: string;
  }[];
  return (
    <>
      <Fact label={t("playbooks.facts.version")}>
        {pb.version ? `v${pb.version.replace(/^v/i, "")}` : t("playbooks.facts.unversioned")}
        <span className={lib.small}>
          {pb.revision
            ? t("playbooks.facts.revision", { revision: pb.revision.slice(0, 7) })
            : t("playbooks.facts.revisionUnknown")}
          {pb.recovery_total
            ? ` ${t("playbooks.facts.recovery", { n: String(pb.recovery_total) })}`
            : ""}
        </span>
      </Fact>
      <SourceFact
        word={playbookProvenance(pb, source, sharedBy)}
        note={isDefault ? t("playbooks.facts.defaultNote") : undefined}
      />
      <Fact label={t("playbooks.facts.requires")}>
        {Object.entries(pb.requires_present?.binaries ?? {}).map(([name, present]) => (
          <p key={name}>
            <code>{name}</code>{" "}
            <span className={present ? lib.good : lib.warn}>
              {present ? t("playbooks.facts.present") : t("playbooks.facts.missing")}
            </span>
          </p>
        ))}
        <span className={lib.small}>
          {t("playbooks.facts.connections", {
            connections: pb.connections?.join(", ") || t("playbooks.facts.none"),
            capabilities: pb.capabilities?.join(", ") || t("playbooks.facts.none"),
          })}
        </span>
      </Fact>
      <Fact label={t("playbooks.facts.variables", { n: String(variables.length) })}>
        {variables.length ? (
          variables.map((v) => (
            <p key={v.name}>
              <code>{`{{${v.name}}}`}</code>{" "}
              {v.kind === "secret"
                ? t("playbooks.facts.secret")
                : v.required
                  ? t("playbooks.facts.typeRequired", { type: v.type || "text" })
                  : t("playbooks.facts.typeOptional", { type: v.type || "text" })}
              {v.kind !== "secret" && v.default !== undefined && (
                <span className={lib.small}>
                  {t("playbooks.facts.default", { value: String(v.default) })}
                </span>
              )}
            </p>
          ))
        ) : (
          <span className={lib.small}>{t("playbooks.facts.noVariables")}</span>
        )}
      </Fact>
      <Fact label={t("playbooks.facts.ships")}>
        {materials.length ? (
          materials.map((m) => (
            <p key={m.path}>
              <code>{m.path}</code> ·{" "}
              {m.kind === "instruction-alias"
                ? t("playbooks.facts.alias", { target: m.target })
                : m.disposition}
            </p>
          ))
        ) : (
          <span className={lib.small}>{t("playbooks.facts.noMaterials")}</span>
        )}
      </Fact>
    </>
  );
}
