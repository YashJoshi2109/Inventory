import { useState } from "react";
import { CloudDownload } from "lucide-react";
import { Button, EmptyState } from "@sear/ui";

/** The one "load the lab's inventory" action: sign in first, or sync when connected. */
export interface CloudLoad {
  connected: boolean;
  /** Take the person to the cloud sign-in. */
  onConnect: () => void;
  /** Run a cloud sync now. */
  onSync: () => Promise<void>;
}

/**
 * The button every first-run surface uses (Status, Items, and the coach mark
 * on Scan), so the action reads and behaves the same wherever it is offered.
 */
export function LoadFromCloudButton({ connected, onConnect, onSync }: CloudLoad) {
  const [busy, setBusy] = useState(false);
  const load = async () => {
    if (!connected) { onConnect(); return; }
    setBusy(true);
    try { await onSync(); } finally { setBusy(false); }
  };
  return (
    <Button size="touch" onClick={load} disabled={busy} leftIcon={<CloudDownload size={16} aria-hidden="true" />}>
      {busy ? "Loading the lab's inventory…" : "Load the lab's inventory from the cloud"}
    </Button>
  );
}

/**
 * What an empty ledger offers on a device that can sync through the cloud.
 *
 * A new phone or laptop holds no rows, but the lab's inventory is already in
 * the cloud (the cloud app publishes it to the relay as a ledger device). So
 * the first thing to offer is bringing it here, not typing items in again.
 * Signing in happens on the Sync tab, in the card that already does it; once
 * connected, this offers the sync itself.
 */
export function CloudFirstRun({
  connected, onConnect, onSync, onAddItems,
}: CloudLoad & {
  /** Register items by hand instead. Absent on the Items tab itself. */
  onAddItems?: () => void;
}) {
  return (
    <EmptyState
      icon={<CloudDownload size={40} aria-hidden="true" />}
      title="This device has no inventory yet."
      description={connected
        ? "It is connected to the cloud but has not received the lab's items yet. Sync to bring them here."
        : "The lab's items, and the shelves they sit on, are already in the cloud. Sign in once to load them here; after that this device works offline."}
      action={
        <div className="flex flex-col sm:flex-row items-center gap-3" data-testid="cloud-first-run">
          <LoadFromCloudButton connected={connected} onConnect={onConnect} onSync={onSync} />
          {onAddItems && (
            <Button size="touch" variant="secondary" onClick={onAddItems}>Add items yourself</Button>
          )}
        </div>
      }
    />
  );
}
