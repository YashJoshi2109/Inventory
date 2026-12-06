import { useMemo, useState } from "react";
import { ClipboardList, Search } from "lucide-react";
import {
  Badge, Card, EmptyState, Input, Page, PageHeader, TBody, TD, TH, THead, TR, Table,
} from "@sear/ui";
import type { CorrectionMark, EventRow } from "../../service/types.ts";

/**
 * The raw event log, newest first. View-only: the ledger is append-only, so
 * there is deliberately nothing here that edits a row. The filter narrows what
 * is shown and nothing else.
 */
export function LogPanel({ events, marks }: {
  events: EventRow[];
  /** Rows a correction voided or amended: shown struck through, never hidden (manual section 4). */
  marks: Record<string, CorrectionMark>;
}) {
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
            {rows.map((r) => {
              const mark = marks[r.event_id];
              const strike = mark?.verb === "void" ? { textDecoration: "line-through", color: "var(--text-secondary)" } : undefined;
              return (
                <TR key={r.event_id} data-corrected={mark ? mark.verb : undefined}>
                  <TD label="event_id" mono><span style={strike}>{r.event_id}</span></TD>
                  <TD label="time (UTC)" mono><span style={strike}>{r.datetime_utc}</span></TD>
                  <TD label="type"><Badge variant="default">{r.event_type}</Badge></TD>
                  <TD label="value" mono><span style={strike}>{r.value}</span></TD>
                  <TD label="location" mono>
                    <span style={mark ? { textDecoration: "line-through", color: "var(--text-secondary)" } : undefined}>{r.location_context}</span>
                    {mark?.verb === "amend" && <span className="block">{mark.location || "(no place)"}</span>}
                  </TD>
                  <TD label="command"><span style={strike}>{r.command_context}</span></TD>
                  <TD label="user">{r.user}</TD>
                  <TD label="notes" className="text-xs">
                    {mark && (
                      <span className="block mb-1">
                        <Badge variant="warning">corrected</Badge>{" "}
                        <span style={{ color: "var(--text-secondary)" }}>
                          {mark.verb === "void" ? "voided" : "amended"} by {mark.by}{mark.reason ? `: ${mark.reason}` : ""}
                        </span>
                      </span>
                    )}
                    {r.notes}
                  </TD>
                </TR>
              );
            })}
          </TBody>
        </Table>
      )}
    </Page>
  );
}
