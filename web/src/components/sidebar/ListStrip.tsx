import { PanelLeftOpen, Plus } from "lucide-react";
import type { Ref } from "react";
import { Link } from "react-router-dom";

import { useT } from "../../lib/i18n/useT";
import { NEW_SESSION_PATH } from "../../lib/routes";
import actionButton from "../ui/actionButton.module.css";
import { useNewSessionLink } from "./newSessionLink";

/** The session or mission list, closed on a desktop: a strip in the list's place that opens it, as
 *  HQ's conversation list closes to one (#2850). The shell keeps the list itself mounted and hidden
 *  (#1007). Drawn by `.list-strip` in App.css, which shares the list panel's frame. */
export function ListStrip({
  openLabel,
  onOpen,
  openRef,
  newSession,
}: {
  openLabel: string;
  onOpen: () => void;
  openRef: Ref<HTMLButtonElement>;
  /** The session list's strip also starts a session; a mission is started in HQ (#2152). */
  newSession: boolean;
}) {
  const t = useT();
  const link = useNewSessionLink();
  return (
    <div className="list-strip" data-testid="list-strip">
      <button
        type="button"
        className={actionButton.icon}
        ref={openRef}
        aria-label={openLabel}
        title={openLabel}
        aria-expanded={false}
        onClick={onOpen}
        data-testid="list-open"
      >
        <PanelLeftOpen size={18} aria-hidden="true" />
      </button>
      {newSession ? (
        <Link
          className={actionButton.icon}
          to={NEW_SESSION_PATH}
          state={link.state}
          onClick={link.onClick}
          aria-label={t("sidebar.list.newSession")}
          title={t("sidebar.list.newSession")}
          data-testid="list-strip-new"
        >
          <Plus size={18} aria-hidden="true" />
        </Link>
      ) : null}
    </div>
  );
}
