import { useEffect, useState } from "react";
import toast from "react-hot-toast";
import { Archive, ArchiveRestore, ArrowLeft, Pencil, Radio, ScanBarcode, Terminal, Undo2 } from "lucide-react";
import { Badge, Button, Card, Input, Page, PageHeader, SectionTitle } from "@sear/ui";
import { ItemDraftError, type LedgerService } from "../../service/ledgerService.ts";
import type { FieldError, ItemField, ItemHistory, HistoryEntry, StatusRow } from "../../service/types.ts";
import { itemIdentifiers } from "../../service/codes.ts";
import { Code128Svg, QrSvg } from "./codes/Symbols.tsx";
import { AdminElsewhere, AdminPinField, FormError, errorText } from "./AdminPin.tsx";

const CONFIDENCE_VARIANT = { high: "success", medium: "info", low: "warning", disputed: "danger" } as const;

/**
 * The design system's danger button draws its label in --accent-danger, which
 * is under 4.5:1 on its own tinted fill; the -text token is the AA one.
 */
const DANGER_TEXT = { color: "var(--accent-danger-text)" } as const;

const KIND_ICON ={ scan: ScanBarcode, observation: Radio, command: Terminal, confirmation: ScanBarcode, correction: Undo2 } as const;

/** What a history row says, in a line. */
function describe(e: HistoryEntry): string {
  const ev = e.event;
  if (e.kind === "observation") {
    const kind = ev.notes.toLowerCase();
    if (kind === "lost") return `RFID: no longer heard (last antenna ${ev.antenna_id || "?"})`;
    return `RFID: ${kind || "seen"} in ${ev.location_context || "an unmapped zone"}`;
  }
  if (e.kind === "command") {
    if (ev.command_context === "missing") return `Counted missing from ${ev.location_context}`;
    return `${ev.command_context[0]?.toUpperCase() ?? ""}${ev.command_context.slice(1)}: ${ev.notes.replace(/^item_id=[^;]*;?\s*/, "")}`;
  }
  if (e.kind === "correction") return `Correction (${ev.command_context}) of ${ev.value}: ${ev.notes || "no reason given"}`;
  if (e.kind === "confirmation") return `Confirmed ${ev.value}`;
  const what = ev.command_context || (ev.location_context ? "place" : "seen");
  return `${what === "seen" ? "Scanned, no place armed" : `${what[0].toUpperCase()}${what.slice(1)}`}${ev.location_context ? ` at ${ev.location_context}` : ""}`;
}

/**
 * One item: its identifiers as scannable symbols, where it is now, and its
 * whole history -- barcode scans, RFID observations and corrections in one
 * list (acceptance test "join"). Changes are made here as rows: a revise, a
 * retire with its reason, a restore. A corrected row stays in the history,
 * struck through, with the correction that changed it.
 */
export function ItemDetail({ service, itemId, row, version, onBack, onChanged }: {
  service: LedgerService;
  itemId: string;
  row: StatusRow | null;
  /** Changes whenever the ledgers do, so the history is re-read. */
  version: number;
  onBack: () => void;
  onChanged: () => void;
}) {
  const [history, setHistory] = useState<ItemHistory | null>(null);
  const [photoUrl, setPhotoUrl] = useState<string | null>(null);
  const [mode, setMode] = useState<"view" | "edit" | "retire" | "restore">("view");

  useEffect(() => {
    let stale = false;
    void service.getItemHistory(itemId).then((h) => { if (!stale) setHistory(h); });
    return () => { stale = true; };
  }, [service, itemId, version]);

  useEffect(() => {
    let url: string | null = null;
    void service.itemPhoto(itemId).then((blob) => {
      if (blob) { url = URL.createObjectURL(blob); setPhotoUrl(url); }
    });
    return () => { if (url) URL.revokeObjectURL(url); };
  }, [service, itemId]);

  const master = history?.itemRows.at(-1) ?? null;
  const retired = master?.action === "retire";
  const ids = master ? itemIdentifiers({ ...master }) : [];

  return (
    <Page>
      <div>
        <Button size="touch" variant="ghost" onClick={onBack} leftIcon={<ArrowLeft size={16} aria-hidden="true" />}>
          Back to items
        </Button>
      </div>
      <PageHeader
        eyebrow={itemId}
        title={master?.description || row?.description || itemId}
        subtitle={retired
          ? "Retired. Kept in the ledger and shown here; restore it to use it again."
          : `${master?.category || "No category"} · ${row?.status_label ?? "never seen"}`}
        actions={master && mode === "view" && service.adminPossibleHere() ? (
          <>
            {!retired && (
              <Button size="touch" variant="secondary" onClick={() => setMode("edit")} leftIcon={<Pencil size={16} aria-hidden="true" />}>
                Edit item
              </Button>
            )}
            {retired
              ? <Button size="touch" variant="secondary" onClick={() => setMode("restore")} leftIcon={<ArchiveRestore size={16} aria-hidden="true" />}>Restore item</Button>
              : <Button size="touch" variant="danger" style={DANGER_TEXT} onClick={() => setMode("retire")} leftIcon={<Archive size={16} aria-hidden="true" />}>Retire item</Button>}
          </>
        ) : undefined}
      />

      {master && !service.adminPossibleHere() && <AdminElsewhere what="Editing, retiring and restoring an item are done" />}
      {master && mode === "edit" && (
        <EditForm service={service} itemId={itemId} initial={master} onDone={(changed) => { setMode("view"); if (changed) onChanged(); }} />
      )}
      {master && (mode === "retire" || mode === "restore") && (
        <LifecycleForm service={service} itemId={itemId} verb={mode} onDone={(changed) => { setMode("view"); if (changed) onChanged(); }} />
      )}

      <div className="grid grid-cols-1 xl:grid-cols-3 gap-4 items-start">
        <Card className="p-4 sm:p-5 space-y-4 xl:col-span-1">
          <SectionTitle>Where it is</SectionTitle>
          <p className="text-base font-semibold" style={{ color: "var(--text-primary)" }}>{row?.status_label ?? "never seen"}</p>
          <dl className="grid grid-cols-2 gap-2 text-sm">
            <dt style={{ color: "var(--text-secondary)" }}>Status code</dt><dd className="font-mono text-xs break-all">{row?.status ?? "unknown"}</dd>
            <dt style={{ color: "var(--text-secondary)" }}>Confidence</dt>
            <dd>{row?.confidence ? <Badge variant={CONFIDENCE_VARIANT[row.confidence]}>{row.confidence}</Badge> : "—"}</dd>
            <dt style={{ color: "var(--text-secondary)" }}>Last seen</dt><dd className="font-mono text-xs">{row?.last_seen_utc || "never"}</dd>
            <dt style={{ color: "var(--text-secondary)" }}>By</dt><dd>{row?.last_user || "—"}</dd>
          </dl>
          {photoUrl && (
            <figure className="space-y-1">
              <img src={photoUrl} alt={`Photo of ${master?.description ?? itemId}`} className="rounded-xl w-full object-cover" style={{ maxHeight: 240 }} />
              <figcaption className="text-xs" style={{ color: "var(--text-muted)" }}>Kept on this phone only.</figcaption>
            </figure>
          )}
        </Card>

        <Card className="p-4 sm:p-5 space-y-4 xl:col-span-2">
          <SectionTitle>Identifiers</SectionTitle>
          {ids.length === 0 ? (
            <p className="text-sm" style={{ color: "var(--accent-warning-text)" }}>
              No scannable code. Edit the item to add a GTIN, serial or EPC, or relabel it.
            </p>
          ) : (
            <dl className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {ids.map((id) => (
                <div key={id.field} className="space-y-1.5">
                  <dt className="flex items-baseline justify-between gap-2 text-xs">
                    <span className="font-semibold" style={{ color: "var(--text-secondary)" }}>{id.field}</span>
                    <span className="font-mono break-all text-right" style={{ color: "var(--text-primary)" }}>{id.value}</span>
                  </dt>
                  <dd className="code-paper flex items-center gap-3 p-2">
                    {id.face.linear
                      ? <Code128Svg code={id.face.linear} height={30} className="flex-1 min-w-0" style={{ height: 48 }} />
                      : <span className="flex-1 text-xs" style={{ color: "#333" }}>Not printable as Code 128</span>}
                    {id.face.qr && <QrSvg code={id.face.qr} quiet={1} style={{ width: 56, height: 56 }} />}
                  </dd>
                  {id.field === "EPC" && <p className="text-xs" style={{ color: "var(--text-muted)" }}>{service.describeEpc(id.value)}</p>}
                </div>
              ))}
            </dl>
          )}
        </Card>
      </div>

      <Card className="p-4 sm:p-5 space-y-3">
        <SectionTitle>History</SectionTitle>
        {!history ? <p className="text-sm" style={{ color: "var(--text-secondary)" }}>Reading the ledgers…</p> : (
          <>
            {history.entries.length === 0 && (
              <p className="text-sm" style={{ color: "var(--text-secondary)" }}>Never scanned, observed or counted.</p>
            )}
            <ol className="space-y-1" aria-label="item history, newest first" data-testid="item-history">
              {history.entries.map((h) => {
                const Icon = KIND_ICON[h.kind];
                const struck = Boolean(h.voidedBy);
                return (
                  <li key={h.event.event_id} className="flex gap-3 items-start py-2" style={{ borderBottom: "1px solid var(--border-subtle)" }}>
                    <Icon size={16} aria-hidden="true" className="mt-0.5 shrink-0" style={{ color: "var(--text-muted)" }} />
                    <div className="min-w-0 flex-1">
                      <p className="text-sm" style={{ color: struck ? "var(--text-secondary)" : "var(--text-primary)", textDecoration: struck ? "line-through" : undefined }}>
                        {describe(h)}
                      </p>
                      <p className="text-xs font-mono" style={{ color: "var(--text-muted)" }}>
                        {h.event.datetime_utc.replace("T", " ").replace("Z", " UTC")} · {h.event.user || h.event.reader_id || "reader"} · {h.event.event_id}
                      </p>
                      {h.voidedBy && (
                        <p className="text-xs mt-1"><Badge variant="warning">corrected</Badge>{" "}
                          <span style={{ color: "var(--text-secondary)" }}>voided by {h.voidedBy.event_id}{h.voidedBy.notes ? `: ${h.voidedBy.notes}` : ""}</span>
                        </p>
                      )}
                      {h.amendedBy && !h.voidedBy && (
                        <p className="text-xs mt-1"><Badge variant="warning">corrected</Badge>{" "}
                          <span style={{ color: "var(--text-secondary)" }}>amended by {h.amendedBy.event_id} to {h.amendedBy.location_context || "no place"}</span>
                        </p>
                      )}
                    </div>
                  </li>
                );
              })}
            </ol>
            <details>
              <summary className="ui-focus cursor-pointer text-sm font-semibold py-2" style={{ color: "var(--text-secondary)", minHeight: 44 }}>
                Item master rows for {itemId} ({history.itemRows.length})
              </summary>
              <ol className="space-y-1 text-xs font-mono">
                {history.itemRows.map((r) => (
                  <li key={r.event_id} style={{ color: "var(--text-secondary)" }}>
                    {r.datetime_utc} {r.action} by {r.user}: {r.description}{r.serial_number ? ` · ${r.serial_number}` : ""}{r.gtin ? ` · ${r.gtin}` : ""}{r.epc ? ` · ${r.epc}` : ""}
                  </li>
                ))}
              </ol>
            </details>
          </>
        )}
      </Card>
    </Page>
  );
}

function EditForm({ service, itemId, initial, onDone }: {
  service: LedgerService;
  itemId: string;
  initial: { description: string; category: string; gtin: string; serial_number: string; epc: string };
  onDone: (changed: boolean) => void;
}) {
  const [draft, setDraft] = useState({ ...initial });
  const [pin, setPin] = useState("");
  const [fieldErrors, setFieldErrors] = useState<FieldError[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (k: ItemField) => (e: React.ChangeEvent<HTMLInputElement>) => setDraft({ ...draft, [k]: e.target.value });
  const fe = (f: ItemField) => fieldErrors.find((x) => x.field === f)?.message;

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null); setFieldErrors([]);
    try {
      await service.reviseItem(itemId, draft, { pin });
      toast.success(`${itemId} revised.`);
      onDone(true);
    } catch (err) {
      if (err instanceof ItemDraftError) setFieldErrors(err.errors);
      else setError(errorText(err));
    } finally { setBusy(false); }
  }

  return (
    <Card className="p-4 sm:p-5 space-y-4">
      <SectionTitle>Edit {itemId}</SectionTitle>
      <form onSubmit={save} className="space-y-4" noValidate>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <Input id="edit-description" label="New description" value={draft.description} onChange={set("description")} error={fe("description")} />
          <Input id="edit-category" label="New category" value={draft.category} onChange={set("category")} error={fe("category")} />
          <Input id="edit-gtin" label="New GTIN" inputMode="numeric" value={draft.gtin} onChange={set("gtin")} error={fe("gtin")} />
          <Input id="edit-serial" label="New serial" value={draft.serial_number} onChange={set("serial_number")} error={fe("serial_number")} />
          <div className="sm:col-span-2">
            <Input id="edit-epc" label="New EPC" value={draft.epc} onChange={set("epc")} error={fe("epc")}
                   hint={draft.epc ? service.describeEpc(draft.epc) : undefined} />
          </div>
        </div>
        <FormError message={error} />
        <div className="max-w-xs"><AdminPinField id="edit-pin" value={pin} onChange={setPin} hint="A revise row is admin-only (manual 2.1)." /></div>
        <div className="flex flex-wrap gap-2">
          <Button type="submit" size="touch" disabled={!pin || busy} loading={busy}>Save revision</Button>
          <Button type="button" size="touch" variant="secondary" onClick={() => onDone(false)}>Cancel edit</Button>
        </div>
      </form>
    </Card>
  );
}

function LifecycleForm({ service, itemId, verb, onDone }: {
  service: LedgerService;
  itemId: string;
  verb: "retire" | "restore";
  onDone: (changed: boolean) => void;
}) {
  const [reason, setReason] = useState("");
  const [pin, setPin] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function go(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null);
    try {
      if (verb === "retire") await service.retireItem(itemId, reason, { pin });
      else await service.restoreItem(itemId, reason, { pin });
      toast.success(verb === "retire" ? `${itemId} retired.` : `${itemId} restored.`);
      onDone(true);
    } catch (err) { setError(errorText(err)); } finally { setBusy(false); }
  }

  return (
    <Card className="p-4 sm:p-5 space-y-4">
      <SectionTitle>{verb === "retire" ? `Retire ${itemId}` : `Restore ${itemId}`}</SectionTitle>
      <p className="text-sm" style={{ color: "var(--text-secondary)" }}>
        {verb === "retire"
          ? "The item stays in the ledger, struck through. Its history is kept, and it can be restored."
          : "A revise row after the retire brings it back; the retire stays in its history."}
      </p>
      <form onSubmit={go} className="space-y-4">
        <Input id={`${verb}-reason`} label={verb === "retire" ? "Why it is retired (required)" : "Why it is restored (required)"}
               value={reason} onChange={(e) => setReason(e.target.value)} maxLength={200} />
        <FormError message={error} />
        <div className="max-w-xs"><AdminPinField id={`${verb}-pin`} value={pin} onChange={setPin} /></div>
        <div className="flex flex-wrap gap-2">
          <Button type="submit" size="touch" variant={verb === "retire" ? "danger" : "primary"} style={verb === "retire" ? DANGER_TEXT : undefined} disabled={!pin || !reason.trim() || busy} loading={busy}>
            {verb === "retire" ? "Retire this item" : "Restore this item"}
          </Button>
          <Button type="button" size="touch" variant="secondary" onClick={() => onDone(false)}>
            {verb === "retire" ? "Keep it in use" : "Keep it retired"}
          </Button>
        </div>
      </form>
    </Card>
  );
}
