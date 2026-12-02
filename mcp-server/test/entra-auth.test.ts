import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair, type JWTPayload } from "jose";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CitrixMockAdapter } from "../src/adapters/citrix-mock.js";
import { AuditLog } from "../src/audit.js";
import { createEntraVerifier } from "../src/auth/entra.js";
import { createHttpApp } from "../src/http.js";

/**
 * Ende-zu-Ende über HTTP mit selbst signierten Tokens im Format von Entra ID.
 * Statt der Schlüssel des Tenants prüft der Server gegen einen lokalen Testschlüssel.
 */

const TENANT = "11111111-1111-1111-1111-111111111111";
const OTHER_TENANT = "22222222-2222-2222-2222-222222222222";
const API = "33333333-3333-3333-3333-333333333333";
const CLIENT = "44444444-4444-4444-4444-444444444444";
const SCOPE = "access_as_user";

let signKey: CryptoKey;
let foreignKey: CryptoKey;
let jwks: ReturnType<typeof createLocalJWKSet>;

before(async () => {
  const pair = await generateKeyPair("RS256");
  signKey = pair.privateKey;
  foreignKey = (await generateKeyPair("RS256")).privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: "test-key", alg: "RS256" };
  jwks = createLocalJWKSet({ keys: [jwk] });
});

interface TokenOptions {
  claims?: JWTPayload;
  issuer?: string;
  audience?: string;
  expiresIn?: string | number;
  key?: CryptoKey;
}

/** Delegiertes v2-Token für einen Nutzer, wie Copilot Studio es mitschickt. */
async function token(upn: string, o: TokenOptions = {}): Promise<string> {
  return new SignJWT({ tid: TENANT, scp: SCOPE, preferred_username: upn, oid: `oid-${upn}`, azp: CLIENT, ...o.claims })
    .setProtectedHeader({ alg: "RS256", kid: "test-key" })
    .setIssuer(o.issuer ?? `https://login.microsoftonline.com/${TENANT}/v2.0`)
    .setAudience(o.audience ?? API)
    .setIssuedAt()
    .setExpirationTime(o.expiresIn ?? "1h")
    .sign(o.key ?? signKey);
}

const servers: Server[] = [];
after(() => servers.forEach((s) => s.close()));

/** Frischer Server mit frischen Demo-Daten im Modus entra. */
async function startServer(userMap: Record<string, string> = {}) {
  const adapter = new CitrixMockAdapter();
  const audit = new AuditLog();
  const verifier = createEntraVerifier({ tenantId: TENANT, apiClientId: API, requiredScope: SCOPE, userMap }, jwks);
  const app = createHttpApp({
    adapter,
    audit,
    auth: { mode: "entra", verifier, tenantId: TENANT, apiClientId: API, requiredScope: SCOPE, publicUrl: "https://helpdesk.example" },
  });
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  servers.push(server);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, audit };
}

async function connect(base: string, bearer: string) {
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${bearer}` } },
  });
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(transport);

  const call = async (name: string, args: Record<string, unknown> = {}) => {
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
  return { client, call };
}

/** Roher Aufruf von /mcp, um Statuscodes ohne MCP-Client zu prüfen. */
async function rawInitialize(base: string, bearer?: string) {
  return fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "0" } },
    }),
  });
}

// --- Abgelehnte Anfragen -----------------------------------------------------

test("Ohne Token: 401 mit Verweis auf die Metadaten", async () => {
  const { base } = await startServer();
  const res = await rawInitialize(base);
  assert.equal(res.status, 401);
  assert.match(res.headers.get("www-authenticate") ?? "", /resource_metadata="https:\/\/helpdesk\.example\/\.well-known\/oauth-protected-resource\/mcp"/);
});

test("Abgelehnt: falsche Zielgruppe, anderer Tenant, abgelaufen, fremder Schlüssel, App-Token", async () => {
  const { base } = await startServer();
  const bad = {
    "falsche Zielgruppe": await token("m.schmid@contoso.com", { audience: "api://andere-app" }),
    "anderer Tenant": await token("m.schmid@contoso.com", {
      issuer: `https://login.microsoftonline.com/${OTHER_TENANT}/v2.0`,
      claims: { tid: OTHER_TENANT },
    }),
    "tid passt nicht zum Aussteller": await token("m.schmid@contoso.com", { claims: { tid: OTHER_TENANT } }),
    abgelaufen: await token("m.schmid@contoso.com", { expiresIn: Math.floor(Date.now() / 1000) - 60 }),
    "fremder Schlüssel": await token("m.schmid@contoso.com", { key: foreignKey }),
    "App-Token ohne Nutzer": await token("m.schmid@contoso.com", { claims: { scp: undefined, roles: ["Sessions.Manage"] } }),
  };
  for (const [name, t] of Object.entries(bad)) {
    const res = await rawInitialize(base, t);
    assert.equal(res.status, 401, name);
  }
});

test("Abgelehnt: Token ohne den nötigen Scope (403)", async () => {
  const { base } = await startServer();
  const res = await rawInitialize(base, await token("m.schmid@contoso.com", { claims: { scp: "User.Read" } }));
  assert.equal(res.status, 403);
});

// --- Identität aus dem Token -------------------------------------------------

test("Werkzeuge haben keinen Parameter für den Nutzer", async () => {
  const { base } = await startServer();
  const { client } = await connect(base, await token("m.schmid@contoso.com"));
  const { tools } = await client.listTools();
  assert.equal(tools.length, 4);
  for (const t of tools) {
    assert.equal(Object.hasOwn(t.inputSchema.properties ?? {}, "user"), false, t.name);
  }
});

test("Fall 5 mit Token: eigene Session sehen und abmelden, Protokoll mit Anmeldename", async () => {
  const { base, audit } = await startServer();
  const { call } = await connect(base, await token("m.schmid@contoso.com"));

  const sessions = await call("get_user_sessions");
  assert.equal(sessions.isError, false);
  assert.equal(sessions.data.user, "m.schmid");
  assert.equal(sessions.data.sessions[0].sessionId, "4711");

  const r = await call("logoff_session", { session_id: "4711", confirmed: true });
  assert.equal(r.isError, false);
  assert.equal(r.data.ok, true);

  assert.equal(audit.entries.length, 1);
  assert.deepEqual(
    { user: audit.entries[0]!.user, identity: audit.entries[0]!.identity, upn: audit.entries[0]!.upn, outcome: audit.entries[0]!.outcome },
    { user: "m.schmid", identity: "token", upn: "m.schmid@contoso.com", outcome: "ok" },
  );
});

test("Ein mitgeschickter Nutzername wird ignoriert: kein Abmelden fremder Sessions", async () => {
  const { base, audit } = await startServer();
  const { call } = await connect(base, await token("a.berger@contoso.com"));

  // a.berger gibt sich als m.schmid aus und will dessen Session 4711 abmelden.
  const r = await call("logoff_session", { user: "m.schmid", session_id: "4711", confirmed: true });
  assert.equal(r.isError, true);
  assert.match(r.text, /gehört nicht/);
  assert.equal(audit.entries[0]!.user, "a.berger");
  assert.equal(audit.entries[0]!.outcome, "denied");

  const sessions = await call("get_user_sessions", { user: "m.schmid" });
  assert.equal(sessions.data.user, "a.berger");
  assert.equal(sessions.data.sessionCount, 0);
});

test("Fall 2 mit Token: Kapazität der eigenen Pools", async () => {
  const { base } = await startServer();
  const { call } = await connect(base, await token("S.Yilmaz@contoso.com"));
  const r = await call("get_pool_capacity");
  assert.equal(r.data.user, "s.yilmaz");
  assert.equal(r.data.pools[0].assessment, "full");
});

test("Nutzer ohne Desktop bekommt eine klare Meldung", async () => {
  const { base } = await startServer();
  const { call } = await connect(base, await token("neu.mitarbeiter@contoso.com"));
  const r = await call("get_user_sessions");
  assert.equal(r.isError, true);
  assert.match(r.text, /neu\.mitarbeiter@contoso\.com/);
});

test("IDENTITY_MAP: Demo-Konto wird einer Persona zugeordnet", async () => {
  const { base } = await startServer({ "dennis@contoso.com": "m.schmid" });
  const { call } = await connect(base, await token("Dennis@contoso.com"));
  const r = await call("get_user_sessions");
  assert.equal(r.data.user, "m.schmid");
});

test("v1-Token (sts.windows.net, api://-Zielgruppe, upn) wird akzeptiert", async () => {
  const { base } = await startServer();
  const v1 = await token("ignored@contoso.com", {
    issuer: `https://sts.windows.net/${TENANT}/`,
    audience: `api://${API}`,
    claims: { preferred_username: undefined, upn: "j.wagner@contoso.com", appid: CLIENT, azp: undefined },
  });
  const { call } = await connect(base, v1);
  const r = await call("get_pool_capacity");
  assert.equal(r.data.user, "j.wagner");
});

test("Metadaten nach RFC 9728 zeigen auf den Entra-Tenant", async () => {
  const { base } = await startServer();
  const res = await fetch(`${base}/.well-known/oauth-protected-resource/mcp`);
  assert.equal(res.status, 200);
  const meta = (await res.json()) as Record<string, unknown>;
  assert.equal(meta.resource, "https://helpdesk.example/mcp");
  assert.deepEqual(meta.authorization_servers, [`https://login.microsoftonline.com/${TENANT}/v2.0`]);
  assert.deepEqual(meta.scopes_supported, [`api://${API}/${SCOPE}`]);
});
