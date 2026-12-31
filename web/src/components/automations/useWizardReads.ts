/** What an automation's fields choose from: templates, sessions, messengers, specialists. Read once
 *  where they are edited: the wizard (#2221) and the canvas's panel (#3033). */
import { useEffect, useState } from "react";

import { api } from "../../lib/api";
import type { ConnectorCatalog } from "../../lib/connectors";
import type { Session, Template, TemplateVariable } from "../../types/api";
import type { Specialist } from "../../types/specialists";

export interface WizardReads {
  templates: Template[] | null;
  variables: TemplateVariable[];
  sessions: Session[] | null;
  /** The messengers a "Send a message" action may use (#2248 P2), from Settings → HQ connectors. */
  connectors: ConnectorCatalog | null;
  /** The specialist pool, for "Run as a specialist" (#2222). `null` until read; `[]` if it can't be. */
  specialists: Specialist[] | null;
  /** The specialist read failed: "Run as a specialist" says so instead of "none on this agent". */
  specialistsFailed: boolean;
}

export function useWizardReads(): WizardReads {
  const [templates, setTemplates] = useState<Template[] | null>(null);
  const [variables, setVariables] = useState<TemplateVariable[]>([]);
  const [sessions, setSessions] = useState<Session[] | null>(null);
  const [specialists, setSpecialists] = useState<Specialist[] | null>(null);
  const [specialistsFailed, setSpecialistsFailed] = useState(false);
  const [connectors, setConnectors] = useState<ConnectorCatalog | null>(null);
  useEffect(() => {
    let live = true;
    api
      .templates()
      .then((r) => live && setTemplates(r.templates))
      .catch(() => live && setTemplates([]));
    api
      .templateVariables()
      .then((r) => live && setVariables(r.variables))
      .catch(() => undefined);
    api
      .sessions({ limit: 100 })
      .then((r) => live && setSessions(r.sessions))
      .catch(() => live && setSessions([]));
    Promise.resolve()
      .then(() => api.connectors())
      .then((r) => live && setConnectors(r))
      .catch(() => live && setConnectors({ catalog: [], instances: [], disclosure: "" }));
    Promise.resolve()
      .then(() => api.specialists())
      .then((r) => live && setSpecialists(Array.isArray(r?.specialists) ? r.specialists : []))
      .catch(() => {
        if (!live) return;
        setSpecialists([]);
        setSpecialistsFailed(true);
      });
    return () => {
      live = false;
    };
  }, []);
  return { templates, variables, sessions, connectors, specialists, specialistsFailed };
}
