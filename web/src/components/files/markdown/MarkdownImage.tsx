import { useEffect, useState } from "react";
import { api, ApiError, filesRawUrl, FILE_BLOB_CAP, isApiTunneled } from "../../../lib/api";
import { useT } from "../../../lib/i18n/useT";
import { classifyImage } from "./markdownView";
import { RemoteImage } from "./RemoteImage";
import { useNear } from "./useNear";
import styles from "./markdownDocument.module.css";

/** An image in a previewed Markdown file (#2114).
 *
 *  - A file on the box loads through `/api/files/raw` — the server's root boundary decides what it
 *    may read. On a direct connection that is a plain lazy `<img src>`; over Home Free the bytes
 *    come through the tunnel (`api.fileBlob`, capped at `FILE_BLOB_CAP`) once the image is near
 *    the viewport, as an object URL revoked on unmount — the same split `MediaPreview` makes.
 *  - A remote image is never fetched: the CSP refuses it, and a file an agent wrote must not turn
 *    opening it into a request to a third party. It shows as a placeholder naming the host.
 *  - Anything else (`data:`, other schemes, a path above `/`) shows as its alt text. */
export function MarkdownImage({
  fromFile,
  src,
  alt,
  title,
  width,
  height,
}: {
  fromFile: string;
  src?: string;
  alt?: string;
  title?: string;
  width?: string | number;
  height?: string | number;
}) {
  const t = useT();
  const source = classifyImage(fromFile, src);
  const label = alt?.trim() || "";
  if (source.kind === "remote") {
    // Templates, as the hosted renderer gets them: RemoteImage fills `{alt}` and `{host}`.
    const slots = { alt: "{alt}", host: "{host}" };
    const words = {
      remoteImage: t("files.markdown.remoteImage"),
      remoteFrom: t("files.markdown.remoteFrom", slots),
      remoteFromAlt: t("files.markdown.remoteFromAlt", slots),
      openLink: t("files.markdown.openLink"),
    };
    return <RemoteImage href={source.href} host={source.host} alt={label} words={words} />;
  }
  if (source.kind === "none") {
    return (
      <span className={styles.imageAlt}>
        {label ? t("files.image.placeholderAlt", { alt: label }) : t("files.image.placeholder")}
      </span>
    );
  }
  return (
    <RepoImage
      path={source.path}
      alt={label}
      title={title}
      width={width}
      height={height}
    />
  );
}

function RepoImage({
  path,
  alt,
  title,
  width,
  height,
}: {
  path: string;
  alt: string;
  title?: string;
  width?: string | number;
  height?: string | number;
}) {
  const t = useT();
  const [tunneled] = useState(isApiTunneled);
  const { ref, near } = useNear<HTMLSpanElement>();
  const [blob, setBlob] = useState<{ url: string } | { failed: "large" | "failed" } | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!tunneled || !near) return;
    let live = true;
    let url: string | null = null;
    const ctl = new AbortController();
    api
      .fileBlob(path, { signal: ctl.signal })
      .then((b) => {
        if (!live) return;
        url = URL.createObjectURL(b);
        setBlob({ url });
      })
      .catch((e: unknown) => {
        if (!live || (e instanceof DOMException && e.name === "AbortError")) return;
        setBlob({ failed: e instanceof ApiError && e.status === 413 ? "large" : "failed" });
      });
    return () => {
      live = false;
      ctl.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [tunneled, near, path]);

  const name = path.split("/").pop() ?? path;
  const mb = String(Math.round(FILE_BLOB_CAP / (1024 * 1024)));
  const missing = (why: "large" | "failed") => (
    <span className={styles.imageAlt} data-md-image-missing={path} title={path}>
      {why === "large"
        ? alt
          ? t("files.image.missingLargeAlt", { alt, name, mb })
          : t("files.image.missingLarge", { name, mb })
        : alt
          ? t("files.image.missingAlt", { alt, name })
          : t("files.image.missing", { name })}
    </span>
  );

  if (failed) return missing("failed");
  if (blob && "failed" in blob) return missing(blob.failed);
  const src = tunneled ? (blob && "url" in blob ? blob.url : null) : filesRawUrl(path);
  return (
    <span ref={ref} className={styles.imageSlot}>
      {src ? (
        <img
          src={src}
          alt={alt}
          title={title}
          width={width}
          height={height}
          loading="lazy"
          decoding="async"
          onError={() => setFailed(true)}
          data-md-image={path}
        />
      ) : (
        <span className={styles.imageAlt}>
          {alt ? t("files.image.loadingAlt", { alt }) : t("files.image.loading")}
        </span>
      )}
    </span>
  );
}
