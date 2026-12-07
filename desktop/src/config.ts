/**
 * config.ini, in the format host.py's configparser reads and writes, so one
 * file works with either program:
 *
 *     [app]
 *     device_id = INV0123456789
 *     admin_pin_sha256 = pbkdf2_sha256$600000$<salt>$<hash>
 *     sync_folder = C:\Users\lab\OneDrive\RAID_Ledger_Sync
 *
 *     [locations]
 *     LOC-ZONE-A = Door
 *
 *     [cloud]                      only once cloud sync has been turned on
 *     base_url = https://<cloud app>/api/v1     optional; the lab's cloud app by default
 *     device_token = ldt_...       this computer's relay token (cloud.ts); never sent to the page
 *
 * host.py ignores [cloud].
 *
 * Key case is preserved (host.py sets optionxform = str), `=` and `:` both
 * separate, and `#` / `;` lines are comments. Plain node:fs, no I/O outside
 * the path it is given.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { randomBytes } from "node:crypto";
import { LAB_LOCATIONS } from "../../ledger/core/locations.ts";

export type Ini = Map<string, Map<string, string>>;

export function parseIni(text: string): Ini {
  const out: Ini = new Map();
  let section: Map<string, string> | null = null;
  let lastKey: string | null = null;
  for (const raw of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (!line.trim() || /^\s*[#;]/.test(line)) { lastKey = null; continue; }
    const head = /^\s*\[([^\]]+)\]\s*$/.exec(line);
    if (head) {
      section = out.get(head[1]) ?? new Map();
      out.set(head[1], section);
      lastKey = null;
      continue;
    }
    if (!section) continue;
    // configparser continuation: an indented line extends the previous value.
    if (/^\s/.test(raw) && lastKey) {
      section.set(lastKey, `${section.get(lastKey)}\n${line.trim()}`);
      continue;
    }
    const m = /^([^=:]+?)\s*[=:]\s*(.*)$/.exec(line);
    if (!m) continue;
    section.set(m[1].trim(), m[2].trim());
    lastKey = m[1].trim();
  }
  return out;
}

export function formatIni(ini: Ini): string {
  const parts: string[] = [];
  for (const [name, entries] of ini) {
    parts.push(`[${name}]`);
    for (const [k, v] of entries) parts.push(v === "" ? `${k} = ` : `${k} = ${v.replace(/\n/g, "\n\t")}`);
    parts.push("");
  }
  return parts.join("\n");
}

/** Same width as host.py: 40 bits, so two installs effectively never share one. */
export function generateDeviceId(): string {
  return "INV" + randomBytes(5).toString("hex").toUpperCase();
}

export class ConfigFile {
  private ini: Ini;

  constructor(readonly path: string) {
    this.ini = existsSync(path) ? parseIni(readFileSync(path, "utf8")) : new Map();
    let changed = false;
    const app = this.section("app");
    if (!(app.get("device_id") ?? "").trim()) { app.set("device_id", generateDeviceId()); changed = true; }
    // Deliberately empty: a shipped default PIN is a PIN nobody changes.
    if (!app.has("admin_pin_sha256")) { app.set("admin_pin_sha256", ""); changed = true; }
    if (!app.has("sync_folder")) { app.set("sync_folder", ""); changed = true; }
    if (!this.ini.has("locations")) {
      const loc = this.section("locations");
      for (const [code, label] of Object.entries(LAB_LOCATIONS)) loc.set(code, label);
      changed = true;
    }
    if (changed) this.save();
  }

  private section(name: string): Map<string, string> {
    let s = this.ini.get(name);
    if (!s) { s = new Map(); this.ini.set(name, s); }
    return s;
  }

  get(key: string): string { return (this.ini.get("app")?.get(key) ?? "").trim(); }

  set(key: string, value: string): void {
    this.section("app").set(key, value);
    this.save();
  }

  /** A key in another section, e.g. [cloud]; "" when absent. */
  getIn(section: string, key: string): string { return (this.ini.get(section)?.get(key) ?? "").trim(); }

  /** Several keys in one section, saved once. An empty section is not written until a key has a value. */
  setIn(section: string, entries: Record<string, string>): void {
    const s = this.ini.get(section);
    if (!s && Object.values(entries).every((v) => v === "")) return;
    const target = s ?? this.section(section);
    for (const [k, v] of Object.entries(entries)) target.set(k, v);
    this.save();
  }

  /** Every key of a section, e.g. [antenna_zones]; {} when absent. */
  entries(section: string): Record<string, string> {
    return Object.fromEntries([...(this.ini.get(section) ?? [])].map(([k, v]) => [k, v.trim()]));
  }

  /** Replace a whole section, so a key removed in the UI is removed from the file. */
  replaceSection(section: string, entries: Record<string, string>): void {
    this.ini.set(section, new Map(Object.entries(entries)));
    this.save();
  }

  locations(): Record<string, string> {
    return Object.fromEntries(this.ini.get("locations") ?? []);
  }

  /** Written to a temp name and renamed, so a crash never leaves half a config. */
  save(): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, formatIni(this.ini), "utf8");
    renameSync(tmp, this.path);
  }
}
