/**
 * Plattformneutrale Typen. Der MCP-Server kennt nur diese Typen.
 * Jede Plattform (Citrix CVAD, später AVD) liefert sie über einen Adapter.
 *
 * Begriffe:
 *   Pool    = Citrix Delivery Group  | AVD Host Pool
 *   Host    = Citrix VDA / Maschine  | AVD Session Host
 */

export type HostState = "ready" | "full" | "maintenance" | "unregistered" | "starting" | "off";

export interface Host {
  name: string;
  pool: string;
  state: HostState;
  sessionCount: number;
  /** 0 bis 100, wie stark der Host ausgelastet ist */
  loadPercent: number;
}

export type PoolAssessment =
  | "available" // freie Kapazität vorhanden
  | "starting" // aktuell voll, aber Hosts fahren gerade hoch
  | "full" // voll, nichts fährt hoch
  | "unavailable"; // kein einziger Host betriebsbereit

export interface PoolCapacity {
  pool: string;
  platform: string;
  hostsTotal: number;
  hostsAcceptingSessions: number;
  hostsFull: number;
  hostsInMaintenance: number;
  hostsUnregistered: number;
  hostsStarting: number;
  sessionCount: number;
  autoscaleEnabled: boolean;
  assessment: PoolAssessment;
}

export type SessionState = "active" | "disconnected" | "connecting";

export interface UserSession {
  sessionId: string;
  user: string;
  host: string;
  pool: string;
  state: SessionState;
  startTime: string;
  stateSince: string;
  /** Ob der Host gerade erreichbar ist (wichtig für die Abmeldung) */
  hostResponsive: boolean;
}

export interface UserInfo {
  user: string;
  displayName: string;
  pools: string[];
}

export interface LogoffResult {
  ok: boolean;
  sessionId: string;
  host: string;
  message: string;
}

/** Schnittstelle, die jede Plattform umsetzen muss. */
export interface PlatformAdapter {
  readonly platform: string;
  getUser(user: string): Promise<UserInfo | undefined>;
  listPools(): Promise<string[]>;
  getPoolCapacity(pool: string): Promise<PoolCapacity | undefined>;
  getUserSessions(user: string): Promise<UserSession[]>;
  logoffSession(sessionId: string): Promise<LogoffResult>;
}
