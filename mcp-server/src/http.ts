import { timingSafeEqual } from "node:crypto";
import type { Request, Response, NextFunction } from "express";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { PlatformAdapter } from "./adapters/types.js";
import type { AuditLog } from "./audit.js";
import { createMcpServer } from "./server.js";

export interface HttpOptions {
  adapter: PlatformAdapter;
  audit: AuditLog;
  /** Wenn gesetzt, muss jeder Aufruf den Header x-api-key mit diesem Wert senden. */
  apiKey?: string;
}

function apiKeyMatches(given: string | undefined, expected: string): boolean {
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * HTTP-Server mit Streamable-HTTP-Transport (den Copilot Studio voraussetzt).
 * Zustandslos: Jede Anfrage bekommt eine eigene MCP-Server-Instanz.
 * Der simulierte Adapter wird geteilt, damit eine Abmeldung sichtbar bleibt.
 */
export function createHttpApp({ adapter, audit, apiKey }: HttpOptions) {
  const app = createMcpExpressApp({ host: "0.0.0.0" });

  app.get("/healthz", (_req: Request, res: Response) => {
    res.json({ status: "ok", platform: adapter.platform });
  });

  const requireApiKey = (req: Request, res: Response, next: NextFunction) => {
    if (!apiKey) return next();
    if (apiKeyMatches(req.header("x-api-key") ?? undefined, apiKey)) return next();
    res.status(401).json({ jsonrpc: "2.0", error: { code: -32001, message: "Unauthorized" }, id: null });
  };

  app.post("/mcp", requireApiKey, async (req: Request, res: Response) => {
    const server = createMcpServer(adapter, audit);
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
