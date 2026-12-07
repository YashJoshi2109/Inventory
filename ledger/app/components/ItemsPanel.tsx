import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import toast from "react-hot-toast";
import { Camera, FileUp, PackagePlus, Printer, Search } from "lucide-react";
import {
  Badge, Button, Card, Input, Page, PageHeader, SectionTitle, TBody, TD, TH, THead, TR, Table,
} from "@sear/ui";
import { ItemDraftError, type CatalogImportReport, type LedgerService } from "../../service/ledgerService.ts";
import type { FieldError, ItemField, ItemRow, StatusRow, StockBalance } from "../../service/types.ts";
import type { LabelItem } from "../../service/codes.ts";
import { CommandsView, ItemCodesView, PlacesView } from "./CodeViews.tsx";
import { FormError, errorText } from "./AdminPin.tsx";
import { RelabelView } from "./RelabelView.tsx";
import { OnHand } from "./StatusTable.tsx";

/** The Items tab's views. Codes and relabel live here rather than as more top-level tabs (Hick: seven at most). */
export type ItemsView = "master" | "relabel" | "codes" | "places" | "commands";

const VIEWS: { id: ItemsView; label: string; title: string; print: "items" | "shelves" | "commands" }[] = [
  { id: "master", label: "Item master", title: "Items", print: "items" },
  { id: "relabel", label: "Relabel", title: "Relabel an item", print: "items" },
  { id: "codes", label: "Item codes", title: "Item codes", print: "items" },
  { id: "places", label: "Places", title: "Places and shelves", print: "shelves" },
  { id: "commands", label: "Commands", title: "Command sheet", print: "commands" },
];

const VIEW_SUBTITLE: Record<Exclude<ItemsView, "master">, string> = {
  relabel: "Give an item its permanent tag. Scan the label it carries now, then its new RFID tag or GTIN barcode. The old label keeps finding it.",
  codes: "Every item's scannable codes, drawn as the scanner reads them.",
  places: "Every shelf and place this station knows. Scan one, then items, to put them there. Printed labels carry Code 128; the QR here is for a phone camera.",
  commands: "Exactly the commands this station acts on. Scan one, then the items it applies to.",
};

/** The value of the category select that opens a free-text field. */
const NEW_CATEGORY = "__new__";
/** Rows of the item list shown before "show all". A lab master is a few hundred. */
const LIST_PAGE = 100;

/**
 * Item master: register an item, find one and open it, import the catalog
 * sheet, relabel. Every change is a new row; nothing here edits or deletes.
 *
 * Validation happens in ledger/core through the service. This file shows the
 * messages it is given, per field; it does not know what a check digit is.
 */
export function ItemsPanel({
  service, items, rows, onChanged, view, onView, labelItems, onPrint, onOpenItem, firstRun, stock = {},
}: {
  service: LedgerService;
  items: ItemRow[];
  /** Status rows: one per item, retired ones included. */
  rows: StatusRow[];
  onChanged: () => void;
  view: ItemsView;
  onView: (v: ItemsView) => void;
  /** Current items, one per item id, for codes and labels. */
  labelItems: LabelItem[];
  onPrint: (kind: "items" | "shelves" | "commands") => void;
  onOpenItem: (itemId: string) => void;
  /** Shown above the forms while the item master is empty, where the cloud can fill it. */
  firstRun?: ReactNode;
  /** The cloud's count per shelf, by item_id (StatusView.stock). */
  stock?: Record<string, StockBalance>;
}) {
  const [description, setDescription] = useState("");
  const [category, setCategory] = useState("");
  const [newCategory, setNewCategory] = useState("");
  const [categories, setCategories] = useState<string[]>([]);
  const [gtin, setGtin] = useState("");
  const [serial, setSerial] = useState("");
  const [epc, setEpc] = useState("");
  const [photo, setPhoto] = useState<File | null>(null);
  const [fieldErrors, setFieldErrors] = useState<FieldError[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [report, setReport] = useState<CatalogImportReport | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [showAll, setShowAll] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => { void service.itemCategories().then(setCategories); }, [service, items]);

  const fieldError = (f: ItemField) => fieldErrors.find((e) => e.field === f)?.message;
  const epcPreview = epc.trim() ? service.describeEpc(epc) : "";

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = q
      ? rows.filter((r) => [r.item_id, r.description, r.category, r.gtin, r.serial_number, r.epc]
        .some((v) => v.toLowerCase().includes(q)))
      : rows;
    return list;
  }, [rows, query]);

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
    } catch (err) { setError(errorText(err)); }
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
    } catch (err) { setError(errorText(err)); }
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null); setFieldErrors([]); setBusy(true);
    try {
      const cat = category === NEW_CATEGORY ? newCategory : category;
      const row = await service.addItem({ description, category: cat, gtin, serial_number: serial, epc });
      if (photo) {
        await service.saveItemPhoto(row.item_id, photo).catch((err) => toast.error(`Item registered; photo not kept: ${errorText(err)}`));
      }
      setDescription(""); setCategory(""); setNewCategory(""); setGtin(""); setSerial(""); setEpc(""); setPhoto(null);
      toast.success("Item registered.");
      onChanged();
    } catch (err) {
      if (err instanceof ItemDraftError) setFieldErrors(err.errors);
      else setError(errorText(err));
    } finally { setBusy(false); }
  }

  const current = VIEWS.find((v) => v.id === view)!;
  const switcher = (
    <div className="grid grid-cols-2 sm:flex sm:flex-wrap gap-1" role="group" aria-label="items view">
      {VIEWS.map((v) => (
        <button
          key={v.id}
          type="button"
          aria-pressed={view === v.id}
          onClick={() => onView(v.id)}
          className="ui-focus shrink-0 px-4 rounded-xl text-sm font-semibold transition-colors"
          style={{
            minHeight: 44,
            background: view === v.id ? "rgba(var(--accent-rgb), 0.12)" : "var(--bg-card)",
            border: view === v.id ? "1px solid var(--accent)" : "1px solid var(--border-card)",
            color: view === v.id ? "var(--accent-text)" : "var(--text-secondary)",
          }}
        >
          {v.label}
        </button>
      ))}
    </div>
  );
  const printButton = (
    <Button size="touch" variant="secondary" onClick={() => onPrint(current.print)}
            leftIcon={<Printer size={16} aria-hidden="true" />}>
      {current.print === "commands" ? "Print command sheet" : current.print === "shelves" ? "Print shelf labels" : "Print item labels"}
    </Button>
  );

  if (view !== "master") {
    return (
      <Page>
        <PageHeader
          eyebrow={view === "relabel" ? "Item master" : "Codes to scan"}
          title={current.title}
          subtitle={VIEW_SUBTITLE[view]}
          actions={view === "relabel" ? undefined : printButton}
        />
        {switcher}
        {view === "relabel" && <RelabelView service={service} onChanged={onChanged} onOpenItem={onOpenItem} />}
        {view === "codes" && <ItemCodesView items={labelItems} />}
        {view === "places" && <PlacesView locations={service.config.locations} />}
        {view === "commands" && <CommandsView />}
      </Page>
    );
  }

  const retiredCount = rows.filter((r) => r.status_label === "RETIRED").length;
  const listed = showAll ? shown : shown.slice(0, LIST_PAGE);

  return (
    <Page>
      <PageHeader
        eyebrow="Item master"
        title="Items"
        subtitle={`${rows.length - retiredCount} in use${retiredCount ? `, ${retiredCount} retired` : ""}. Every change adds a row; the latest row of an item wins, and nothing is ever deleted.`}
        actions={
          <>
            <input id="catalog-file" ref={fileRef} type="file" accept=".csv,text/csv"
                   onChange={pickFile} aria-label="catalog csv" className="sr-only" />
            <label
              htmlFor="catalog-file"
              className="ui-focus inline-flex items-center gap-2 px-5 rounded-xl text-sm font-semibold cursor-pointer"
              style={{ minHeight: 44, background: "var(--bg-card)", border: "1px solid var(--border-card)", color: "var(--text-secondary)" }}
            >
              <FileUp size={16} aria-hidden="true" /> Import catalog CSV
            </label>
            {printButton}
          </>
        }
      />
      {switcher}

      <FormError message={error} />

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

      {items.length === 0 && firstRun && <Card>{firstRun}</Card>}

      <Card className="p-4 sm:p-5 space-y-4">
        <SectionTitle>Register an item</SectionTitle>
        <form onSubmit={submit} className="space-y-4" noValidate>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Input id="item-description" label="Description (required)" maxLength={200}
                   value={description} onChange={(e) => setDescription(e.target.value)}
                   error={fieldError("description")} />
            <div className="flex flex-col gap-1.5">
              <label htmlFor="item-category" className="text-[13px] font-semibold" style={{ color: "var(--text-secondary)" }}>
                Category
              </label>
              <select id="item-category" value={category} onChange={(e) => setCategory(e.target.value)}
                      className="ui-focus w-full rounded-xl px-3 text-sm"
                      style={{ minHeight: 44, background: "var(--bg-input)", border: "1px solid var(--border-subtle)", color: "var(--text-primary)" }}>
                <option value="">No category</option>
                {categories.map((c) => <option key={c} value={c}>{c}</option>)}
                <option value={NEW_CATEGORY}>A new category…</option>
              </select>
              {fieldError("category") && <p className="text-xs" style={{ color: "var(--accent-danger-text)" }}>{fieldError("category")}</p>}
            </div>
            {category === NEW_CATEGORY && (
              <Input id="item-new-category" label="New category" maxLength={60}
                     hint="Added to the list for everyone once the item syncs."
                     value={newCategory} onChange={(e) => setNewCategory(e.target.value)} />
            )}
            <Input id="item-gtin" label="GTIN" inputMode="numeric" autoComplete="off"
                   hint="8, 12, 13 or 14 digits; the check digit is verified."
                   value={gtin} onChange={(e) => setGtin(e.target.value)} error={fieldError("gtin")} />
            <Input id="item-serial" label="Serial number" autoComplete="off"
                   hint="The printed label, e.g. T-0042."
                   value={serial} onChange={(e) => setSerial(e.target.value)} error={fieldError("serial_number")} />
            <div className="sm:col-span-2">
              <Input id="item-epc" label="EPC" autoComplete="off" spellCheck={false}
                     value={epc} onChange={(e) => setEpc(e.target.value)} error={fieldError("epc")}
                     hint={epcPreview || "The RFID tag's EPC, 24 hexadecimal digits for SGTIN-96 or GIAI-96."} />
            </div>
            {service.canKeepPhotos() && (
              <div className="sm:col-span-2 flex flex-col gap-1.5">
                <label htmlFor="item-photo" className="text-[13px] font-semibold inline-flex items-center gap-1.5"
                       style={{ color: "var(--text-secondary)" }}>
                  <Camera size={14} aria-hidden="true" /> Photo (optional)
                </label>
                <input id="item-photo" type="file" accept="image/*" capture="environment"
                       onChange={(e) => setPhoto(e.target.files?.[0] ?? null)}
                       className="ui-focus text-sm" style={{ minHeight: 44, color: "var(--text-secondary)" }}
                       aria-describedby="item-photo-hint" />
                <p id="item-photo-hint" className="text-xs" style={{ color: "var(--text-muted)" }}>
                  Kept on this phone only: photos are not ledger rows and do not sync.
                </p>
              </div>
            )}
          </div>
          <Button type="submit" size="touch" disabled={!description.trim() || busy} loading={busy}
                  leftIcon={<PackagePlus size={16} aria-hidden="true" />}>
            Register item
          </Button>
        </form>
      </Card>

      <section className="space-y-3" aria-labelledby="items-list-title">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <h2 id="items-list-title" className="font-display text-lg font-bold" style={{ color: "var(--text-primary)" }}>
            Every item
          </h2>
          <label className="relative block w-full sm:w-80">
            <span className="sr-only">find an item</span>
            <Search size={16} aria-hidden="true" className="absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
                    style={{ color: "var(--text-muted)" }} />
            <input
              type="search" value={query} onChange={(e) => setQuery(e.target.value)}
              placeholder="Name, id, serial, GTIN or EPC"
              className="ui-focus w-full rounded-xl text-sm pl-9 pr-3"
              style={{ minHeight: 44, background: "var(--bg-input)", border: "1px solid var(--border-card)", color: "var(--text-primary)" }}
            />
          </label>
        </div>
        {rows.length === 0 ? (
          <p className="text-sm" style={{ color: "var(--text-secondary)" }}>No items yet. Register one above or import the catalog sheet.</p>
        ) : (
          <Table stack caption="Every item, retired ones struck through">
            <THead>
              <TH>Item</TH><TH>Description</TH><TH>Category</TH><TH>Where</TH><TH>On hand</TH><TH>Codes</TH>
            </THead>
            <TBody>
              {listed.map((r) => {
                const retired = r.status_label === "RETIRED";
                return (
                  <TR key={r.item_id}>
                    <TD label="Item" mono className="md:whitespace-nowrap">
                      <button type="button" onClick={() => onOpenItem(r.item_id)}
                              className="ui-focus rounded-lg px-2 -mx-2 font-mono text-xs font-semibold underline underline-offset-4"
                              style={{ minHeight: 44, color: "var(--accent-text)", textDecorationLine: retired ? "line-through underline" : "underline" }}>
                        {r.item_id}
                      </button>
                    </TD>
                    <TD label="Description">
                      <span style={retired ? { textDecoration: "line-through", color: "var(--text-secondary)" } : undefined}>
                        {r.description}
                      </span>
                      {retired && <span className="ml-2"><Badge variant="danger">retired</Badge></span>}
                    </TD>
                    <TD label="Category">{r.category || <span style={{ color: "var(--text-secondary)" }}>—</span>}</TD>
                    <TD label="Where">{retired ? <span style={{ color: "var(--text-secondary)" }}>—</span> : r.status_label}</TD>
                    <TD label="On hand"><OnHand balance={stock[r.item_id]} /></TD>
                    <TD label="Codes" mono className="text-xs">
                      {[r.serial_number, r.gtin, r.epc].filter(Boolean).join(" · ") || <span style={{ color: "var(--text-secondary)" }}>none</span>}
                    </TD>
                  </TR>
                );
              })}
            </TBody>
          </Table>
        )}
        {shown.length > LIST_PAGE && !showAll && (
          <Button size="touch" variant="secondary" onClick={() => setShowAll(true)}>
            Show all {shown.length} items
          </Button>
        )}
        <details className="rounded-2xl" style={{ border: "1px solid var(--border-card)" }}>
          <summary className="ui-focus cursor-pointer px-4 py-3 text-sm font-semibold rounded-2xl"
                   style={{ minHeight: 44, color: "var(--text-secondary)" }}>
            The item master ledger: all {items.length} row{items.length === 1 ? "" : "s"}, as written
          </summary>
          <div className="p-2">
            <Table stack caption="Item master ledger">
              <THead>
                <TH>event_id</TH><TH>item_id</TH><TH>action</TH><TH>description</TH>
                <TH>GTIN</TH><TH>serial</TH><TH>EPC</TH><TH>by</TH>
              </THead>
              <TBody>
                {items.map((r) => (
                  <TR key={r.event_id}>
                    <TD label="event_id" mono>{r.event_id}</TD>
                    <TD label="item_id" mono>{r.item_id}</TD>
                    <TD label="action">
                      <Badge variant={r.action === "retire" ? "danger" : r.action === "add" ? "success" : "primary"}>{r.action}</Badge>
                    </TD>
                    <TD label="description">{r.description}</TD>
                    <TD label="GTIN" mono>{r.gtin}</TD>
                    <TD label="serial" mono>{r.serial_number}</TD>
                    <TD label="EPC" mono>{r.epc}</TD>
                    <TD label="by">{r.user}</TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          </div>
        </details>
      </section>
    </Page>
  );
}
