import { useEffect, useState } from "react";
import { FolderOpen, FolderSync, Gavel, KeyRound, RefreshCw, Save, ShieldCheck, Undo2, Upload } from "lucide-react";
import {
  Badge, Button, Card, EmptyState, Input, Page, PageHeader, SectionTitle,
} from "@sear/ui";
import type { LedgerService } from "../../service/ledgerService.ts";
import type { StatusView, SyncReport, SyncStatus } from "../../service/types.ts";
import { CloudSyncCard } from "./CloudSyncCard.tsx";

/**
 * Sync and admin: the shared folder (manual §3), the conflict queue, the
 * PIN-gated corrections, and checkpoint publishing (manual §4).
 *
 * Rendering and wiring only. Every rule -- what to push, what conflicts, who
 * may correct what -- lives in the service, ledger/core and the host.
 */
export function SyncPanel({ service, status, onChanged }: {
  service: LedgerService;
  status: StatusView | null;
  onChanged: () => void | Promise<void>;
}) {
  const [sync, setSync] = useState<SyncStatus | null>(null);
  const [folder, setFolder] = useState("");
  const [last, setLast] = useState<SyncReport | null>(null);
  const [pin, setPin] = useState("");
  const [reason, setReason] = useState("");
  const [target, setTarget] = useState("");
  const [amendTo, setAmendTo] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!service.canSync()) return;
    void service.syncStatus().then((s) => { setSync(s); setFolder(s?.syncFolder ?? ""); });
  }, [service]);

  async function run(label: string, fn: () => Promise<string>) {
    setBusy(true); setError(null); setMessage(null);
    try {
      setMessage(await fn());
      await onChanged();
      if (service.canSync()) setSync(await service.syncStatus());
    } catch (e) {
      setError(`${label}: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(false);
    }
  }

  const folderSync = service.canSync();
  const cloudSync = service.canCloudSync();

  if (!folderSync && !cloudSync) {
    return (
      <Page>
        <PageHeader eyebrow="Manual §3" title="Sync and admin" />
        <Card>
          <EmptyState
            icon={<FolderSync size={40} aria-hidden="true" />}
            title="No local host."
            description="This browser tab cannot reach a sync folder. Start the program to sync."
          />
        </Card>
      </Page>
    );
  }

  const queue = status?.conflicts ?? [];
  const reachable = Boolean(sync?.reachable);

  return (
    <Page>
      <PageHeader
        eyebrow="Manual §3 and §4"
        title="Sync and admin"
        subtitle={folderSync
          ? "Own files are pushed, everyone else's are pulled. Corrections are new rows, never edits."
          : "Own rows go up to the cloud, everyone else's come down. Corrections are new rows, never edits."}
        actions={folderSync ? (
          <Badge variant={reachable ? "success" : sync?.syncFolder ? "warning" : "default"} dot>
            {reachable ? "Folder reachable" : sync?.syncFolder ? "Folder not reachable" : "No folder set"}
          </Badge>
        ) : undefined}
      />

      {message && (
        <p role="status" className="rounded-2xl p-4 text-sm"
           style={{
             background: "rgba(var(--accent-success-rgb), 0.10)",
             border: "1px solid rgba(var(--accent-success-rgb), 0.35)",
             color: "var(--accent-success-text)",
           }}>
          {message}
        </p>
      )}
      {error && (
        <p role="alert" className="rounded-2xl p-4 text-sm"
           style={{
             background: "rgba(var(--accent-danger-rgb), 0.10)",
             border: "1px solid rgba(var(--accent-danger-rgb), 0.35)",
             color: "var(--accent-danger-text)",
           }}>
          {error}
        </p>
      )}

      <div className="grid grid-cols-1 xl:grid-cols-2 gap-4 items-start">
        {cloudSync && <CloudSyncCard service={service} onChanged={onChanged} />}
        {folderSync && (
        <Card className="p-4 sm:p-5 space-y-4">
          <SectionTitle>Sync folder</SectionTitle>
          <p className="text-sm" data-testid="last-synced" style={{ color: "var(--text-secondary)" }}>
            {sync?.lastSyncedUtc
              ? <>Last synced <span className="font-mono" style={{ color: "var(--text-primary)" }}>{sync.lastSyncedUtc}</span></>
              : "Never synced"}
            {sync?.syncFolder && !reachable && (
              <span style={{ color: "var(--accent-warning-text)" }}> — working offline until the folder is back</span>
            )}
          </p>
          <form className="space-y-3" onSubmit={(e) => {
            e.preventDefault();
            void run("folder", async () => {
              const s = await service.setSyncFolder(folder);
              return s.reachable ? "Sync folder saved." : "Saved, but that folder is not reachable.";
            });
          }}>
            <Input id="sync-folder" label="Sync folder path" spellCheck={false}
                   hint="The shared OneDrive folder, e.g. RAID_Ledger_Sync."
                   value={folder} onChange={(e) => setFolder(e.target.value)} />
            <div className="flex flex-wrap gap-2">
              {service.canPickSyncFolder() && (
                <Button type="button" size="touch" variant="secondary" disabled={busy}
                        leftIcon={<FolderOpen size={16} aria-hidden="true" />}
                        onClick={() => void run("folder", async () => {
                          const s = await service.pickSyncFolder();
                          if (!s) return "No folder chosen; the sync folder is unchanged.";
                          setFolder(s.syncFolder);
                          return s.reachable ? "Sync folder saved." : "Saved, but that folder is not reachable.";
                        })}>
                  Choose folder…
                </Button>
              )}
              <Button type="submit" size="touch" variant="secondary" disabled={busy}
                      leftIcon={<Save size={16} aria-hidden="true" />}>
                Save
              </Button>
              <Button type="button" size="touch" disabled={busy}
                      leftIcon={<RefreshCw size={16} aria-hidden="true" />}
                      onClick={() => void run("sync", async () => {
                        const r = await service.sync();
                        setLast(r);
                        if (!r.ok) throw new Error(r.error ?? "sync failed");
                        return `synced: pushed ${r.pushed?.length ?? 0}, pulled ${r.pulled?.length ?? 0}, `
                          + `${r.imported.events} new event(s)`;
                      })}>
                Sync now
              </Button>
            </div>
          </form>
          {last?.warning && (
            <p className="text-sm" style={{ color: "var(--accent-warning-text)" }}>{last.warning}</p>
          )}
          {last?.pushRefused?.map((p) => (
            <p key={p.file} className="text-sm" style={{ color: "var(--accent-warning-text)" }}>
              Not pushed <span className="font-mono">{p.file}</span>: {p.reason}
            </p>
          ))}
        </Card>
        )}

        {folderSync && (
        <Card className="p-4 sm:p-5 space-y-4">
          <SectionTitle>Admin PIN</SectionTitle>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Input id="sync-admin-pin" type="password" label="Admin PIN" autoComplete="off"
                   hint="Five wrong PINs lock it for 30 s."
                   value={pin} onChange={(e) => setPin(e.target.value)} />
            <Input id="sync-reason" label="Reason"
                   hint="Written into the correction row."
                   value={reason} onChange={(e) => setReason(e.target.value)} />
          </div>
          <Button type="button" size="touch" variant="secondary" disabled={busy || !pin}
                  leftIcon={<Upload size={16} aria-hidden="true" />}
                  onClick={() => void run("checkpoint", async () => {
                    const r = await service.publishCheckpoint(pin);
                    if (!r.ok) throw new Error(r.error ?? "refused");
                    return `published ${r.files?.join(", ")}`;
                  })}>
            Publish checkpoint
          </Button>
        </Card>
        )}
      </div>

      <Card className="p-4 sm:p-5 space-y-3">
        <SectionTitle>Conflict queue</SectionTitle>
        {queue.length === 0 ? (
          <p className="text-sm inline-flex items-center gap-2" data-testid="queue-empty"
             style={{ color: "var(--accent-success-text)" }}>
            <ShieldCheck size={16} aria-hidden="true" /> Nothing to review.
          </p>
        ) : (
          <ul className="space-y-4" data-testid="conflict-queue">
            {queue.map((c) => (
              <li key={`${c.kind}-${c.item_id}`} className="space-y-2">
                <p className="text-sm" style={{ color: "var(--text-primary)" }}>
                  <Badge variant={c.kind === "disputed" ? "warning" : "danger"}>{c.kind}</Badge>{" "}
                  <span className="font-mono">{c.item_id}</span> {c.description}
                </p>
                <p className="text-sm" style={{ color: "var(--text-secondary)" }}>{c.detail}</p>
                {c.kind === "id-collision" ? (
                  <p className="text-sm" style={{ color: "var(--accent-warning-text)" }}>
                    One item id minted on two devices. No resolution yet: it needs a ruling on unique ids.
                  </p>
                ) : !folderSync ? (
                  <p className="text-xs font-mono" style={{ color: "var(--text-secondary)" }}>
                    {c.event_ids.join(" · ")}
                  </p>
                ) : (
                  <div className="flex flex-wrap gap-2">
                    {c.event_ids.map((id) => (
                      <Button key={id} type="button" size="touch" variant="secondary" disabled={busy}
                              leftIcon={<Gavel size={16} aria-hidden="true" />}
                              onClick={() => void run("resolve", async () => {
                                const r = await service.resolveConflict(c.item_id, id, { pin, reason });
                                return `kept ${r.kept}; voided ${r.voided.join(", ")}`;
                              })}>
                        Keep {id}
                      </Button>
                    ))}
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
        {!folderSync && (
          <p className="text-xs" style={{ color: "var(--text-secondary)" }}>
            Resolving, voiding and amending need the admin PIN, which lives in a lab
            laptop&apos;s config.ini and never leaves it. Settle these on a laptop; its
            correction rows reach this phone with the next sync.
          </p>
        )}
      </Card>

      {folderSync && (
      <Card className="p-4 sm:p-5 space-y-4">
        <SectionTitle>Correct an event</SectionTitle>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <Input id="sync-target" label="Event to correct (event_id)" spellCheck={false}
                 value={target} onChange={(e) => setTarget(e.target.value)} />
          <Input id="sync-amend-location" label="Amend location" spellCheck={false}
                 hint="Empty takes a placement back to a sighting."
                 value={amendTo} onChange={(e) => setAmendTo(e.target.value)} />
        </div>
        <div className="flex flex-wrap gap-2">
          <Button type="button" size="touch" variant="danger" disabled={busy || !target}
                  leftIcon={<Undo2 size={16} aria-hidden="true" />}
                  onClick={() => void run("void", async () => {
                    const r = await service.voidEvent(target, { pin, reason });
                    return `voided ${target} (correction ${r.event_id})`;
                  })}>
            Void
          </Button>
          <Button type="button" size="touch" variant="secondary" disabled={busy || !target}
                  leftIcon={<KeyRound size={16} aria-hidden="true" />}
                  onClick={() => void run("amend", async () => {
                    const r = await service.amendEvent(target, amendTo, { pin, reason });
                    return `amended ${target} (correction ${r.event_id})`;
                  })}>
            Amend
          </Button>
        </div>
      </Card>
      )}
    </Page>
  );
}
