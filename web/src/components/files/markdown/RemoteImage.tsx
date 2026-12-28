import { ENGLISH_WORDS, fillWords, type MarkdownWords } from "./markdownWords";
import styles from "./markdownDocument.module.css";

/** A remote image is never fetched: a document an agent wrote must not turn opening it into a
 *  request to a third party. It shows as a placeholder naming the host, with a link out. */
export function RemoteImage({
  href,
  host,
  alt,
  words = ENGLISH_WORDS,
}: {
  href: string;
  host: string;
  alt?: string;
  words?: Pick<MarkdownWords, "remoteImage" | "remoteFrom" | "remoteFromAlt" | "openLink">;
}) {
  const label = alt?.trim() || "";
  return (
    <span className={styles.remoteImage} data-md-remote-image={host}>
      <span className={styles.tag}>{words.remoteImage}</span>
      <span>{label ? fillWords(words.remoteFromAlt, { alt: label, host }) : fillWords(words.remoteFrom, { host })}</span>
      <a href={href} target="_blank" rel="noopener noreferrer">
        {words.openLink}
      </a>
    </span>
  );
}
