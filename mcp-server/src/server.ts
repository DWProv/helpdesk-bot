import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { PlatformAdapter, PoolCapacity, UserInfo } from "./adapters/types.js";
import type { AuditLog } from "./audit.js";
import { identityFrom } from "./auth/entra.js";

/**
 * Registriert die MCP-Werkzeuge. Drei Stufen (siehe Konzept, Abschnitt Governance):
 *   Lesen   – ändert nichts           (readOnlyHint)
 *   Entwurf – bereitet vor, sendet nichts
 *   Aktion  – ändert etwas, nur mit confirmed=true, wird protokolliert
 *
 * Identität, zwei Modi:
 *   token     – Der Nutzer kommt aus dem geprüften Entra-Token der Anfrage.
 *               Die Werkzeuge haben keinen Parameter für den Nutzer, der Agent
 *               kann also nicht für jemand anderen fragen oder handeln.
 *   parameter – Demo-Modus ohne Anmeldung: Der Agent übergibt den Nutzernamen.
 *               Nur für simulierte Daten, nie gegen eine echte Umgebung.
 */

export type IdentityMode = "token" | "parameter";

export interface ServerOptions {
  identity: IdentityMode;
}

const userParam = z
  .string()
  .min(1)
  .describe("Anmeldename des Nutzers, z. B. m.schmid oder CORP\\m.schmid. Nur im Demo-Modus ohne Anmeldung.");

type Who = { ok: true; info: UserInfo; upn?: string } | { ok: false; message: string };

function json(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

function error(message: string) {
  return { content: [{ type: "text" as const, text: message }], isError: true };
}

const assessmentHint: Record<PoolCapacity["assessment"], string> = {
  available: "Es ist freie Kapazität vorhanden. Wenn der Start trotzdem scheitert, an den Service Desk übergeben.",
  starting: "Der Pool ist gerade voll, Autoscale fährt aber weitere Hosts hoch. Nutzer bitten, es in einigen Minuten erneut zu versuchen.",
  full: "Der Pool ist voll und es fahren keine weiteren Hosts hoch. Ehrlich sagen und an den Service Desk übergeben.",
  unavailable: "Kein Host ist betriebsbereit. Vermutlich Störung, sofort an den Service Desk übergeben.",
};

export function createMcpServer(adapter: PlatformAdapter, audit: AuditLog, options: ServerOptions): McpServer {
  const server = new McpServer({ name: "workplace-helpdesk-mcp", version: "0.2.0" });
  const mode = options.identity;

  // Im Token-Modus gibt es den Parameter gar nicht, nicht nur optional.
  const userShape = (mode === "parameter" ? { user: userParam } : {}) as { user: typeof userParam };

  /** Wer fragt? Aus dem Token oder, im Demo-Modus, aus dem Parameter. */
  async function whoIs(args: { user?: string }, extra: { authInfo?: AuthInfo }): Promise<Who> {
    if (mode === "token") {
      const id = identityFrom(extra.authInfo);
      if (!id) return { ok: false, message: "Nicht angemeldet: Die Anfrage trägt keine geprüfte Identität." };
      const info = await adapter.getUser(id.user);
      if (!info) return { ok: false, message: `Für ${id.upn} ist kein virtueller Desktop eingerichtet.` };
      return { ok: true, info, upn: id.upn };
    }
    if (!args.user) return { ok: false, message: "Der Anmeldename fehlt." };
    const info = await adapter.getUser(args.user);
    if (!info) return { ok: false, message: `Nutzer '${args.user}' ist nicht bekannt.` };
    return { ok: true, info };
  }

  // --- Lesen ---------------------------------------------------------------

  server.registerTool(
    "get_pool_capacity",
    {
      title: "Kapazität eines Desktop-Pools abfragen",
      description:
        "Liefert für einen Pool (Citrix Delivery Group / AVD Host Pool) die Zahl der Hosts, die neue Sessions annehmen, " +
        "die voll sind, im Wartungsmodus, nicht registriert oder gerade am Hochfahren, plus eine Einschätzung. " +
        "Ohne 'pool' werden alle Pools des Nutzers geprüft. Für Fall 2: 'Desktop momentan nicht verfügbar'.",
      inputSchema: { ...userShape, pool: z.string().optional().describe("Name des Pools, optional") },
      annotations: { readOnlyHint: true },
    },
    async ({ user, pool }, extra) => {
      const who = await whoIs({ user }, extra);
      if (!who.ok) return error(who.message);
      const { info } = who;

      const pools = pool ? [pool] : info.pools;
      const results = [];
      for (const p of pools) {
        if (!info.pools.some((x) => x.toLowerCase() === p.toLowerCase())) {
          return error(`Der Nutzer hat keinen Zugriff auf den Pool '${p}'.`);
        }
        const cap = await adapter.getPoolCapacity(p);
        if (cap) results.push({ ...cap, hint: assessmentHint[cap.assessment] });
      }
      return json({ user: info.user, pools: results });
    },
  );

  server.registerTool(
    "get_user_sessions",
    {
      title: "Sessions eines Nutzers abfragen",
      description:
        "Listet die offenen Sessions des Nutzers mit Zustand (active, disconnected, connecting), Host, Startzeit " +
        "und ob der Host erreichbar ist. Für Fall 3, 4 und 5.",
      inputSchema: { ...userShape },
      annotations: { readOnlyHint: true },
    },
    async ({ user }, extra) => {
      const who = await whoIs({ user }, extra);
      if (!who.ok) return error(who.message);
      const { info } = who;
      const sessions = await adapter.getUserSessions(info.user);
      return json({ user: info.user, sessionCount: sessions.length, sessions });
    },
  );

  // --- Aktion --------------------------------------------------------------

  server.registerTool(
    "logoff_session",
    {
      title: "Eigene Session abmelden",
      description:
        "Meldet eine Session des Nutzers ab. AKTION: Vorher dem Nutzer Session, Host und Folgen nennen " +
        "('ungespeicherte Arbeit in dieser Session geht verloren') und eine ausdrückliche Bestätigung einholen. " +
        "Nur mit confirmed=true aufrufen. Funktioniert nur für Sessions, die dem Nutzer selbst gehören.",
      inputSchema: {
        ...userShape,
        session_id: z.string().min(1).describe("sessionId aus get_user_sessions"),
        confirmed: z.boolean().describe("true nur, wenn der Nutzer die Abmeldung ausdrücklich bestätigt hat"),
      },
      annotations: { destructiveHint: true, idempotentHint: false },
    },
    async ({ user, session_id, confirmed }, extra) => {
      const who = await whoIs({ user }, extra);
      if (!who.ok) {
        audit.record({ tool: "logoff_session", user: user ?? "unbekannt", identity: mode, target: session_id, outcome: "denied", detail: who.message });
        return error(who.message);
      }
      const { info } = who;
      const by = { user: info.user, identity: mode, ...(who.upn ? { upn: who.upn } : {}) };

      if (!confirmed) {
        audit.record({ tool: "logoff_session", ...by, target: session_id, outcome: "denied", detail: "keine Bestätigung" });
        return error("Abgelehnt: Die Abmeldung braucht eine ausdrückliche Bestätigung des Nutzers (confirmed=true).");
      }

      const own = (await adapter.getUserSessions(info.user)).find((s) => s.sessionId === session_id);
      if (!own) {
        audit.record({ tool: "logoff_session", ...by, target: session_id, outcome: "denied", detail: "Session gehört nicht dem Nutzer" });
        return error("Abgelehnt: Diese Session gehört nicht zum angemeldeten Nutzer.");
      }

      const result = await adapter.logoffSession(session_id);
      audit.record({
        tool: "logoff_session",
        ...by,
        target: `${session_id}@${result.host}`,
        outcome: result.ok ? "ok" : "failed",
        detail: result.message,
      });

      if (!result.ok) {
        return error(`${result.message} Bitte an den Service Desk übergeben (create_ticket_summary).`);
      }
      return json({ ...result, next: "Nutzer bitten, sich jetzt neu anzumelden." });
    },
  );

  // --- Entwurf -------------------------------------------------------------

  server.registerTool(
    "create_ticket_summary",
    {
      title: "Ticket-Zusammenfassung für den Service Desk vorbereiten",
      description:
        "Erstellt einen Entwurf für die Übergabe an den Service Desk: Problem in Nutzersicht, bereits versuchte Schritte " +
        "und Diagnosedaten. ENTWURF: Es wird nichts gesendet und kein Ticket angelegt.",
      inputSchema: {
        ...userShape,
        case_number: z.number().int().min(1).max(7).describe("Fallnummer aus dem Konzept (1 bis 7)"),
        problem: z.string().min(1).describe("Problem in den Worten des Nutzers"),
        steps_tried: z.array(z.string()).default([]).describe("Was der Agent mit dem Nutzer schon versucht hat"),
        diagnostics: z.string().default("").describe("Relevante Ergebnisse der Werkzeuge, kurz"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ user, case_number, problem, steps_tried, diagnostics }, extra) => {
      const who = await whoIs({ user }, extra);
      const name = who.ok ? `${who.info.displayName} (${who.upn ?? who.info.user})` : (user ?? "unbekannt");
      const lines = [
        `Betreff: Fall ${case_number}: ${problem.slice(0, 80)}`,
        "",
        `Nutzer: ${name}`,
        `Plattform: ${adapter.platform}`,
        `Problem (Nutzersicht): ${problem}`,
        "",
        "Bereits versucht:",
        ...(steps_tried.length ? steps_tried.map((s) => `- ${s}`) : ["- nichts"]),
        "",
        "Diagnose:",
        diagnostics || "- keine",
        "",
        "Erstellt vom Workplace-Helpdesk-Agent (Entwurf, nicht gesendet).",
      ];
      return json({ draft: true, ticketText: lines.join("\n") });
    },
  );

  return server;
}
