# Workplace-Helpdesk-Agent (POC)

Ein KI-Agent in Microsoft Copilot Studio, der typische Probleme mit virtuellen Desktops löst oder sauber an den Service Desk übergibt. Er greift über einen eigenen MCP-Server auf Daten aus Citrix CVAD zu und kann eine hängende Session nach Bestätigung selbst abmelden.

**Stand:** POC mit den Fällen 2 („Desktop nicht verfügbar“) und 5 („Session hängt“). Citrix-Daten sind simuliert, aber im Format des Broker PowerShell SDK.

Konzept: [Produkt- und Technikkonzept](https://claude.ai/artifact/41yRip8rdqY4Dh2mvpN5Bx)

## Aufbau

```
Copilot Studio Agent  (agent/)
        │  Streamable HTTP, x-api-key
        ▼
MCP-Server            (mcp-server/src/server.ts)
        │  neutrale Werkzeuge
        ▼
PlatformAdapter       (mcp-server/src/adapters/types.ts)
   ├── CitrixMockAdapter   ← jetzt, Daten aus mcp-server/data/citrix
   └── AvdAdapter          ← Roadmap
```

| Ordner | Inhalt |
| --- | --- |
| `agent/instructions.md` | Anweisungen für den Agenten in Copilot Studio |
| `agent/knowledge/` | Runbooks als Wissensquelle |
| `mcp-server/src/` | MCP-Server, Adapter, Audit-Log |
| `mcp-server/data/citrix/` | Simulierte Delivery Groups, VDAs, Sessions, Nutzer |
| `mcp-server/test/` | Tests pro Szenario |

## Werkzeuge

| Werkzeug | Stufe | Zweck |
| --- | --- | --- |
| `get_pool_capacity` | Lesen | Kapazität der Delivery Groups des Nutzers inkl. Einschätzung |
| `get_user_sessions` | Lesen | Offene Sessions des Nutzers |
| `logoff_session` | **Aktion** | Eigene Session abmelden, nur mit `confirmed=true`, wird protokolliert |
| `create_ticket_summary` | Entwurf | Übergabetext für den Service Desk, sendet nichts |

## Demo-Personas

| Nutzer | Fall | Erwartung |
| --- | --- | --- |
| `s.yilmaz` | 2 | Callcenter voll, 2 VDAs in Wartung → ehrlich sagen, übergeben |
| `j.wagner` | 2 | Entwicklung voll, Autoscale fährt hoch → später erneut versuchen |
| `a.berger` | 2 Gegenfall | Büro hat Kapazität → Problem liegt woanders, übergeben |
| `m.schmid` | 5 | Getrennte Session auf CTX-BUE-03 → nach Bestätigung abmelden |
| `t.keller` | 5 Gegenfall | Session auf nicht registriertem VDA → Abmeldung schlägt fehl, übergeben |

Der simulierte Zustand liegt im Speicher. Ein Neustart des Servers setzt die Demo zurück.

## Lokal starten

```bash
cd mcp-server
npm install
npm test                       # 10 Szenario-Tests
MCP_API_KEY=geheim npm run dev # http://localhost:3000/mcp
```

Umgebungsvariablen: `PORT` (3000), `MCP_API_KEY` (dringend setzen), `AUDIT_LOG_PATH` (optional, JSON Lines), `DATA_DIR` (optional).

## An Copilot Studio anbinden

Copilot Studio braucht einen öffentlich erreichbaren HTTPS-Endpunkt mit Streamable HTTP.

1. **Hosten:** Container bauen (`docker build -t workplace-helpdesk-mcp mcp-server`) und z. B. in Azure Container Apps betreiben, `MCP_API_KEY` als Secret setzen. Für einen schnellen Test reicht ein Tunnel zum lokalen Rechner.
2. **Agent anlegen:** In Copilot Studio einen Agenten erstellen, Generative Orchestration aktivieren, Text aus `agent/instructions.md` als Instructions einfügen.
3. **Wissen:** Die Dateien aus `agent/knowledge/` als Wissensquelle hochladen.
4. **MCP-Server hinzufügen:** Tools → Add a tool → Model Context Protocol. URL `https://<host>/mcp`, Authentifizierung „API key“ mit Header `x-api-key`.
5. **Testen:** Im Testfenster z. B. als `m.schmid` schreiben: „Mein Desktop hängt und ich komme nicht mehr rein.“

## Nächste Schritte

- Identität aus der Entra-Anmeldung (OAuth) statt Nutzername als Parameter
- Fälle 1, 3, 4, 6, 7
- Kanal Webseite für den Fall, dass der virtuelle Desktop nicht erreichbar ist
- AvdAdapter
