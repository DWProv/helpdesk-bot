# Workplace-Helpdesk-Agent (POC)

Ein KI-Agent in Microsoft Copilot Studio, der typische Probleme mit virtuellen Desktops löst oder sauber an den Service Desk übergibt. Er greift über einen eigenen MCP-Server auf Daten aus Citrix CVAD zu und kann eine hängende Session nach Bestätigung selbst abmelden.

**Stand:** POC mit den Fällen 2 („Desktop nicht verfügbar“) und 5 („Session hängt“). Citrix-Daten sind simuliert, aber im Format des Broker PowerShell SDK.

Konzept: [Produkt- und Technikkonzept](https://claude.ai/artifact/41yRip8rdqY4Dh2mvpN5Bx)

## Aufbau

```
Copilot Studio Agent  (agent/)
        │  Streamable HTTP, Bearer-Token aus Entra ID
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
| `mcp-server/src/` | MCP-Server, Adapter, Token-Prüfung, Audit-Log |
| `mcp-server/data/citrix/` | Simulierte Delivery Groups, VDAs, Sessions, Nutzer |
| `mcp-server/test/` | Tests pro Szenario |

## Werkzeuge

| Werkzeug | Stufe | Zweck |
| --- | --- | --- |
| `get_pool_capacity` | Lesen | Kapazität der Delivery Groups des Nutzers inkl. Einschätzung |
| `get_user_sessions` | Lesen | Offene Sessions des Nutzers |
| `logoff_session` | **Aktion** | Eigene Session abmelden, nur mit `confirmed=true`, wird protokolliert |
| `create_ticket_summary` | Entwurf | Übergabetext für den Service Desk, sendet nichts |

Kein Werkzeug hat einen Parameter für den Nutzer. Der Server liest ihn aus dem geprüften Token der Anfrage. Der Agent kann also nicht für jemand anderen fragen oder abmelden, auch wenn ein Nutzer sich im Chat als jemand anderes ausgibt.

## Anmeldung

| `AUTH_MODE` | Wer ist der Nutzer? | Wofür |
| --- | --- | --- |
| `entra` | Aus dem Entra-Token (`upn` bzw. `preferred_username`) | Zielbild, Copilot Studio mit OAuth 2.0 |
| `apikey` | Parameter `user`, vom Agenten übergeben | Demo ohne Tenant, nur simulierte Daten |
| `none` | Parameter `user` | Nur lokal |

Ohne `AUTH_MODE` gilt `entra`, sobald `ENTRA_TENANT_ID` gesetzt ist, sonst `apikey` mit `MCP_API_KEY`, sonst `none`.

Im Modus `entra` prüft der Server Signatur (Schlüssel des Tenants), Aussteller, Zielgruppe, Mandant, Ablauf und den Scope. Tokens nur für eine App ohne Nutzer (ohne `scp`) lehnt er ab. Es gehen v1- und v2-Tokens. Aus dem Anmeldenamen wird der Plattform-Nutzer: der Teil vor dem @ (`m.schmid@contoso.com` → `m.schmid`) oder ein Eintrag aus `IDENTITY_MAP`. Das Protokoll enthält Plattform-Nutzer und Anmeldenamen.

Unter `/.well-known/oauth-protected-resource/mcp` liegen die Metadaten nach RFC 9728, damit MCP-Clients den Tenant und den Scope finden.

## Demo-Personas

| Nutzer | Fall | Erwartung |
| --- | --- | --- |
| `s.yilmaz` | 2 | Callcenter voll, 2 VDAs in Wartung → ehrlich sagen, übergeben |
| `j.wagner` | 2 | Entwicklung voll, Autoscale fährt hoch → später erneut versuchen |
| `a.berger` | 2 Gegenfall | Büro hat Kapazität → Problem liegt woanders, übergeben |
| `m.schmid` | 5 | Getrennte Session auf CTX-BUE-03 → nach Bestätigung abmelden |
| `t.keller` | 5 Gegenfall | Session auf nicht registriertem VDA → Abmeldung schlägt fehl, übergeben |

Der simulierte Zustand liegt im Speicher. Ein Neustart des Servers setzt die Demo zurück.

Mit Entra: Im Test-Tenant je Persona einen Nutzer anlegen (z. B. `m.schmid@<tenant>.onmicrosoft.com`) oder das eigene Konto per `IDENTITY_MAP` einer Persona zuordnen.

## Lokal starten

```bash
cd mcp-server
npm install
npm test                                   # 21 Tests: Szenarien und Token-Prüfung
AUTH_MODE=apikey MCP_API_KEY=geheim npm run dev   # Demo-Modus, http://localhost:3000/mcp
```

Umgebungsvariablen:

| Variable | Bedeutung |
| --- | --- |
| `PORT` | Port, Standard 3000 |
| `AUTH_MODE` | `entra`, `apikey` oder `none` |
| `ENTRA_TENANT_ID` | Mandanten-ID (GUID) |
| `ENTRA_API_CLIENT_ID` | Anwendungs-ID der API-App-Registrierung |
| `ENTRA_REQUIRED_SCOPE` | Scope, den das Token tragen muss, Standard `access_as_user` |
| `PUBLIC_URL` | Öffentliche Basis-URL, z. B. `https://helpdesk-mcp.example.com`, für die Metadaten |
| `IDENTITY_CLAIM` | Optional anderer Claim für den Anmeldenamen |
| `IDENTITY_MAP` | Optional, z. B. `dennis@contoso.com=m.schmid,anna@contoso.com=a.berger` |
| `MCP_API_KEY` | Schlüssel im Modus `apikey` |
| `AUDIT_LOG_PATH` | Optional, JSON Lines |
| `DATA_DIR` | Optional, eigene Demo-Daten |

## An Copilot Studio anbinden

Copilot Studio braucht einen öffentlich erreichbaren HTTPS-Endpunkt mit Streamable HTTP.

### 1. Hosten

Container bauen (`docker build -t workplace-helpdesk-mcp mcp-server`) und z. B. in Azure Container Apps betreiben. `ENTRA_TENANT_ID`, `ENTRA_API_CLIENT_ID` und `PUBLIC_URL` setzen.

### 2. App-Registrierungen in Entra ID

**API des MCP-Servers** („Helpdesk MCP API“, nur dieser Tenant):
1. Unter *Expose an API* die Application ID URI `api://<api-client-id>` setzen.
2. Scope `access_as_user` anlegen (Zustimmung durch Admins und Nutzer).
3. Die Anwendungs-ID ist `ENTRA_API_CLIENT_ID`.

**Client für Copilot Studio** („Helpdesk Copilot Studio“, nur dieser Tenant):
1. Ein Client-Secret anlegen.
2. Unter *API permissions* die delegierte Berechtigung *Helpdesk MCP API → access_as_user* hinzufügen und die Admin-Zustimmung erteilen.
3. Die Redirect-URI kommt aus Copilot Studio (Schritt 3) und wird als Plattform *Web* eingetragen.

### 3. Agent und Werkzeug in Copilot Studio

1. Agenten erstellen, Generative Orchestration aktivieren, Text aus `agent/instructions.md` als Instructions einfügen.
2. Die Dateien aus `agent/knowledge/` als Wissensquelle hochladen.
3. *Tools → Add a tool → Model Context Protocol*, URL `https://<host>/mcp`, Authentifizierung *OAuth 2.0*, Typ *Manual*:

   | Feld | Wert |
   | --- | --- |
   | Client ID / Secret | aus „Helpdesk Copilot Studio“ |
   | Authorization URL | `https://login.microsoftonline.com/<tenant-id>/oauth2/v2.0/authorize` |
   | Token URL | `https://login.microsoftonline.com/<tenant-id>/oauth2/v2.0/token` |
   | Refresh URL | wie Token URL |
   | Scopes | `api://<api-client-id>/access_as_user offline_access` |

4. Die Redirect-URL, die Copilot Studio danach anzeigt, in der Client-App eintragen.
5. Beim ersten Werkzeugaufruf meldet sich der Nutzer für die Verbindung an. Danach schickt Copilot Studio sein Token mit.

Die Feldnamen in Copilot Studio ändern sich öfter. Bei Abweichungen gilt die Microsoft-Doku zu MCP mit OAuth 2.0.

### 4. Testen

Als Test-Nutzer `m.schmid` anmelden und schreiben: „Mein Desktop hängt und ich komme nicht mehr rein.“ Der Agent fragt nicht nach dem Namen, zeigt die getrennte Session auf CTX-BUE-03 und meldet sie nach einem Ja ab.

**Ohne Tenant:** `AUTH_MODE=apikey`, im Werkzeug Authentifizierung *API key* mit Header `x-api-key`, und in den Instructions den Demo-Abschnitt zur Identität verwenden.

## Nächste Schritte

- Bestätigung vor dem Abmelden per Button (Adaptive Card) statt nur `confirmed=true`
- Gesprächstests pro Persona in Copilot Studio
- Fälle 1, 3, 4, 6, 7
- Kanal Webseite für den Fall, dass der virtuelle Desktop nicht erreichbar ist
- AvdAdapter
