import { timingSafeEqual } from "node:crypto";
import type { Request, Response, NextFunction, RequestHandler } from "express";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import type { OAuthTokenVerifier } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { PlatformAdapter } from "./adapters/types.js";
import type { AuditLog } from "./audit.js";
import { entraIssuers } from "./auth/entra.js";
import { createMcpServer, type IdentityMode } from "./server.js";

/**
 * Wie Anfragen an /mcp geschützt sind.
 *   entra  – Bearer-Token aus Entra ID, Identität kommt aus dem Token (Zielbild)
 *   apikey – fester Schlüssel im Header x-api-key, Demo-Modus mit Nutzer-Parameter
 *   none   – ungeschützt, nur lokal
 */
export type AuthOptions =
  | {
      mode: "entra";
      verifier: OAuthTokenVerifier;
      tenantId: string;
      apiClientId: string;
      requiredScope: string;
      /** Öffentliche Basis-URL, z. B. https://helpdesk-mcp.example.com, für die Metadaten nach RFC 9728 */
      publicUrl?: string;
    }
  | { mode: "apikey"; apiKey: string }
  | { mode: "none" };

export interface HttpOptions {
  adapter: PlatformAdapter;
  audit: AuditLog;
  auth: AuthOptions;
}

function apiKeyMatches(given: string | undefined, expected: string): boolean {
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function baseUrl(req: Request, publicUrl?: string): string {
  if (publicUrl) return publicUrl.replace(/\/$/, "");
  return `${req.protocol}://${req.get("host")}`;
}

/**
 * HTTP-Server mit Streamable-HTTP-Transport (den Copilot Studio voraussetzt).
 * Zustandslos: Jede Anfrage bekommt eine eigene MCP-Server-Instanz.
 * Der simulierte Adapter wird geteilt, damit eine Abmeldung sichtbar bleibt.
 */
export function createHttpApp({ adapter, audit, auth }: HttpOptions) {
  const app = createMcpExpressApp({ host: "0.0.0.0" });
  // Hinter Azure Container Apps o. Ä. kommt https über den Proxy.
  app.set("trust proxy", true);

  app.get("/healthz", (_req: Request, res: Response) => {
    res.json({ status: "ok", platform: adapter.platform, auth: auth.mode });
  });

  let guard: RequestHandler;
  let identity: IdentityMode;

  if (auth.mode === "entra") {
    identity = "token";
    const scope = `api://${auth.apiClientId}/${auth.requiredScope}`;

    // Protected Resource Metadata (RFC 9728): sagt Clients, wo sie ein Token holen.
    const metadata = (req: Request, res: Response) => {
      res.json({
        resource: `${baseUrl(req, auth.publicUrl)}/mcp`,
        authorization_servers: [entraIssuers(auth.tenantId)[0]],
        scopes_supported: [scope],
        bearer_methods_supported: ["header"],
        resource_name: "Workplace-Helpdesk MCP",
      });
    };
    app.get("/.well-known/oauth-protected-resource", metadata);
    app.get("/.well-known/oauth-protected-resource/mcp", metadata);

    // Den Scope prüft der Verifier. requiredScopes bliebe hier leer, weil die SDK
    // ihn sonst als Kurzname in den Header schreibt; Entra braucht api://…/scope.
    guard = requireBearerAuth({
      verifier: auth.verifier,
      resourceMetadataUrl: auth.publicUrl
        ? `${auth.publicUrl.replace(/\/$/, "")}/.well-known/oauth-protected-resource/mcp`
        : undefined,
    });
  } else if (auth.mode === "apikey") {
    identity = "parameter";
    guard = (req: Request, res: Response, next: NextFunction) => {
      if (apiKeyMatches(req.header("x-api-key") ?? undefined, auth.apiKey)) return next();
      res.status(401).json({ jsonrpc: "2.0", error: { code: -32001, message: "Unauthorized" }, id: null });
    };
  } else {
    identity = "parameter";
    guard = (_req, _res, next) => next();
  }

  app.post("/mcp", guard, async (req: Request, res: Response) => {
    const server = createMcpServer(adapter, audit, { identity });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      console.error("MCP request failed", err);
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null });
      }
    }
  });

  // Zustandsloser Server: GET (Event-Stream) und DELETE (Session beenden) gibt es nicht.
  const notAllowed = (_req: Request, res: Response) => {
    res.status(405).json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null });
  };
  app.get("/mcp", notAllowed);
  app.delete("/mcp", notAllowed);

  return app;
}
