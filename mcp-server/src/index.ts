import { CitrixMockAdapter } from "./adapters/citrix-mock.js";
import { AuditLog } from "./audit.js";
import { createHttpApp } from "./http.js";

const port = Number(process.env.PORT ?? 3000);
const apiKey = process.env.MCP_API_KEY;

if (!apiKey) {
  console.warn("WARNUNG: MCP_API_KEY ist nicht gesetzt. Der Server ist ohne Schutz erreichbar (nur lokal verwenden).");
}

const adapter = new CitrixMockAdapter(process.env.DATA_DIR);
const audit = new AuditLog(process.env.AUDIT_LOG_PATH);
const app = createHttpApp({ adapter, audit, apiKey });

app.listen(port, () => {
  console.log(`workplace-helpdesk-mcp läuft auf http://localhost:${port}/mcp (Plattform: ${adapter.platform})`);
});
