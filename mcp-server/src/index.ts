import { CitrixMockAdapter } from "./adapters/citrix-mock.js";
import { AuditLog } from "./audit.js";
import { createEntraVerifier, parseUserMap } from "./auth/entra.js";
import { createHttpApp, type AuthOptions } from "./http.js";

const env = process.env;
const port = Number(env.PORT ?? 3000);

function fail(message: string): never {
  console.error(`FEHLER: ${message}`);
  process.exit(1);
}

/** AUTH_MODE: entra | apikey | none. Ohne Angabe: entra, wenn ENTRA_TENANT_ID gesetzt ist, sonst apikey bzw. none. */
function authFromEnv(): AuthOptions {
  const mode = env.AUTH_MODE ?? (env.ENTRA_TENANT_ID ? "entra" : env.MCP_API_KEY ? "apikey" : "none");

  switch (mode) {
    case "entra": {
      const tenantId = env.ENTRA_TENANT_ID ?? fail("AUTH_MODE=entra braucht ENTRA_TENANT_ID.");
      const apiClientId = env.ENTRA_API_CLIENT_ID ?? fail("AUTH_MODE=entra braucht ENTRA_API_CLIENT_ID.");
      const requiredScope = env.ENTRA_REQUIRED_SCOPE ?? "access_as_user";
      const verifier = createEntraVerifier({
        tenantId,
        apiClientId,
        requiredScope,
        identityClaim: env.IDENTITY_CLAIM,
        userMap: parseUserMap(env.IDENTITY_MAP),
      });
      return { mode: "entra", verifier, tenantId, apiClientId, requiredScope, publicUrl: env.PUBLIC_URL };
    }
    case "apikey": {
      const apiKey = env.MCP_API_KEY ?? fail("AUTH_MODE=apikey braucht MCP_API_KEY.");
      console.warn("Demo-Modus: Der Agent übergibt den Nutzernamen selbst. Nur mit simulierten Daten verwenden.");
      return { mode: "apikey", apiKey };
    }
    case "none":
      console.warn("WARNUNG: Keine Anmeldung. Der Server ist ohne Schutz erreichbar (nur lokal verwenden).");
      return { mode: "none" };
    default:
      return fail(`Unbekannter AUTH_MODE '${mode}' (erlaubt: entra, apikey, none).`);
  }
}

const auth = authFromEnv();
const adapter = new CitrixMockAdapter(env.DATA_DIR);
const audit = new AuditLog(env.AUDIT_LOG_PATH);
const app = createHttpApp({ adapter, audit, auth });

app.listen(port, () => {
  console.log(`workplace-helpdesk-mcp läuft auf http://localhost:${port}/mcp (Plattform: ${adapter.platform}, Anmeldung: ${auth.mode})`);
});
