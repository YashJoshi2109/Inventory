import { useMemo, useState } from "react";
import { Search } from "lucide-react";
import { Card, EmptyState, SectionTitle } from "@sear/ui";
import {
  BACK_SHELF_ROWS, COMMAND_SHEET, commandLabel, itemIdentifiers, locationLabel, type LabelItem,
} from "../../service/codes.ts";
import { Code128Svg, QrSvg } from "./codes/Symbols.tsx";

/**
 * The codes a station reads, on screen: every item's identifiers, every shelf
 * and place, and the command sheet. Each is drawn as the symbol a scanner
 * reads, so a code can be scanned straight off this screen with a phone or a
 * 2D scanner while the printed label is being made.
 */

/** A white "paper" tile: scanners need black on white, whatever the theme. */
function Paper({ children, className = "" }: { children: React.ReactNode; className?: string }) {
  return <div className={`code-paper ${className}`}>{children}</div>;
}

export function ItemCodesView({ items }: { items: LabelItem[] }) {
  const [query, setQuery] = useState("");
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q
      ? items.filter((i) => [i.item_id, i.description, i.gtin, i.serial_number, i.epc]
        .some((v) => (v ?? "").toLowerCase().includes(q)))
      : items;
  }, [items, query]);
  const rows = useMemo(() => shown.slice(0, 200).map((i) => ({ item: i, ids: itemIdentifiers(i) })), [shown]);

  if (items.length === 0) {
    return (
      <Card className="p-2">
        <EmptyState
          title="No items yet"
          description="Register an item or import the catalog sheet on Item master. Each item's barcodes appear here, ready to scan or print."
        />
      </Card>
    );
  }
  return (
    <div className="space-y-4">
      <label className="relative block max-w-md">
        <span className="sr-only">filter items</span>
        <Search size={16} aria-hidden="true" className="absolute left-3 top-1/2 -translate-y-1/2 z-10 pointer-events-none"
                style={{ color: "var(--text-muted)" }} />
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Filter by name, id or code"
          className="ui-focus w-full rounded-xl text-sm pl-9 pr-3"
          style={{ minHeight: 44, background: "var(--bg-input)", border: "1px solid var(--border-card)", color: "var(--text-primary)" }}
        />
      </label>
      <p className="text-sm" style={{ color: "var(--text-muted)" }}>
        {shown.length} of {items.length} items{shown.length > 200 ? ", first 200 shown" : ""}.
      </p>
      <ul className="grid grid-cols-1 md:grid-cols-2 2xl:grid-cols-3 gap-3" aria-label="item codes">
        {rows.map(({ item, ids }) => (
          <li key={item.item_id}>
            <Card className="p-4 space-y-3 h-full">
              <div className="min-w-0">
                <p className="text-sm font-semibold truncate" style={{ color: "var(--text-primary)" }}>
                  {item.description || "(no description)"}
                </p>
                <p className="text-xs font-mono" style={{ color: "var(--text-muted)" }}>{item.item_id}</p>
              </div>
              {ids.length === 0 ? (
                <p className="text-sm" style={{ color: "var(--accent-warning-text)" }}>
                  No scannable code. Add a GTIN, serial or EPC to label this item.
                </p>
              ) : (
                <dl className="space-y-3">
                  {ids.map((id) => (
                    <div key={id.field} className="space-y-1.5">
                      <dt className="flex items-baseline justify-between gap-2 text-xs">
                        <span className="font-semibold" style={{ color: "var(--text-secondary)" }}>{id.field}</span>
                        <span className="font-mono break-all text-right" style={{ color: "var(--text-primary)" }}>{id.value}</span>
                      </dt>
                      <dd>
                        <Paper className="flex items-center gap-3 p-2">
                          {id.face.linear
                            ? <Code128Svg code={id.face.linear} height={30} className="flex-1 min-w-0" style={{ height: 44, maxWidth: 300 }} />
                            : <span className="flex-1 text-xs" style={{ color: "#333" }}>Not printable as Code 128</span>}
                          {id.face.qr && <QrSvg code={id.face.qr} quiet={1} style={{ width: 56, height: 56 }} />}
                        </Paper>
                      </dd>
                    </div>
                  ))}
                </dl>
              )}
            </Card>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function PlacesView({ locations }: { locations: Record<string, string> }) {
  const groups = useMemo(() => {
    const entries = Object.entries(locations);
    const shelfRe = /^(.*\S)\s+[A-Z]-\d+$/;
    const places = entries.filter(([, n]) => !shelfRe.test(n));
    const shelves = entries.filter(([, n]) => shelfRe.test(n));
    const byRow = new Map<string, [string, string][]>();
    for (const e of shelves) {
      const row = /([A-Z])-\d+$/.exec(e[1])![1];
      byRow.set(row, [...(byRow.get(row) ?? []), e]);
    }
    const rows = [...byRow.keys()].sort((a, b) =>
      (BACK_SHELF_ROWS as readonly string[]).indexOf(a) - (BACK_SHELF_ROWS as readonly string[]).indexOf(b));
    return { places, rows: rows.map((r) => ({ row: r, entries: byRow.get(r)! })) };
  }, [locations]);

  return (
    <div className="space-y-6">
      <section className="space-y-3" aria-labelledby="places-title">
        <SectionTitle><span id="places-title">Places ({groups.places.length})</span></SectionTitle>
        <ul className="grid gap-3" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 230px), 1fr))" }}
            aria-label="place codes">
          {groups.places.map(([code, name]) => <PlaceTile key={code} code={code} name={name} />)}
        </ul>
      </section>
      {groups.rows.length > 0 && (
        <section className="space-y-4" aria-labelledby="shelves-title">
          <SectionTitle>
            <span id="shelves-title">
              Back shelves ({groups.rows.reduce((n, r) => n + r.entries.length, 0)})
            </span>
          </SectionTitle>
          {groups.rows.map(({ row, entries }) => (
            <div key={row} className="space-y-2">
              <p className="text-xs font-semibold" style={{ color: "var(--text-secondary)" }}>Row {row}</p>
              <ul className="grid gap-2" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(96px, 1fr))" }}
                  aria-label={`shelf row ${row}`}>
                {entries.map(([code, name]) => <PlaceTile key={code} code={code} name={name} compact />)}
              </ul>
            </div>
          ))}
        </section>
      )}
    </div>
  );
}

function PlaceTile({ code, name, compact = false }: { code: string; name: string; compact?: boolean }) {
  const face = useMemo(() => locationLabel(code, name), [code, name]);
  if (compact) {
    return (
      <li className="min-w-0">
        <Paper className="p-2 flex flex-col items-center gap-1">
          {face.qr && <QrSvg code={face.qr} quiet={1} label={`QR code ${code}`} style={{ width: 72, height: 72 }} />}
          <p className="text-sm font-bold leading-none" style={{ color: "#000" }}>{face.title}</p>
          <p className="font-mono leading-tight text-center break-all" style={{ color: "#333", fontSize: 10 }}>{code}</p>
        </Paper>
      </li>
    );
  }
  return (
    <li className="min-w-0">
      <Paper className="p-2.5 flex items-center gap-3">
        {face.qr && <QrSvg code={face.qr} quiet={1} label={`QR code ${code}`} style={{ width: 76, height: 76, flex: "none" }} />}
        <div className="min-w-0">
          <p className="text-sm font-semibold leading-tight" style={{ color: "#000" }}>{face.title}</p>
          <p className="font-mono leading-tight break-all mt-1" style={{ color: "#333", fontSize: 11 }}>{code}</p>
        </div>
      </Paper>
    </li>
  );
}

export function CommandsView() {
  return (
    <ul className="grid grid-cols-1 lg:grid-cols-2 gap-3" aria-label="command codes">
      {COMMAND_SHEET.map((c) => {
        const face = commandLabel(c.code);
        return (
          <li key={c.code}>
            <Card className="p-4 space-y-3 h-full">
              <div>
                <p className="text-base font-semibold" style={{ color: "var(--text-primary)", fontFamily: "'Syne', sans-serif" }}>
                  {c.title}
                </p>
                <p className="text-sm" style={{ color: "var(--text-secondary)" }}>{c.meaning}</p>
              </div>
              <Paper className="flex items-center gap-3 p-3">
                <div className="flex-1 min-w-0 space-y-1">
                  {face.linear && <Code128Svg code={face.linear} height={30} style={{ width: "100%", height: 52 }} />}
                  <p className="font-mono text-sm text-center font-semibold" style={{ color: "#000" }}>{c.code}</p>
                </div>
                {face.qr && <QrSvg code={face.qr} quiet={1} style={{ width: 76, height: 76 }} />}
              </Paper>
              <p className="text-xs" style={{ color: "var(--text-muted)" }}>
                Order: <span className="font-mono">{c.sequence.join(", then ")}</span>
              </p>
            </Card>
          </li>
        );
      })}
    </ul>
  );
}
