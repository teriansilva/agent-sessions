/** Settings → AI → HQ → "Select your primary HQ contact" (#1525): Random first (the default),
 *  then every contact in the roster (`GET /api/hq/contacts`, #2634), then Off. A radio group of cards (arrow keys move and select,
 *  one Tab stop); the selected card plays its loop, the others show posters. Saved to the
 *  `hq_contact` pref, so the choice follows the operator to every device. */
import { EyeOff, Shuffle } from "lucide-react";
import { useEffect, useRef } from "react";
import { useLocation } from "react-router-dom";

import { useBrand } from "../../app/brand";
import { useConfigReload } from "../../app/config";
import { useT } from "../../lib/i18n/useT";
import { onRadioGroupKeyDown, rovingTabIndex } from "../../lib/radioArrows";
import { contactForDay, type HqChoice, type HqRoster } from "./contacts";
import { HqPlaceholder, HqPortrait } from "./HqPortrait";
import { pickHqChoice, retryHqChoiceRefresh, useHqChoiceState } from "./hqChoiceStore";
import { HQ_GALLERY_ANCHOR } from "./PrimaryContact";
import { useHqContact, useContactDay } from "./useHqContact";
import s from "./HqContactGallery.module.css";

interface Card {
  key: HqChoice;
  name: string;
  region: string;
}

/** The cards in order: Random, the roster's contacts (their names and roles are the roster's
 *  data), then Off. */
function cards(t: (id: string) => string, roster: HqRoster): Card[] {
  return [
    {
      key: "random",
      name: t("hqSettings.contacts.random"),
      region: t("hqSettings.contacts.randomRegion"),
    },
    ...roster.contacts.map((c) => ({ key: c.id, name: c.name, region: c.role })),
    { key: "off", name: t("hqSettings.contacts.off"), region: t("hqSettings.contacts.offRegion") },
  ];
}

export function HqContactGallery({
  subheadClass,
  hintClass,
}: {
  subheadClass: string;
  hintClass: string;
}) {
  const { choice: stored, roster, ready } = useHqContact();
  const reload = useConfigReload();
  const t = useT();
  const product = useBrand().name;
  const today = contactForDay(useContactDay(), roster);
  // The pick in flight lives in the app-wide store (`hqChoiceStore`), so it outlives this gallery:
  // the latest pick shows at once, then what the server accepted, then the config (Hermes on #1535).
  const { pending, persisted, problem } = useHqChoiceState();
  const choice = pending ?? persisted ?? stored;

  // The dashboard's "Select contact" lands HERE (`#hq-contact`): an in-app link scrolls nowhere by
  // itself, so the gallery comes into view and its checked card takes focus.
  const { hash } = useLocation();
  const root = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (hash !== `#${HQ_GALLERY_ANCHOR}`) return;
    root.current?.scrollIntoView?.({ block: "start" });
    root.current?.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]')?.focus();
  }, [hash]);

  const pick = (key: HqChoice) => {
    if (key !== choice) pickHqChoice(key, reload);
  };

  return (
    <div id={HQ_GALLERY_ANCHOR} ref={root} data-testid="hq-contact-setting">
      <h3 className={subheadClass} id="hq-contact-h">
        {t("hqSettings.contacts.title")}
      </h3>
      <p className={hintClass}>
        {roster.generals && roster.contacts.every((c) => c.builtin)
          ? t("hq.gallery.hintGenerals")
          : t("hq.gallery.hintContacts")}
      </p>
      {ready && roster.chosenRemoved && choice === "off" ? (
        <p className={hintClass} data-testid="hq-contact-removed">
          {t("hqSettings.contacts.removed")}
        </p>
      ) : null}
      <div
        className={s.gallery}
        role="radiogroup"
        aria-labelledby="hq-contact-h"
        onKeyDown={onRadioGroupKeyDown}
        data-testid="hq-gallery"
      >
        {(ready ? cards(t, roster) : []).map((c, i) => {
          const on = choice === c.key;
          const contact = roster.contacts.find((x) => x.id === c.key);
          return (
            <button
              key={c.key}
              type="button"
              role="radio"
              aria-checked={on}
              tabIndex={rovingTabIndex(on, i, true)}
              className={s.card}
              onClick={() => pick(c.key)}
              data-testid="hq-card"
              data-key={c.key}
            >
              <span className={`${s.thumb} ${contact ? "" : s.glyph}`}>
                {contact ? (
                  on ? (
                    <HqPortrait contact={contact} playing className={s.thumbMedia} />
                  ) : contact.poster ? (
                    <img className={s.thumbMedia} src={contact.poster} alt="" aria-hidden="true" />
                  ) : (
                    <HqPlaceholder className={s.thumbMedia} />
                  )
                ) : c.key === "random" ? (
                  <>
                    <Shuffle size={26} strokeWidth={1.75} aria-hidden="true" />
                    {today?.poster ? (
                      <img
                        className={s.today}
                        src={today.poster}
                        alt=""
                        aria-hidden="true"
                        data-testid="hq-random-today"
                      />
                    ) : null}
                  </>
                ) : (
                  <EyeOff size={26} strokeWidth={1.75} aria-hidden="true" />
                )}
              </span>
              <span className={s.label}>
                <span className={s.name}>{c.name}</span>
                <span className={s.region}>{c.region}</span>
                {c.key === "random" ? (
                  <span className={s.region} data-testid="hq-random-pick">
                    {today
                      ? t("hqSettings.contacts.today", { name: today.name })
                      : t("hqSettings.contacts.nobody")}
                  </span>
                ) : null}
                {on ? (
                  <span className={s.sel} data-testid="hq-selected">
                    {t("hqSettings.contacts.selected")}
                  </span>
                ) : null}
              </span>
            </button>
          );
        })}
      </div>
      {problem === "save" ? (
        <p className={hintClass} role="alert" data-testid="hq-contact-error">
          {t("hqSettings.contacts.saveFailed")}
        </p>
      ) : problem === "refresh" ? (
        <p className={hintClass} role="alert" data-testid="hq-contact-refresh-error">
          {t("hqSettings.contacts.refreshFailed", { product })}{" "}
          <button
            type="button"
            className={s.retry}
            onClick={() => retryHqChoiceRefresh(reload)}
            data-testid="hq-contact-refresh-retry"
          >
            {t("hqSettings.contacts.retry")}
          </button>
        </p>
      ) : null}
    </div>
  );
}
