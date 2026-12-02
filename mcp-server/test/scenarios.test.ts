import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CitrixMockAdapter } from "../src/adapters/citrix-mock.js";
import { AuditLog } from "../src/audit.js";
import { createMcpServer } from "../src/server.js";

/** Frischer Server mit frischen Demo-Daten pro Test, Demo-Modus (Nutzer als Parameter). */
async function setup() {
  const adapter = new CitrixMockAdapter();
  const audit = new AuditLog();
  const server = createMcpServer(adapter, audit, { identity: "parameter" });
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await server.connect(serverT);
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(clientT);

  const call = async (name: string, args: Record<string, unknown>) => {
    const res = (await client.callTool({ name, arguments: args })) as {
      content: { type: string; text: string }[];
      isError?: boolean;
    };
    const text = res.content[0]?.text ?? "";
    let data: any = text;
    try {
      data = JSON.parse(text);
    } catch {
      /* Fehlertext */
    }
    return { isError: Boolean(res.isError), data, text };
  };
  return { client, audit, call };
}

test("Werkzeuge sind registriert", async () => {
  const { client } = await setup();
  const { tools } = await client.listTools();
  assert.deepEqual(
    tools.map((t) => t.name).sort(),
    ["create_ticket_summary", "get_pool_capacity", "get_user_sessions", "logoff_session"],
  );
  const logoff = tools.find((t) => t.name === "logoff_session")!;
  assert.equal(logoff.annotations?.destructiveHint, true);
});

// --- Fall 2: Desktop momentan nicht verfügbar --------------------------------

test("Fall 2: Callcenter ist voll, nichts fährt hoch (s.yilmaz)", async () => {
  const { call } = await setup();
  const r = await call("get_pool_capacity", { user: "s.yilmaz" });
  assert.equal(r.isError, false);
  const pool = r.data.pools[0];
  assert.equal(pool.pool, "DG-Callcenter");
  assert.equal(pool.assessment, "full");
  assert.equal(pool.hostsInMaintenance, 2);
  assert.equal(pool.hostsFull, 2);
  assert.equal(pool.hostsAcceptingSessions, 0);
});

test("Fall 2: Entwicklung ist voll, Autoscale fährt hoch (j.wagner)", async () => {
  const { call } = await setup();
  const r = await call("get_pool_capacity", { user: "CORP\\j.wagner" });
  const pool = r.data.pools[0];
  assert.equal(pool.assessment, "starting");
  assert.equal(pool.hostsStarting, 1);
  assert.equal(pool.autoscaleEnabled, true);
});

test("Fall 2 Gegenfall: Büro hat freie Kapazität -> Übergabe (a.berger)", async () => {
  const { call } = await setup();
  const r = await call("get_pool_capacity", { user: "a.berger" });
  const pool = r.data.pools[0];
  assert.equal(pool.assessment, "available");
  assert.equal(pool.hostsAcceptingSessions, 4);
  assert.equal(pool.hostsUnregistered, 1);
  assert.match(pool.hint, /Service Desk/);
});

test("Fall 2: kein Zugriff auf fremden Pool", async () => {
  const { call } = await setup();
  const r = await call("get_pool_capacity", { user: "s.yilmaz", pool: "DG-Entwicklung" });
  assert.equal(r.isError, true);
});

// --- Fall 5: Session hängt ---------------------------------------------------

test("Fall 5: getrennte Session wird nach Bestätigung abgemeldet (m.schmid)", async () => {
  const { call, audit } = await setup();

  const before = await call("get_user_sessions", { user: "m.schmid" });
  assert.equal(before.data.sessionCount, 1);
  const s = before.data.sessions[0];
  assert.equal(s.state, "disconnected");
  assert.equal(s.hostResponsive, true);

  const r = await call("logoff_session", { user: "m.schmid", session_id: s.sessionId, confirmed: true });
  assert.equal(r.isError, false);
  assert.equal(r.data.ok, true);

  const after = await call("get_user_sessions", { user: "m.schmid" });
  assert.equal(after.data.sessionCount, 0);

  assert.equal(audit.entries.length, 1);
  assert.equal(audit.entries[0]!.outcome, "ok");
});

test("Fall 5: ohne Bestätigung wird abgelehnt und protokolliert", async () => {
  const { call, audit } = await setup();
  const r = await call("logoff_session", { user: "m.schmid", session_id: "4711", confirmed: false });
  assert.equal(r.isError, true);
  assert.equal(audit.entries[0]!.outcome, "denied");

  const still = await call("get_user_sessions", { user: "m.schmid" });
  assert.equal(still.data.sessionCount, 1);
});

test("Fall 5: fremde Session darf nicht abgemeldet werden", async () => {
  const { call, audit } = await setup();
  // 4713 gehört k.huber
  const r = await call("logoff_session", { user: "m.schmid", session_id: "4713", confirmed: true });
  assert.equal(r.isError, true);
  assert.match(r.text, /gehört nicht/);
  assert.equal(audit.entries[0]!.outcome, "denied");
});

test("Fall 5 Gegenfall: VDA reagiert nicht -> Abmeldung schlägt fehl (t.keller)", async () => {
  const { call, audit } = await setup();
  const sessions = await call("get_user_sessions", { user: "t.keller" });
  assert.equal(sessions.data.sessions[0].hostResponsive, false);

  const r = await call("logoff_session", { user: "t.keller", session_id: "4712", confirmed: true });
  assert.equal(r.isError, true);
  assert.match(r.text, /Service Desk/);
  assert.equal(audit.entries[0]!.outcome, "failed");
});

// --- Übergabe ----------------------------------------------------------------

test("Ticket-Zusammenfassung ist ein Entwurf mit allen Angaben", async () => {
  const { call } = await setup();
  const r = await call("create_ticket_summary", {
    user: "t.keller",
    case_number: 5,
    problem: "Ich komme nicht mehr in meinen Desktop, er hängt.",
    steps_tried: ["Offene Sessions geprüft", "Abmeldung versucht, VDA reagiert nicht"],
    diagnostics: "Session 4712 auf CTX-BUE-05, VDA Unregistered",
  });
  assert.equal(r.data.draft, true);
  assert.match(r.data.ticketText, /Tanja Keller/);
  assert.match(r.data.ticketText, /CTX-BUE-05/);
});
