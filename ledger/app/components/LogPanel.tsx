import { useMemo, useState } from "react";
import { ClipboardList, Search } from "lucide-react";
import {
  Badge, Card, EmptyState, Input, Page, PageHeader, TBody, TD, TH, THead, TR, Table,
} from "@sear/ui";
import type { EventRow } from "../../service/types.ts";

/**
 * The raw event log, newest first. View-only: the ledger is append-only, so
 * there is deliberately nothing here that edits a row. The filter narrows what
 * is shown and nothing else.
 */
export function LogPanel({ events }: { events: EventRow[] }) {
  const [q, setQ] = useState("");
  const rows = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const newestFirst = [...events].reverse();
    if (!needle) return newestFirst;
    return newestFirst.filter((r) =>
      [r.event_id, r.value, r.event_type, r.location_context, r.command_context, r.user, r.notes]
        .some((v) => v.toLowerCase().includes(needle)));
  }, [events, q]);

  return (
    <Page>
      <PageHeader
        eyebrow="Append-only"
        title="Event log"
        subtitle={`${events.length} event${events.length === 1 ? "" : "s"}. Newest first. Nothing here can be edited or deleted — corrections are new rows.`}
      />
      <div className="max-w-md">
        <Input
          id="log-filter"
          label="Filter"
          type="search"
          placeholder="value, user, type, place…"
          leftIcon={<Search size={16} aria-hidden="true" />}
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
      </div>
      {rows.length === 0 ? (
        <Card>
          <EmptyState
            icon={<ClipboardList size={40} aria-hidden="true" />}
            title={events.length === 0 ? "No events yet." : "Nothing matches that filter."}
            description={events.length === 0 ? "Every scan is appended here." : undefined}
          />
        </Card>
      ) : (
        <Table stack caption="Event log, newest first">
          <THead>
            <TH>event_id</TH><TH>time (UTC)</TH><TH>type</TH><TH>value</TH>
            <TH>location</TH><TH>command</TH><TH>user</TH><TH>notes</TH>
          </THead>
          <TBody>
            {rows.map((r) => (
              <TR key={r.event_id}>
                <TD label="event_id" mono>{r.event_id}</TD>
                <TD label="time (UTC)" mono>{r.datetime_utc}</TD>
                <TD label="type"><Badge variant="default">{r.event_type}</Badge></TD>
                <TD label="value" mono>{r.value}</TD>
                <TD label="location" mono>{r.location_context}</TD>
                <TD label="command">{r.command_context}</TD>
                <TD label="user">{r.user}</TD>
                <TD label="notes" className="text-xs">{r.notes}</TD>
              </TR>
            ))}
          </TBody>
        </Table>
      )}
    </Page>
  );
}
