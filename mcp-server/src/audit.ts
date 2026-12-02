import { appendFileSync } from "node:fs";

export interface AuditEntry {
  time: string;
  tool: string;
  user: string;
  target?: string;
  outcome: "ok" | "denied" | "failed";
  detail: string;
}

/**
 * Protokoll aller Aktionen (Stufe "Aktion") und aller abgelehnten Versuche.
 * Schreibt JSON Lines in eine Datei, wenn AUDIT_LOG_PATH gesetzt ist,
 * und hält die Einträge zusätzlich im Speicher (für Tests und die Demo).
 */
export class AuditLog {
  readonly entries: AuditEntry[] = [];

  constructor(private readonly filePath?: string) {}

  record(entry: Omit<AuditEntry, "time">): AuditEntry {
    const full: AuditEntry = { time: new Date().toISOString(), ...entry };
    this.entries.push(full);
    if (this.filePath) {
      appendFileSync(this.filePath, JSON.stringify(full) + "\n", "utf8");
    }
    return full;
  }
}
