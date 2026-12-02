import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import type {
  Host,
  HostState,
  LogoffResult,
  PlatformAdapter,
  PoolAssessment,
  PoolCapacity,
  SessionState,
  UserInfo,
  UserSession,
} from "./types.js";

/**
 * Simulierter Citrix-CVAD-Adapter.
 *
 * Die JSON-Dateien in data/citrix haben dieselben Felder wie die Ausgaben des
 * Broker PowerShell SDK (Get-BrokerDesktopGroup, Get-BrokerMachine,
 * Get-BrokerSession). Für eine echte Umgebung wird nur das Laden der Daten
 * ersetzt, die Übersetzung in neutrale Typen bleibt gleich.
 */

// --- Rohformate wie im Broker SDK -------------------------------------------

interface BrokerDesktopGroup {
  Uid: number;
  Name: string;
  Description?: string;
  DesktopKind: "Shared" | "Private";
  SessionSupport: "MultiSession" | "SingleSession";
  InMaintenanceMode: boolean;
  AutoscalingEnabled: boolean;
}

interface BrokerMachine {
  MachineName: string;
  DesktopGroupName: string;
  RegistrationState: "Registered" | "Unregistered" | "Initializing" | "AgentError";
  InMaintenanceMode: boolean;
  PowerState: "On" | "Off" | "TurningOn" | "TurningOff" | "Unknown";
  SessionCount: number;
  /** 0 bis 10000, 10000 = voll (Load Evaluator) */
  LoadIndex: number;
}

interface BrokerSession {
  Uid: number;
  UserName: string;
  MachineName: string;
  DesktopGroupName: string;
  SessionState: "Active" | "Disconnected" | "Connected" | "PreparingSession";
  StartTime: string;
  SessionStateChangeTime: string;
}

interface DirectoryUser {
  UserName: string;
  DisplayName: string;
  DesktopGroups: string[];
}

const FULL_LOAD_INDEX = 10000;

// --- Hilfsfunktionen ---------------------------------------------------------

const defaultDataDir = fileURLToPath(new URL("../../data/citrix", import.meta.url));

function loadJson<T>(dir: string, file: string): T {
  return JSON.parse(readFileSync(path.join(dir, file), "utf8")) as T;
}

/** "CORP\\m.schmid" und "m.schmid" werden gleich behandelt. */
export function normalizeUser(user: string): string {
  const trimmed = user.trim().toLowerCase();
  const idx = trimmed.lastIndexOf("\\");
  return idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
}

function shortHost(machineName: string): string {
  const idx = machineName.lastIndexOf("\\");
  return idx >= 0 ? machineName.slice(idx + 1) : machineName;
}

export function hostStateOf(m: BrokerMachine): HostState {
  if (m.InMaintenanceMode) return "maintenance";
  if (m.PowerState === "Off") return "off";
  if (m.PowerState === "TurningOn") return "starting";
  if (m.RegistrationState !== "Registered") return "unregistered";
  if (m.LoadIndex >= FULL_LOAD_INDEX) return "full";
  return "ready";
}

function sessionStateOf(s: BrokerSession): SessionState {
  switch (s.SessionState) {
    case "Active":
      return "active";
    case "Disconnected":
      return "disconnected";
    default:
      return "connecting";
  }
}

// --- Adapter -----------------------------------------------------------------

export class CitrixMockAdapter implements PlatformAdapter {
  readonly platform = "citrix-cvad";

  private groups: BrokerDesktopGroup[];
  private machines: BrokerMachine[];
  private sessions: BrokerSession[];
  private users: DirectoryUser[];

  constructor(dataDir: string = defaultDataDir) {
    this.groups = loadJson(dataDir, "desktop-groups.json");
    this.machines = loadJson(dataDir, "machines.json");
    this.sessions = loadJson(dataDir, "sessions.json");
    this.users = loadJson(dataDir, "users.json");
  }

  async getUser(user: string): Promise<UserInfo | undefined> {
    const u = this.users.find((x) => normalizeUser(x.UserName) === normalizeUser(user));
    if (!u) return undefined;
    return { user: normalizeUser(u.UserName), displayName: u.DisplayName, pools: [...u.DesktopGroups] };
  }

  async listPools(): Promise<string[]> {
    return this.groups.map((g) => g.Name);
  }

  async getHosts(pool: string): Promise<Host[]> {
    return this.machines
      .filter((m) => m.DesktopGroupName === pool)
      .map((m) => ({
        name: shortHost(m.MachineName),
        pool: m.DesktopGroupName,
        state: hostStateOf(m),
        sessionCount: m.SessionCount,
        loadPercent: Math.round((m.LoadIndex / FULL_LOAD_INDEX) * 100),
      }));
  }

  async getPoolCapacity(pool: string): Promise<PoolCapacity | undefined> {
    const group = this.groups.find((g) => g.Name.toLowerCase() === pool.toLowerCase());
    if (!group) return undefined;

    const hosts = await this.getHosts(group.Name);
    const count = (s: HostState) => hosts.filter((h) => h.state === s).length;

    const accepting = group.InMaintenanceMode ? 0 : count("ready");
    const starting = count("starting");
    const full = count("full");

    let assessment: PoolAssessment;
    if (accepting > 0) assessment = "available";
    else if (starting > 0) assessment = "starting";
    else if (full > 0) assessment = "full";
    else assessment = "unavailable";

    return {
      pool: group.Name,
      platform: this.platform,
      hostsTotal: hosts.length,
      hostsAcceptingSessions: accepting,
      hostsFull: full,
      hostsInMaintenance: count("maintenance"),
      hostsUnregistered: count("unregistered"),
      hostsStarting: starting,
      sessionCount: hosts.reduce((sum, h) => sum + h.sessionCount, 0),
      autoscaleEnabled: group.AutoscalingEnabled,
      assessment,
    };
  }

  async getUserSessions(user: string): Promise<UserSession[]> {
    const wanted = normalizeUser(user);
    return this.sessions
      .filter((s) => normalizeUser(s.UserName) === wanted)
      .map((s) => {
        const machine = this.machines.find((m) => m.MachineName === s.MachineName);
        return {
          sessionId: String(s.Uid),
          user: wanted,
          host: shortHost(s.MachineName),
          pool: s.DesktopGroupName,
          state: sessionStateOf(s),
          startTime: s.StartTime,
          stateSince: s.SessionStateChangeTime,
          hostResponsive: machine?.RegistrationState === "Registered",
        };
      });
  }

  /** Entspricht Stop-BrokerSession. Ändert nur den simulierten Zustand im Speicher. */
  async logoffSession(sessionId: string): Promise<LogoffResult> {
    const idx = this.sessions.findIndex((s) => String(s.Uid) === sessionId);
    if (idx < 0) {
      return { ok: false, sessionId, host: "", message: "Session nicht gefunden." };
    }
    const session = this.sessions[idx]!;
    const machine = this.machines.find((m) => m.MachineName === session.MachineName);
    const host = shortHost(session.MachineName);

    if (!machine || machine.RegistrationState !== "Registered") {
      return {
        ok: false,
        sessionId,
        host,
        message: `Abmeldung fehlgeschlagen: ${host} ist beim Broker nicht registriert und reagiert nicht.`,
      };
    }

    this.sessions.splice(idx, 1);
    machine.SessionCount = Math.max(0, machine.SessionCount - 1);
    return { ok: true, sessionId, host, message: `Session ${sessionId} auf ${host} wurde abgemeldet.` };
  }
}
