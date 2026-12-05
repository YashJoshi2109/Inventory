import { useEffect, useState } from "react";
import { Cloud, CloudOff, LogIn, RefreshCw, Unplug } from "lucide-react";
import { Badge, Button, Card, Input, SectionTitle } from "@sear/ui";
import type { LedgerService } from "../../service/ledgerService.ts";
import type { CloudSyncReport, CloudSyncStatus } from "../../service/types.ts";

/**
 * The phone's cloud relay: connect once, then sync whenever there is a network.
 * Rendering and wiring only; what goes up and what comes down is decided in
 * core/cloudSync.ts by the sync folder's own planner.
 *
 * "Last synced to cloud" is the last sync that reached the relay and finished.
 * An offline attempt or a failure never moves it; the failure is shown beside it.
 */
export function CloudSyncCard({ service, onChanged }: {
  service: LedgerService;
  onChanged: () => void | Promise<void>;
}) {
  const [status, setStatus] = useState<CloudSyncStatus | null>(() => service.cloudStatus());
  const [last, setLast] = useState<CloudSyncReport | null>(null);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [label, setLabel] = useState("Phone");
  const [busy, setBusy] = useState(false);
  /** Finished "Sync with cloud" runs on this card; e2e waits on it. */
  const [runs, setRuns] = useState(0);
  const [error, setError] = useState<string | null>(null);

  // Background syncs (App runs them) change the stored status; follow it.
  useEffect(() => {
    const t = setInterval(() => setStatus(service.cloudStatus()), 2000);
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
      setError(`connect: ${err instanceof Error ? err.message : String(err)}`);
      setBusy(false);
    }
  }

  if (!status) return null;
  const online = status.online;

  return (
    <Card className="p-4 sm:p-5 space-y-4" data-testid="cloud-sync" data-sync-runs={runs}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <SectionTitle>Cloud sync</SectionTitle>
        <div className="flex flex-wrap gap-2">
          <Badge variant={online ? "success" : "warning"} dot>{online ? "Online" : "Offline"}</Badge>
          <Badge variant={status.connected ? "primary" : "default"}>
            {status.connected ? "Connected" : "Not connected"}
          </Badge>
        </div>
      </div>

      <p className="text-sm" data-testid="cloud-last-synced" style={{ color: "var(--text-secondary)" }}>
        {status.lastSyncedUtc
          ? <>Last synced to cloud <span className="font-mono" style={{ color: "var(--text-primary)" }}>{status.lastSyncedUtc}</span></>
          : "Never synced to cloud"}
        {status.connected && !online && (
          <span style={{ color: "var(--accent-warning-text)" }}> — offline; scans are kept on this phone and go up when it reconnects</span>
        )}
      </p>
      {status.lastError && status.lastError !== "offline" && (
        <p className="text-sm" role="alert" style={{ color: "var(--accent-danger-text)" }}>
          Last attempt{status.lastAttemptUtc ? ` (${status.lastAttemptUtc})` : ""} did not finish: {status.lastError}
        </p>
      )}
      {error && error !== status.lastError && (
        <p className="text-sm" role="alert" style={{ color: "var(--accent-danger-text)" }}>{error}</p>
      )}

      {status.connected ? (
        <>
          <p className="text-xs" style={{ color: "var(--text-muted)" }}>
            This phone is <span className="font-mono">{status.deviceId}</span>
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
                    onClick={() => { service.disconnectCloud(); setStatus(service.cloudStatus()); }}>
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
            Sign in once with your SEAR Lab account. The password is used for this one request and
            not kept; the phone keeps a token that can only add this phone&apos;s own rows.
          </p>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Input id="cloud-username" label="Username or email" autoComplete="username"
                   autoCapitalize="none" spellCheck={false}
                   value={username} onChange={(e) => setUsername(e.target.value)} />
            <Input id="cloud-password" type="password" label="Password" autoComplete="current-password"
                   value={password} onChange={(e) => setPassword(e.target.value)} />
            <Input id="cloud-label" label="Name for this phone" hint="Shown in the device list."
                   value={label} onChange={(e) => setLabel(e.target.value)} />
          </div>
          <Button type="submit" size="touch" disabled={busy || !online || !username || !password}
                  leftIcon={online ? <LogIn size={16} aria-hidden="true" /> : <Cloud size={16} aria-hidden="true" />}>
            {online ? "Connect this phone" : "Connect when online"}
          </Button>
        </form>
      )}

      <p className="text-xs" style={{ color: "var(--text-muted)" }}>
        Requests to the cloud since this page opened: {status.requests}. None are made while offline
        or before this phone is connected.
      </p>
    </Card>
  );
}
