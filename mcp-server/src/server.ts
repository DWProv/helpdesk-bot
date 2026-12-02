import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { PlatformAdapter, PoolCapacity } from "./adapters/types.js";
import { AuditLog } from "./audit.js";

/**
 * Registriert die MCP-Werkzeuge. Drei Stufen (siehe Konzept, Abschnitt Governance):
 *   Lesen   – ändert nichts           (readOnlyHint)
 *   Entwurf – bereitet vor, sendet nichts
 *   Aktion  – ändert etwas, nur mit confirmed=true, wird protokolliert
 *
 * POC-Hinweis zur Identität: Im POC übergibt der Agent den Benutzernamen als
 * Parameter. Im Zielbild kommt die Identität aus der Entra-Anmeldung (OAuth),
 * und der Parameter entfällt. Bis dahin ist der Server nur für Demo-Daten gedacht.
 */

const userParam = z
  .string()
  .min(1)
  .describe("Anmeldename des Nutzers, z. B. m.schmid oder CORP\\m.schmid. Im POC vom Agenten übergeben.");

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

export function createMcpServer(adapter: PlatformAdapter, audit: AuditLog): McpServer {
  const server = new McpServer({ name: "workplace-helpdesk-mcp", version: "0.1.0" });

  // --- Lesen ---------------------------------------------------------------

  server.registerTool(
    "get_pool_capacity",
    {
      title: "Kapazität eines Desktop-Pools abfragen",
      description:
        "Liefert für einen Pool (Citrix Delivery Group / AVD Host Pool) die Zahl der Hosts, die neue Sessions annehmen, " +
        "die voll sind, im Wartungsmodus, nicht registriert oder gerade am Hochfahren, plus eine Einschätzung. " +
        "Ohne 'pool' werden alle Pools des Nutzers geprüft. Für Fall 2: 'Desktop momentan nicht verfügbar'.",
      inputSchema: { user: userParam, pool: z.string().optional().describe("Name des Pools, optional") },
      annotations: { readOnlyHint: true },
    },
    async ({ user, pool }) => {
      const info = await adapter.getUser(user);
      if (!info) return error(`Nutzer '${user}' ist nicht bekannt.`);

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
      inputSchema: { user: userParam },
      annotations: { readOnlyHint: true },
    },
    async ({ user }) => {
      const info = await adapter.getUser(user);
      if (!info) return error(`Nutzer '${user}' ist nicht bekannt.`);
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
        user: userParam,
        session_id: z.string().min(1).describe("sessionId aus get_user_sessions"),
        confirmed: z.boolean().describe("true nur, wenn der Nutzer die Abmeldung ausdrücklich bestätigt hat"),
      },
      annotations: { destructiveHint: true, idempotentHint: false },
    },
    async ({ user, session_id, confirmed }) => {
      const info = await adapter.getUser(user);
      if (!info) return error(`Nutzer '${user}' ist nicht bekannt.`);

      if (!confirmed) {
        audit.record({ tool: "logoff_session", user: info.user, target: session_id, outcome: "denied", detail: "keine Bestätigung" });
        return error("Abgelehnt: Die Abmeldung braucht eine ausdrückliche Bestätigung des Nutzers (confirmed=true).");
      }

      const own = (await adapter.getUserSessions(info.user)).find((s) => s.sessionId === session_id);
      if (!own) {
        audit.record({ tool: "logoff_session", user: info.user, target: session_id, outcome: "denied", detail: "Session gehört nicht dem Nutzer" });
        return error("Abgelehnt: Diese Session gehört nicht zum angemeldeten Nutzer.");
      }

      const result = await adapter.logoffSession(session_id);
      audit.record({
        tool: "logoff_session",
        user: info.user,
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
        user: userParam,
        case_number: z.number().int().min(1).max(7).describe("Fallnummer aus dem Konzept (1 bis 7)"),
        problem: z.string().min(1).describe("Problem in den Worten des Nutzers"),
        steps_tried: z.array(z.string()).default([]).describe("Was der Agent mit dem Nutzer schon versucht hat"),
        diagnostics: z.string().default("").describe("Relevante Ergebnisse der Werkzeuge, kurz"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ user, case_number, problem, steps_tried, diagnostics }) => {
      const info = await adapter.getUser(user);
      const name = info ? `${info.displayName} (${info.user})` : user;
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
