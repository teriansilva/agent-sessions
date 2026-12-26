/** The NIGHTJAR primitives gallery (#1531, docs/design.md v2 §6): every primitive in its states,
 *  in whichever mode, motion mode and viewport the page is opened in. It is the design system's
 *  Playwright baseline (`e2e/nightjar-gallery.spec.ts`), not a product surface: unlinked, behind
 *  the normal login. */
import { useEffect, useRef, useState } from "react";

import { Chip, Disclosure, Field, Seg, Switch, Tabs } from "../components/hud/Controls";
import { Loader } from "../components/hud/Loader";
import { Gauge, Led, Pips, Readout, Stamp } from "../components/hud/Meters";
import { Callsign, Panel } from "../components/hud/Panel";
import { StreamText } from "../components/hud/StreamText";
import btn from "../components/ui/actionButton.module.css";
import { keep, said, type Said } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
import type { MotionChoice } from "../theme/motion";
import { useMotion } from "../theme/motionStore";
import g from "./NightjarGallery.module.css";

type T = (id: string, values?: Record<string, unknown>) => string;

const motionOptions = (t: T): { value: MotionChoice; label: string }[] => [
  { value: "system", label: t("nightjarGallery.motion.device") },
  { value: "full", label: t("nightjarGallery.motion.full") },
  { value: "reduced", label: t("nightjarGallery.motion.reduced") },
  { value: "off", label: t("nightjarGallery.motion.off") },
];

/** A fake model stream: a word or two every 90 ms, the way tokens arrive. */
function useStreamDemo(stream: string) {
  const [n, setN] = useState(0);
  const [run, setRun] = useState(0);
  // The interval reads the text shown now: a language switch mid-stream carries on in the new one.
  const text = useRef(stream);
  useEffect(() => {
    text.current = stream;
  }, [stream]);
  useEffect(() => {
    if (!run) return;
    const id = setInterval(() => {
      setN((x) => {
        const next = text.current.indexOf(" ", x + 4);
        return next < 0 ? text.current.length : next;
      });
    }, 90);
    return () => clearInterval(id);
  }, [run]);
  const start = () => {
    setN(0);
    setRun((r) => r + 1);
  };
  return { text: stream.slice(0, n), started: run > 0, start };
}

/** A row of the arrival feed: kept as a message, so it reads in the language shown. */
type FeedRow = { key: string; text: Said };

export default function NightjarGallery() {
  const t = useT();
  const streamText = t("nightjarGallery.stream");
  const motion = useMotion();
  const [seg, setSeg] = useState<"all" | "live" | "idle">("all");
  const [tab, setTab] = useState<"brief" | "plan" | "log">("brief");
  const [on, setOn] = useState(true);
  const stream = useStreamDemo(streamText);
  const [rows, setRows] = useState<FeedRow[]>(() => [
    { key: "ALPHA-1", text: keep("nightjarGallery.arrival.working", { unit: "ALPHA-1" }) },
    { key: "BRAVO-2", text: keep("nightjarGallery.arrival.needsYou", { unit: "BRAVO-2" }) },
  ]);
  const rowId = useRef(3);
  const [readout, setReadout] = useState(7);
  // Remounting the power-on panel replays its one-shot choreography (the sweep captures it mid-way).
  const [powerKey, setPowerKey] = useState(0);

  return (
    <main className={g.page} data-testid="nightjar-gallery">
      <div className={g.inner}>
        <div className={g.row}>
          <h1 className="nj-h1">{t("nightjarGallery.title")}</h1>
          <Seg
            label={t("nightjarGallery.motion.label")}
            options={motionOptions(t)}
            value={motion.choice}
            onChange={motion.setMotion}
            testId="gallery-motion"
          />
          <span className={g.word} data-testid="gallery-mode">
            {t("nightjarGallery.mode", { mode: motion.mode })}
            {motion.paused ? ` // ${t("nightjarGallery.paused", { reason: motion.paused })}` : ""}
          </span>
        </div>

        <div className={g.grid}>
          <Panel data-testid="g-panel-default">
            <div className={g.body}>
              <Callsign title={t("nightjarGallery.panel.title")} value="default" meta="rail full" />
              <p className={g.prose}>{t("nightjarGallery.panel.default")}</p>
            </div>
          </Panel>
          <Panel tone="hero" glow liveRail data-testid="g-panel-hero">
            <div className={g.body}>
              <Callsign title={t("nightjarGallery.panel.title")} value="hero" meta="glow · live rail" />
              <p className={g.prose}>{t("nightjarGallery.panel.hero")}</p>
            </div>
          </Panel>
          <Panel tone="quiet" rail="short" data-testid="g-panel-quiet">
            <div className={g.body}>
              <Callsign title={t("nightjarGallery.panel.title")} value="quiet" meta="settings" />
              <p className={g.prose}>{t("nightjarGallery.panel.quiet")}</p>
            </div>
          </Panel>
          <Panel tone="alert" data-testid="g-panel-alert">
            <div className={g.body}>
              <Callsign title={t("nightjarGallery.panel.title")} value="alert" meta="active failure only" />
              <p className={g.prose}>{t("nightjarGallery.panel.alert")}</p>
            </div>
          </Panel>
        </div>

        <div className={g.grid}>
          <Panel>
            <div className={g.body}>
              <Callsign title={t("nightjarGallery.leds.title")} value={t("nightjarGallery.leds.value")} />
              <div className={g.row}>
                {/* The tone names are the design tokens' own: data, never translated. */}
                {(["up", "att", "down", "idle", "draft", "accent"] as const).map((tone) => (
                  <span key={tone} className={g.word}>
                    <Led tone={tone} />
                    {tone === "att" ? t("nightjarGallery.leds.needsYou") : tone}
                  </span>
                ))}
              </div>
              <Callsign title={t("nightjarGallery.stamps.title")} />
              <div className={g.row}>
                <Stamp tone="ok">{t("nightjarGallery.stamps.secured")}</Stamp>
                <Stamp tone="warn">{t("nightjarGallery.stamps.holding")}</Stamp>
                <Stamp tone="down">{t("nightjarGallery.stamps.failed")}</Stamp>
                <Stamp tone="hud">{t("nightjarGallery.stamps.briefed")}</Stamp>
              </div>
            </div>
          </Panel>
          <Panel>
            <div className={g.body}>
              <Callsign title={t("nightjarGallery.meters.title")} value="pips · gauge · readout" />
              <div className={g.row}>
                <Pips value={4} label={t("nightjarGallery.meters.readiness")} />
                <Pips value={2} tone="warn" label={t("nightjarGallery.meters.reserves")} />
                <Pips value={1} tone="down" label={t("nightjarGallery.meters.health")} />
              </div>
              <Gauge value={0.62} label={t("nightjarGallery.meters.quota")} ticks={["0", "50", "100"]} />
              <Gauge value={0.09} label={t("nightjarGallery.meters.reservesLow")} ticks={["0", "50", "100"]} />
              <div className={g.row}>
                <Readout value={String(readout).padStart(2, "0")} unit={t("nightjarGallery.meters.units")} testId="g-readout" />
                <button type="button" className={btn.ghost} onClick={() => setReadout((x) => x + 1)}>
                  {t("nightjarGallery.meters.change")}
                </button>
              </div>
            </div>
          </Panel>
          <Panel>
            <div className={g.body}>
              <Callsign title={t("nightjarGallery.chips.title")} value={t("nightjarGallery.chips.value")} />
              <div className={g.row}>
                <Chip on count={24} onClick={() => {}}>
                  {t("nightjarGallery.chips.all")}
                </Chip>
                <Chip count={3} onClick={() => {}}>
                  {t("nightjarGallery.chips.live")}
                </Chip>
                <Chip>{t("nightjarGallery.chips.static")}</Chip>
              </div>
              <p className={g.prose}>{t("nightjarGallery.chips.note")}</p>
              <Callsign title={t("nightjarGallery.seg.title")} />
              <Seg
                label={t("nightjarGallery.seg.label")}
                options={[
                  { value: "all", label: t("nightjarGallery.chips.all") },
                  { value: "live", label: t("nightjarGallery.chips.live") },
                  { value: "idle", label: t("nightjarGallery.seg.idle") },
                ]}
                value={seg}
                onChange={setSeg}
              />
            </div>
          </Panel>
        </div>

        <div className={g.grid}>
          <Panel>
            <div className={g.body}>
              <Callsign title={t("nightjarGallery.buttons.title")} />
              <div className={g.row}>
                <button type="button" className={btn.primary}>
                  {t("nightjarGallery.buttons.deploy")}
                </button>
                <button type="button" className={btn.ghost}>
                  {t("nightjarGallery.buttons.cancel")}
                </button>
                <button type="button" className={btn.icon} aria-label={t("nightjarGallery.buttons.more")}>
                  ⋯
                </button>
              </div>
              <div className={g.row}>
                <button type="button" className={btn.danger}>
                  {t("nightjarGallery.buttons.archive")}
                </button>
                <button type="button" className={btn.dangerFilled}>
                  {t("nightjarGallery.buttons.deleteProject")}
                </button>
                <button type="button" className={btn.primary} disabled>
                  {t("nightjarGallery.buttons.disabled")}
                </button>
              </div>
            </div>
          </Panel>
          <Panel>
            <div className={g.body}>
              <Callsign title={t("nightjarGallery.fields.title")} />
              <Field
                label={t("nightjarGallery.fields.callsign")}
                defaultValue="viper-8231"
                hint={t("nightjarGallery.fields.callsignHint")}
                mono
              />
              <Field label={t("nightjarGallery.fields.unit")} as="select" defaultValue="alpha">
                <option value="alpha">{t("nightjarGallery.fields.unitAlpha")}</option>
                <option value="bravo">{t("nightjarGallery.fields.unitBravo")}</option>
              </Field>
              <Field
                label={t("nightjarGallery.fields.orders")}
                as="textarea"
                rows={2}
                defaultValue={t("nightjarGallery.fields.ordersValue")}
              />
              <Field
                label={t("nightjarGallery.fields.projectName")}
                defaultValue="atlas"
                error={t("nightjarGallery.fields.nameTaken")}
              />
              <div className={g.row}>
                <label className={g.word}>
                  <input type="checkbox" className="nj-check" defaultChecked /> {t("nightjarGallery.fields.notify")}
                </label>
                <label className={g.word}>
                  <input type="radio" name="g-r" className="nj-check" defaultChecked /> {t("nightjarGallery.fields.hold")}
                </label>
                <span className={g.word}>
                  <Switch checked={on} onChange={setOn} label={t("nightjarGallery.fields.autoSort")} />{" "}
                  {t("nightjarGallery.fields.autoSort")}
                </span>
              </div>
            </div>
          </Panel>
          <Panel>
            <div className={g.body}>
              <Tabs
                label={t("nightjarGallery.tabs.label")}
                tabs={[
                  { id: "brief", label: t("nightjarGallery.tabs.brief") },
                  { id: "plan", label: t("nightjarGallery.tabs.plan") },
                  { id: "log", label: t("nightjarGallery.tabs.log") },
                ]}
                value={tab}
                onChange={setTab}
                panel={(id) => <p className={g.prose}>{t("nightjarGallery.tabs.panel", { id })}</p>}
              />
              <Disclosure summary={t("nightjarGallery.disclosure.summary")} testId="g-disclosure">
                <p className={g.prose}>{t("nightjarGallery.disclosure.body")}</p>
              </Disclosure>
            </div>
          </Panel>
        </div>

        <div className={g.grid}>
          <Panel>
            <div className={g.body}>
              <Callsign title={t("nightjarGallery.loaders.title")} />
              <Loader kind="acquire" label={t("nightjarGallery.loaders.acquire")} />
              <Loader kind="steps" label={t("nightjarGallery.loaders.steps")} />
              <Loader kind="radar" label={t("nightjarGallery.loaders.radar")} />
              <Loader kind="skeleton" label={t("nightjarGallery.loaders.skeleton")} />
            </div>
          </Panel>
          <Panel>
            <div className={g.body}>
              <Callsign title={t("nightjarGallery.streaming.title")} value={t("nightjarGallery.streaming.value")} />
              <p className={g.prose} data-testid="g-stream">
                <StreamText text={stream.text} streaming={stream.started && stream.text.length < streamText.length} />
              </p>
              <div className={g.row}>
                <button type="button" className={btn.ghost} onClick={stream.start}>
                  {t("nightjarGallery.streaming.start")}
                </button>
              </div>
            </div>
          </Panel>
          <Panel>
            <div className={g.body}>
              <Callsign title={t("nightjarGallery.arrival.title")} value={t("nightjarGallery.arrival.value")} />
              <div className={g.feed} data-testid="g-feed">
                {rows.map((r, i) => (
                  <div key={r.key} className={`${g.feedRow} ${i === 0 ? "nj-arrive nj-fade-ok" : ""}`}>
                    {said(t, r.text)}
                  </div>
                ))}
              </div>
              <div className={g.row}>
                <button
                  type="button"
                  className={btn.ghost}
                  onClick={() =>
                    setRows((x) => {
                      const unit = `UNIT-${rowId.current++}`;
                      return [{ key: unit, text: keep("nightjarGallery.arrival.arrived", { unit }) }, ...x].slice(0, 5);
                    })
                  }
                >
                  {t("nightjarGallery.arrival.add")}
                </button>
              </div>
            </div>
          </Panel>
        </div>

        <Panel powerOn key={powerKey} data-testid="g-panel-power">
          <div className={g.body}>
            <Callsign title={t("nightjarGallery.power.title")} value="fade + rise + scan" meta="never scaled" />
            <p className={g.prose}>{t("nightjarGallery.power.body")}</p>
            <div className={g.row}>
              <button type="button" className={btn.ghost} onClick={() => setPowerKey((k) => k + 1)}>
                {t("nightjarGallery.power.again")}
              </button>
            </div>
          </div>
        </Panel>
      </div>
    </main>
  );
}
