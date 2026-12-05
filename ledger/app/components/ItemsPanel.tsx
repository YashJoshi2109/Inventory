import { useRef, useState } from "react";
import toast from "react-hot-toast";
import { FileUp, KeyRound, Lock, PackagePlus } from "lucide-react";
import {
  Badge, Button, Card, Input, Page, PageHeader, SectionTitle, TBody, TD, TH, THead, TR, Table,
} from "@sear/ui";
import type { CatalogImportReport, LedgerService } from "../../service/ledgerService.ts";
import type { ItemRow } from "../../service/types.ts";

/**
 * Item master: register an item, import the catalog sheet, and view the
 * append-only master ledger -- laid out as the cloud Inventory page.
 *
 * GTIN validation happens in ledger/core via the service. This file only shows
 * the error it is given -- it does not know what a check digit is.
 */
export function ItemsPanel({
  service, items, onChanged,
}: { service: LedgerService; items: ItemRow[]; onChanged: () => void }) {
  const [description, setDescription] = useState("");
  const [category, setCategory] = useState("");
  const [gtin, setGtin] = useState("");
  const [serial, setSerial] = useState("");
  const [epc, setEpc] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [report, setReport] = useState<CatalogImportReport | null>(null);
  const [pin, setPin] = useState("");
  const [adminOpen, setAdminOpen] = useState(service.isAdminUnlocked());
  const [pending, setPending] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const fail = (err: unknown) => setError(err instanceof Error ? err.message : String(err));

  /** Manual §4: revise and retire are PIN-gated. The service holds the lock. */
  async function unlock(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      const ok = await service.unlockAdmin(pin);
      setAdminOpen(ok);
      setPin("");
      if (!ok) setError("that PIN does not match config.ini");
    } catch (err) { fail(err); }
  }

  async function retire(itemId: string) {
    setError(null);
    try {
      await service.reviseItem(itemId, "retire", {});
      onChanged();
    } catch (err) { fail(err); }
  }

  /**
   * Import the lab's catalog sheet: SEAR Lab Item Catalog.xlsx, Catalog tab,
   * downloaded as CSV. A dry run first, so nobody imports 141 rows blind.
   */
  async function pickFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setError(null); setReport(null); setPending(null);
    try {
      const text = await file.text();
      setReport(await service.importCatalog(text, { dryRun: true }));
      setPending(text);
    } catch (err) { fail(err); }
  }

  async function confirmImport() {
    if (!pending) return;
    setError(null);
    try {
      setReport(await service.importCatalog(pending));
      setPending(null);
      if (fileRef.current) fileRef.current.value = "";
      toast.success("Catalog imported. Nothing was edited or deleted.");
      onChanged();
    } catch (err) { fail(err); }
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      await service.addItem({ description, category, gtin, serial_number: serial, epc });
      setDescription(""); setCategory(""); setGtin(""); setSerial(""); setEpc("");
      toast.success("Item registered.");
      onChanged();
    } catch (err) { fail(err); }
  }

  return (
    <Page>
      <PageHeader
        eyebrow="Item master"
        title="Items"
        subtitle={`${items.length} row${items.length === 1 ? "" : "s"} in the item master. Rows are appended, never edited — a revision adds a row and the latest wins.`}
        actions={
          <>
            <input id="catalog-file" ref={fileRef} type="file" accept=".csv,text/csv"
                   onChange={pickFile} aria-label="catalog csv" className="sr-only" />
            <label
              htmlFor="catalog-file"
              className="ui-focus inline-flex items-center gap-2 px-5 rounded-xl text-sm font-semibold cursor-pointer"
              style={{
                minHeight: 44,
                background: "var(--bg-card)",
                border: "1px solid var(--border-card)",
                color: "var(--text-secondary)",
              }}
            >
              <FileUp size={16} aria-hidden="true" /> Import catalog CSV
            </label>
          </>
        }
      />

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

      {report && (
        <Card className="p-4 sm:p-5 space-y-3">
          <SectionTitle>Catalog sheet {report.dryRun ? "— dry run" : "— imported"}</SectionTitle>
          <ul className="text-sm space-y-1" style={{ color: "var(--text-primary)" }}>
            <li>{report.newItems} new {report.newItems === 1 ? "item" : "items"}</li>
            <li>{report.alreadyPresent} already in the master</li>
            {report.withoutLocation > 0 && (
              <li style={{ color: "var(--accent-warning-text)" }}>
                {report.withoutLocation} with no location — imported, but their status
                stays unknown rather than being placed somewhere plausible
              </li>
            )}
            {report.unmappedLocations.length > 0 && (
              <li style={{ color: "var(--accent-warning-text)" }}>
                not a printed place label: {report.unmappedLocations.join(", ")}
              </li>
            )}
          </ul>
          {report.dryRun
            ? <Button size="touch" onClick={confirmImport} disabled={!report.newItems}>
                Import {report.newItems} {report.newItems === 1 ? "row" : "rows"}
              </Button>
            : <p className="text-sm" style={{ color: "var(--accent-success-text)" }}>Imported. Nothing was edited or deleted.</p>}
        </Card>
      )}

      <div className="grid grid-cols-1 xl:grid-cols-3 gap-4 items-start">
        <Card className="xl:col-span-2 p-4 sm:p-5 space-y-4">
          <SectionTitle>Register an item</SectionTitle>
          <form onSubmit={submit} className="space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <Input id="item-description" label="Description (required)"
                     value={description} onChange={(e) => setDescription(e.target.value)} />
              <Input id="item-category" label="Category"
                     value={category} onChange={(e) => setCategory(e.target.value)} />
              <Input id="item-gtin" label="GTIN" inputMode="numeric"
                     value={gtin} onChange={(e) => setGtin(e.target.value)} />
              <Input id="item-serial" label="Serial number"
                     value={serial} onChange={(e) => setSerial(e.target.value)} />
              <div className="sm:col-span-2">
                <Input id="item-epc" label="EPC"
                       value={epc} onChange={(e) => setEpc(e.target.value)} />
              </div>
            </div>
            <Button type="submit" size="touch" disabled={!description.trim()}
                    leftIcon={<PackagePlus size={16} aria-hidden="true" />}>
              Register item
            </Button>
          </form>
        </Card>

        <Card className="p-4 sm:p-5 space-y-3">
          <SectionTitle>Admin</SectionTitle>
          {adminOpen ? (
            <div className="space-y-3">
              <p className="text-sm" style={{ color: "var(--accent-success-text)" }}>
                Admin unlocked — retire is available.
              </p>
              <Button size="touch" variant="secondary"
                      leftIcon={<Lock size={16} aria-hidden="true" />}
                      onClick={() => { service.lockAdmin(); setAdminOpen(false); }}>
                Lock
              </Button>
            </div>
          ) : (
            <form onSubmit={unlock} className="space-y-3">
              <Input id="admin-pin" type="password" label="Admin PIN"
                     hint="Needed to revise or retire an item."
                     value={pin} onChange={(e) => setPin(e.target.value)} />
              <Button type="submit" size="touch" variant="secondary" disabled={!pin}
                      leftIcon={<KeyRound size={16} aria-hidden="true" />}>
                Unlock
              </Button>
            </form>
          )}
        </Card>
      </div>

      <Table stack caption="Item master ledger">
        <THead>
          <TH>event_id</TH><TH>item_id</TH><TH>action</TH><TH>description</TH>
          <TH>GTIN</TH><TH>serial</TH><TH>EPC</TH><TH>by</TH>
          {adminOpen && <TH>admin</TH>}
        </THead>
        <TBody>
          {items.map((r) => (
            <TR key={r.event_id}>
              <TD label="event_id" mono>{r.event_id}</TD>
              <TD label="item_id" mono>{r.item_id}</TD>
              <TD label="action">
                <Badge variant={r.action === "retire" ? "danger" : r.action === "add" ? "success" : "primary"}>
                  {r.action}
                </Badge>
              </TD>
              <TD label="description">{r.description}</TD>
              <TD label="GTIN" mono>{r.gtin}</TD>
              <TD label="serial" mono>{r.serial_number}</TD>
              <TD label="EPC" mono>{r.epc}</TD>
              <TD label="by">{r.user}</TD>
              {adminOpen && (
                <TD label="admin">
                  {r.action === "retire" ? null : (
                    <Button size="touch" variant="danger" onClick={() => retire(r.item_id)}>
                      Retire
                    </Button>
                  )}
                </TD>
              )}
            </TR>
          ))}
        </TBody>
      </Table>
    </Page>
  );
}
