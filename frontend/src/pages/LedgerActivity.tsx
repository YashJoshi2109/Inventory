import { useState } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import toast from "react-hot-toast";
import { BookOpenCheck, MapPinned } from "lucide-react";
import {
  Badge, Button, Card, EmptyState, Input, Page, PageHeader, SectionTitle, Table, TBody, TD, TH, THead, TR,
} from "@sear/ui";
import { ledgerApi, describeLedgerRow, type CloudLocation, type LedgerActivityRow } from "@/api/ledger";
import { useAuthStore } from "@/store/auth";
import { TwoWaySyncPanel } from "./ledger/TwoWaySyncPanel";

/**
 * The other direction of the ledger bridge: what phones and lab laptops have
 * recorded, as the cloud receives it. While an admin has two-way sync on, the
 * backend applies these scans to cloud stock; admins see what it applied, what
 * waits for review, and the re-sync check below the activity.
 *
 * Below it, the shelf mapping: which printed ledger label each cloud shelf is.
 * Nobody has ruled yet, so every shelf starts unmapped and says so.
 */
export function LedgerActivity() {
  const isAdmin = useAuthStore((s) => s.hasRole("admin"));
  const { data, isLoading, isError } = useQuery({
    queryKey: ["ledger-activity"],
    queryFn: () => ledgerApi.activity({ limit: 100 }),
    refetchInterval: 30_000,
  });

  return (
    <Page>
      <PageHeader
        eyebrow="Offline ledger"
        title="Ledger activity"
        subtitle="Scans recorded on phones and lab computers, newest first. They change cloud stock only while two-way sync is on."
      />

      <Card className="p-0 overflow-hidden">
        {isLoading ? (
          <p className="p-5 text-sm" style={{ color: "var(--text-muted)" }}>Loading ledger activity…</p>
        ) : isError ? (
          <p role="alert" className="p-5 text-sm" style={{ color: "var(--accent-danger-text, #dc2626)" }}>
            The ledger activity could not be loaded. Check your connection and reload the page.
          </p>
        ) : !data?.rows.length ? (
          <EmptyState
            icon={<BookOpenCheck size={40} aria-hidden="true" />}
            title="No ledger scans yet."
            description="When a phone or lab computer syncs with the cloud, its scans appear here."
          />
        ) : (
          <Table stack caption="Ledger scans from phones and lab computers">
            <THead>
              <TH>When</TH><TH>What happened</TH><TH>Item</TH><TH>Who</TH><TH>Device</TH>
            </THead>
            <TBody>
              {data.rows.map((r) => <ActivityRow key={r.event_id} row={r} />)}
            </TBody>
          </Table>
        )}
      </Card>

      {isAdmin && <TwoWaySyncPanel />}

      <ShelfMapping isAdmin={isAdmin} />
    </Page>
  );
}

function when(iso: string): string {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? new Date(t).toLocaleString() : iso;
}

function ActivityRow({ row }: { row: LedgerActivityRow }) {
  return (
    <TR>
      <TD label="When" className="md:whitespace-nowrap">{when(row.datetime_utc)}</TD>
      <TD label="What happened">
        {describeLedgerRow(row)}
        {row.notes && (
          <span className="block text-xs mt-0.5" style={{ color: "var(--text-muted)" }}>{row.notes}</span>
        )}
      </TD>
      <TD label="Item">
        {row.item ? (
          <Link to={`/inventory/${row.item.id}`} className="underline underline-offset-2">
            {row.item.name}
          </Link>
        ) : row.event_type === "location" || row.event_type === "command" ? (
          <span style={{ color: "var(--text-muted)" }}>—</span>
        ) : (
          <span className="font-mono text-xs" title="No cloud item carries this code">{row.value}</span>
        )}
      </TD>
      <TD label="Who">{row.user || "—"}</TD>
      <TD label="Device" mono className="md:whitespace-nowrap">{row.device_id}</TD>
    </TR>
  );
}

/**
 * The lab's ruling, per cloud shelf, on which printed ledger label it is.
 * Unmapped by default: the two sets of labels were made separately and the
 * page does not pretend to know which are the same place.
 */
function ShelfMapping({ isAdmin }: { isAdmin: boolean }) {
  const { data, isLoading } = useQuery({ queryKey: ["ledger-locations"], queryFn: ledgerApi.locations });
  if (isLoading || !data) return null;
  return (
    <section aria-labelledby="shelf-mapping" className="space-y-3">
      <SectionTitle>
        <span id="shelf-mapping" className="inline-flex items-center gap-2">
          <MapPinned size={16} aria-hidden="true" /> Cloud shelves in the ledger
        </span>
      </SectionTitle>
      <p className="text-sm max-w-prose" style={{ color: "var(--text-secondary)" }}>
        Each cloud shelf reaches phones and lab computers as a ledger location code. Until someone in the lab
        says a cloud shelf is the same place as a printed ledger label, it keeps its own code.
        {data.unmapped > 0 && (
          <> <strong>{data.unmapped} of {data.locations.length} shelves have no ruling yet.</strong></>
        )}
        {" "}A ruling applies to scans recorded after it; earlier ledger rows keep the code they were written with.
      </p>
      <Table stack caption="Cloud shelves and their ledger codes">
        <THead>
          <TH>Cloud shelf</TH><TH>Printed cloud label</TH><TH>Ledger code</TH>
          {isAdmin && <TH>Same place as a printed ledger label</TH>}
        </THead>
        <TBody>
          {data.locations.map((loc) => <MappingRow key={loc.location_id} loc={loc} editable={isAdmin} />)}
        </TBody>
      </Table>
    </section>
  );
}

function MappingRow({ loc, editable }: { loc: CloudLocation; editable: boolean }) {
  const qc = useQueryClient();
  const [code, setCode] = useState(loc.ledger_code ?? "");
  const save = useMutation({
    mutationFn: (value: string | null) => ledgerApi.mapLocation(loc.location_id, value),
    onSuccess: (r) => {
      toast.success(r.ledger_code ? `${loc.code} now publishes as ${r.ledger_code}` : `${loc.code} keeps its own code`);
      setCode(r.ledger_code ?? "");
      void qc.invalidateQueries({ queryKey: ["ledger-locations"] });
    },
    onError: (e: unknown) => {
      const detail = (e as { response?: { data?: { detail?: string } } }).response?.data?.detail;
      toast.error(detail ?? "The ruling was not saved");
    },
  });
  const inputId = `ledger-code-${loc.location_id}`;
  return (
    <TR>
      <TD label="Cloud shelf">{loc.name} <span className="font-mono text-xs">({loc.code})</span></TD>
      <TD label="Printed cloud label" mono>{loc.printed_labels.join(", ") || "—"}</TD>
      <TD label="Ledger code" mono className="md:whitespace-nowrap">
        {loc.publishes_as}{" "}
        {loc.ledger_code
          ? <Badge variant="success">ruled</Badge>
          : <Badge variant="warning">no ruling</Badge>}
      </TD>
      {editable && (
        <TD label="Same place as a printed ledger label">
          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={(e) => { e.preventDefault(); save.mutate(code.trim() || null); }}
          >
            <Input
              id={inputId}
              aria-label={`Printed ledger label for ${loc.code}`}
              placeholder="e.g. LOC-BACK-A1"
              value={code}
              onChange={(e) => setCode(e.target.value.toUpperCase())}
              className="font-mono w-40"
            />
            <Button type="submit" size="touch" variant="secondary" loading={save.isPending}>Save</Button>
            {loc.ledger_code && (
              <Button type="button" size="touch" variant="ghost" onClick={() => save.mutate(null)}>Clear</Button>
            )}
          </form>
        </TD>
      )}
    </TR>
  );
}
