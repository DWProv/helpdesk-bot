import { createRemoteJWKSet, jwtVerify, errors as joseErrors, type JWTPayload, type JWTVerifyGetKey } from "jose";
import { InsufficientScopeError, InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { OAuthTokenVerifier } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";

/**
 * Prüfung von Zugriffstokens aus Microsoft Entra ID.
 *
 * Copilot Studio holt im Namen des angemeldeten Nutzers ein Token für die
 * API-App-Registrierung des MCP-Servers und schickt es als Bearer-Token mit.
 * Der Server prüft Signatur, Aussteller, Zielgruppe, Mandant und Scope und
 * liest daraus, wer der Nutzer ist. Der Agent kann diese Identität nicht ändern.
 */

export interface EntraConfig {
  /** Mandanten-ID (GUID) des Entra-Tenants */
  tenantId: string;
  /** Anwendungs-ID (Client-ID) der API-App-Registrierung des MCP-Servers */
  apiClientId: string;
  /** Delegierter Scope, den das Token tragen muss, z. B. access_as_user */
  requiredScope: string;
  /**
   * Claim mit dem Anmeldenamen. Ohne Angabe: upn, dann preferred_username,
   * dann unique_name (je nach Token-Version und Kontotyp).
   */
  identityClaim?: string;
  /**
   * Feste Zuordnung Entra-Anmeldename → Plattform-Nutzer, z. B. für Demo-Konten.
   * Schlüssel werden ohne Groß-/Kleinschreibung verglichen. Ohne Eintrag gilt
   * der Teil vor dem @ (m.schmid@contoso.com → m.schmid).
   */
  userMap?: Record<string, string>;
}

/** Was der Server nach der Prüfung über den Nutzer weiß (liegt in AuthInfo.extra). */
export interface VerifiedIdentity {
  /** Nutzername auf der Plattform, z. B. m.schmid */
  user: string;
  /** Anmeldename aus dem Token, z. B. m.schmid@contoso.com */
  upn: string;
  /** Objekt-ID des Nutzers in Entra */
  oid?: string;
}

export function entraIssuers(tenantId: string): string[] {
  return [`https://login.microsoftonline.com/${tenantId}/v2.0`, `https://sts.windows.net/${tenantId}/`];
}

export function entraAudiences(apiClientId: string): string[] {
  return [apiClientId, `api://${apiClientId}`];
}

export function entraJwks(tenantId: string): JWTVerifyGetKey {
  return createRemoteJWKSet(new URL(`https://login.microsoftonline.com/${tenantId}/discovery/v2.0/keys`));
}

/** "a@b=m.schmid, c@d=j.wagner" → { "a@b": "m.schmid", "c@d": "j.wagner" } */
export function parseUserMap(value: string | undefined): Record<string, string> {
  const map: Record<string, string> = {};
  for (const pair of (value ?? "").split(",")) {
    const [from, to] = pair.split("=").map((s) => s.trim());
    if (from && to) map[from.toLowerCase()] = to;
  }
  return map;
}

export function platformUserFor(upn: string, userMap: Record<string, string> = {}): string {
  const mapped = userMap[upn.toLowerCase()];
  if (mapped) return mapped;
  const at = upn.indexOf("@");
  return at > 0 ? upn.slice(0, at) : upn;
}

function stringClaim(payload: JWTPayload, name: string): string | undefined {
  const value = payload[name];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * Baut den Prüfer für requireBearerAuth aus dem MCP-SDK.
 * `keys` ist nur für Tests austauschbar, sonst die öffentlichen Schlüssel des Tenants.
 */
export function createEntraVerifier(config: EntraConfig, keys: JWTVerifyGetKey = entraJwks(config.tenantId)): OAuthTokenVerifier {
  const issuers = entraIssuers(config.tenantId);
  const audiences = entraAudiences(config.apiClientId);

  return {
    async verifyAccessToken(token: string): Promise<AuthInfo> {
      // Fehlertexte bleiben ASCII: Sie landen im Header WWW-Authenticate.
      let payload: JWTPayload;
      try {
        ({ payload } = await jwtVerify(token, keys, {
          issuer: issuers,
          audience: audiences,
          algorithms: ["RS256"],
          requiredClaims: ["exp", "tid"],
        }));
      } catch (err) {
        if (err instanceof joseErrors.JOSEError) {
          throw new InvalidTokenError(`Invalid token: ${err.code}`);
        }
        throw err;
      }

      if (payload.tid !== config.tenantId) {
        throw new InvalidTokenError("Token was issued for another tenant");
      }

      // Nur delegierte Tokens (im Namen eines Nutzers). App-Tokens haben kein scp.
      const scp = stringClaim(payload, "scp");
      if (!scp) {
        throw new InvalidTokenError("Token is not a delegated user token (no scp)");
      }

      const upn = config.identityClaim
        ? stringClaim(payload, config.identityClaim)
        : (stringClaim(payload, "upn") ?? stringClaim(payload, "preferred_username") ?? stringClaim(payload, "unique_name"));
      if (!upn) {
        throw new InvalidTokenError("Token has no user name claim");
      }

      const scopes = scp.split(" ").filter(Boolean);
      if (!scopes.includes(config.requiredScope)) {
        throw new InsufficientScopeError(`Token lacks scope ${config.requiredScope}`);
      }

      const identity: VerifiedIdentity = {
        user: platformUserFor(upn, config.userMap),
        upn,
        oid: stringClaim(payload, "oid"),
      };

      return {
        token,
        clientId: stringClaim(payload, "azp") ?? stringClaim(payload, "appid") ?? "unbekannt",
        scopes,
        expiresAt: payload.exp,
        extra: { identity },
      };
    },
  };
}

/** Liest die geprüfte Identität aus dem AuthInfo einer Anfrage. */
export function identityFrom(authInfo: AuthInfo | undefined): VerifiedIdentity | undefined {
  const identity = authInfo?.extra?.identity as VerifiedIdentity | undefined;
  return identity && typeof identity.user === "string" ? identity : undefined;
}
