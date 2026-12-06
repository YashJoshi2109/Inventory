import { useEffect, useState } from "react";
import { Cloud, CloudOff, LogIn, RefreshCw, Unplug } from "lucide-react";
import { Badge, Button, Card, Input, SectionTitle } from "@sear/ui";
import type { LedgerService } from "../../service/ledgerService.ts";
import type { CloudSyncReport, CloudSyncStatus } from "../../service/types.ts";

/** Whether the cloud can be reached right now, as honestly as this device knows. */
function cloudOnline(status: CloudSyncStatus): boolean {
  return status.online && status.reachable !== false;
}

/** HH:MM in local time, for a glance; the exact UTC stamp is in the title. */
function shortTime(utc: string): string {
  const d = new Date(utc);
  return Number.isNaN(d.getTime()) ? utc : d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/** The one-line cloud state: "cloud: off", "cloud: offline", "cloud: last synced 14:02". */
export function cloudSummary(status: CloudSyncStatus): string {
  if (!status.connected) return "cloud: off";
  if (!cloudOnline(status)) return "cloud: offline";
  return status.lastSyncedUtc ? `cloud: last synced ${shortTime(status.lastSyncedUtc)}` : "cloud: not synced yet";
}

/** The top bar's cloud badge (the desktop program). */
export function CloudBadge({ status }: { status: CloudSyncStatus }) {
  const variant = !status.connected ? "default" : !cloudOnline(status) ? "warning" : "success";
  return (
    <span className="hidden sm:inline-flex" data-testid="cloud-badge"
          title={status.lastSyncedUtc
            ? `checked ${status.lastSyncedUtc}; sent to cloud ${status.lastSentUtc ?? "never"}; received from cloud ${status.lastReceivedUtc ?? "never"}`
            : undefined}>
      <Badge variant={variant} dot>{cloudSummary(status)}</Badge>
    </span>
  );
}

/**
 * Cloud sync: connect once, then sync whenever there is a network. On a phone
 * the page runs the relay client itself; on the desktop the main process runs
 * it and keeps the token, and this card shows its status and sends it the
 * password once. Rendering and wiring only; what goes up and what comes down
 * is decided in core/cloudSync.ts by the sync folder's own planner.
 *
 * "Last synced to cloud" is the last sync that reached the relay and finished.
 * An offline attempt or a failure never moves it; the failure is shown beside it.
 */
export function CloudSyncCard({ service, onChanged }: {
  service: LedgerService;
  onChanged: () => void | Promise<void>;
}) {
  const [status, setStatus] = useState<CloudSyncStatus | null>(() => service.cloudStatus());
  const desktop = status?.host === "desktop";
  const noun = desktop ? "computer" : "phone";
  const [last, setLast] = useState<CloudSyncReport | null>(null);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [label, setLabel] = useState(desktop ? "Lab computer" : "Phone");
  const [busy, setBusy] = useState(false);
  /** Finished "Sync with cloud" runs on this card; e2e waits on it. */
  const [runs, setRuns] = useState(0);
  const [error, setError] = useState<string | null>(null);

  // Background syncs (App, or the desktop's main process) change the stored
  // status; follow it.
  useEffect(() => {
    const t = setInterval(() => setStatus(service.cloudStatus()), 1000);
    const refresh = () => setStatus(service.cloudStatus());
    window.addEventListener("online", refresh);
    window.addEventListener("offline", refresh);
    return () => {
      clearInterval(t);
      window.removeEventListener("online", refresh);
      window.removeEventListener("offline", refresh);
    };
  }, [service]);

  async function syncNow() {
    setBusy(true); setError(null);
    try {
      const r = await service.syncCloud();
      setLast(r);
      if (!r.ok && !r.offline) setError(r.error ?? "sync failed");
      await onChanged();
    } finally {
      setStatus(service.cloudStatus());
      setBusy(false);
      setRuns((n) => n + 1);
    }
  }

  async function connect(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null);
    try {
      await service.connectCloud(username.trim(), password, label);
      setPassword("");
      setStatus(service.cloudStatus());
      setBusy(false);
      await syncNow();
    } catch (err) {
      setPassword("");
      setError(`connect: ${err instanceof Error ? err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, "") : String(err)}`);
      setBusy(false);
    }
  }

  async function disconnect() {
    setBusy(true); setError(null); setLast(null);
    try {
      await service.disconnectCloud();
    } catch (err) {
      setError(`disconnect: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setStatus(service.cloudStatus());
      setBusy(false);
    }
  }

  if (!status) return null;
  const online = cloudOnline(status);

  return (
    <Card className="p-4 sm:p-5 space-y-4" data-testid="cloud-sync" data-sync-runs={runs}
          data-cloud-state={!status.connected ? "off" : online ? "online" : "offline"}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <SectionTitle>Cloud sync</SectionTitle>
        <div className="flex flex-wrap gap-2">
          {(status.connected || !desktop) && (
            <Badge variant={online ? "success" : "warning"} dot>{online ? "Online" : "Offline"}</Badge>
          )}
          <Badge variant={status.connected ? "primary" : "default"}>
            {status.connected ? "Connected" : desktop ? "Off" : "Not connected"}
          </Badge>
        </div>
      </div>

      <p className="text-sm" data-testid="cloud-last-synced" style={{ color: "var(--text-secondary)" }}>
        {status.lastSyncedUtc
          ? <>Last synced to cloud <span className="font-mono" style={{ color: "var(--text-primary)" }}>{status.lastSyncedUtc}</span></>
          : "Never synced to cloud"}
        {status.connected && !online && (
          <span style={{ color: "var(--accent-warning-text)" }}>
            {desktop
              ? " — offline; scans are kept in the CSV ledgers here and go up when the cloud is back"
              : " — offline; scans are kept on this phone and go up when it reconnects"}
          </span>
        )}
      </p>
      {status.connected && (
        <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-1 text-sm" data-testid="cloud-directions">
          <div className="flex gap-2">
            <dt style={{ color: "var(--text-secondary)" }}>Sent to cloud</dt>
            <dd className="font-mono" data-testid="cloud-last-sent" style={{ color: "var(--text-primary)" }}>
              {status.lastSentUtc ? `${status.lastSentUtc} · ${status.lastSentRows ?? 0} rows` : "nothing yet"}
            </dd>
          </div>
          <div className="flex gap-2">
            <dt style={{ color: "var(--text-secondary)" }}>Received from cloud</dt>
            <dd className="font-mono" data-testid="cloud-last-received" style={{ color: "var(--text-primary)" }}>
              {status.lastReceivedUtc ? `${status.lastReceivedUtc} · ${status.lastReceivedRows ?? 0} rows` : "nothing yet"}
            </dd>
          </div>
        </dl>
      )}
      {status.lastError && status.lastError !== "offline" && (
        <p className="text-sm" role="alert" style={{ color: "var(--accent-danger-text)" }}>
          Last attempt{status.lastAttemptUtc ? ` (${status.lastAttemptUtc})` : ""} did not finish: {status.lastError}
        </p>
      )}
      {error && error !== status.lastError && (
        <p className="text-sm" role="alert" style={{ color: "var(--accent-danger-text)" }}>{error}</p>
      )}
      {status.notice && (
        <p className="text-sm" data-testid="cloud-notice" style={{ color: "var(--text-secondary)" }}>{status.notice}</p>
      )}

      {status.connected ? (
        <>
          <p className="text-xs" style={{ color: "var(--text-muted)" }}>
            This {noun} is <span className="font-mono">{status.deviceId}</span>
            {status.label ? <> ({status.label})</> : null}. It pushes only its own rows; the cloud keeps
            them as a mirror and computes nothing. Status is worked out here, from the rows.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="touch" disabled={busy || !online}
                    leftIcon={online ? <RefreshCw size={16} aria-hidden="true" /> : <CloudOff size={16} aria-hidden="true" />}
                    onClick={() => void syncNow()}>
              Sync with cloud
            </Button>
            <Button type="button" size="touch" variant="secondary" disabled={busy}
                    leftIcon={<Unplug size={16} aria-hidden="true" />}
                    onClick={() => void disconnect()}>
              Disconnect
            </Button>
          </div>
          {last?.ok && (
            <p role="status" className="text-sm" style={{ color: "var(--accent-success-text)" }}>
              Synced: {last.pushed.items + last.pushed.events} row(s) up,{" "}
              {last.imported.items + last.imported.events} new row(s) down.
            </p>
          )}
          {last?.pushRefused.map((p) => (
            <p key={p.file} className="text-sm" style={{ color: "var(--accent-warning-text)" }}>
              Not pushed <span className="font-mono">{p.file}</span>: {p.reason}
            </p>
          ))}
          {last && [...last.relayCollisions, ...last.collisions].length > 0 && (
            <p className="text-sm" style={{ color: "var(--accent-danger-text)" }}>
              Rows with one id and two payloads (kept apart, nothing overwritten):{" "}
              <span className="font-mono">{[...last.relayCollisions, ...last.collisions].join(", ")}</span>
            </p>
          )}
        </>
      ) : (
        <form className="space-y-3" onSubmit={(e) => void connect(e)}>
          <p className="text-xs" style={{ color: "var(--text-muted)" }}>
            {desktop
              ? <>Cloud sync is off: this program makes no network request. Sign in once with your SEAR Lab
                account to turn it on. The password is used for that one request and not kept; this
                computer keeps a token that can only add its own rows, and the CSV ledgers stay the record.</>
              : <>Sign in once with your SEAR Lab account. The password is used for this one request and
                not kept; the phone keeps a token that can only add this phone&apos;s own rows.</>}
          </p>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Input id="cloud-username" label="Username or email" autoComplete="username"
                   autoCapitalize="none" spellCheck={false}
                   value={username} onChange={(e) => setUsername(e.target.value)} />
            <Input id="cloud-password" type="password" label="Password" autoComplete="current-password"
                   value={password} onChange={(e) => setPassword(e.target.value)} />
            <Input id="cloud-label" label={`Name for this ${noun}`} hint="Shown in the device list."
                   value={label} onChange={(e) => setLabel(e.target.value)} />
          </div>
          <Button type="submit" size="touch" disabled={busy || !status.online || !username || !password}
                  leftIcon={status.online ? <LogIn size={16} aria-hidden="true" /> : <Cloud size={16} aria-hidden="true" />}>
            {!status.online ? "Connect when online" : desktop ? "Connect to cloud" : "Connect this phone"}
          </Button>
        </form>
      )}

      <p className="text-xs" style={{ color: "var(--text-muted)" }}>
        {desktop
          ? <>Requests to the cloud since this program started: <span data-testid="cloud-requests">{status.requests}</span>.
            None are made while cloud sync is off or the computer is offline.</>
          : <>Requests to the cloud since this page opened: {status.requests}. None are made while offline
            or before this phone is connected.</>}
      </p>
    </Card>
  );
}
