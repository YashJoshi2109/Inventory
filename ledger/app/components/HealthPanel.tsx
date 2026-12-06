import type { ReactNode } from "react";
import { AlertOctagon, CircleHelp, Database, ShieldCheck, ShieldAlert } from "lucide-react";
import { Card, Page, PageHeader, SectionTitle, StatCard, TBody, TD, TH, THead, TR, Table } from "@sear/ui";
import { netGuardState } from "../../bridge/netGuard.ts";
import type { BootstrapReport, CloudSyncStatus, EventRow, StatusView } from "../../service/types.ts";
import type { HostMeta } from "../../service/types.ts";
import type { StoreMeta } from "../../service/types.ts";

/** Shown as text, without a scheme: the offline bundle carries no absolute URL (bundle.test.ts). */
const DOWNLOAD_PAGE_TEXT = "inventory-brown-beta.vercel.app/download";

/**
 * Honesty panel.
 *
 * The manual forbids the UI from ever looking healthier than it is: undisclosed
 * simulated data is prohibited, and a missing source has to say so. So this
 * shows the unflattering numbers -- unknown scans, conflicts, non-contract event
 * types, and the count of network requests that escaped the local host.
 *
 * netGuard is diagnostics, not domain, which is why it is the one non-service
 * import allowed in a component.
 */
export function HealthPanel({
  status, hostMeta, storeMeta, report, degraded, phone = null, desktopCloud = null,
}: {
  /** The desktop program's cloud sync, which its main process runs (not counted by this page's guard). */
  desktopCloud?: CloudSyncStatus | null;
  status: StatusView | null;
  hostMeta: HostMeta | null;
  storeMeta: StoreMeta | null;
  report: BootstrapReport | null;
  degraded: boolean;
  /** Set in the installable phone build, which syncs through the cloud. */
  phone?: { persistence: "persisted" | "best-effort" | "unsupported"; cloud: CloudSyncStatus | null } | null;
}) {
  const net = netGuardState();
  const offline = net.externalCount === 0;
  const cloudLeft = (desktopCloud?.requests ?? 0) > 0 || Boolean(desktopCloud?.connected);

  return (
    <Page>
      <PageHeader
        eyebrow="Nothing hidden"
        title="Health"
        subtitle="The unflattering numbers: what left the machine, what did not match, what disagrees."
      />

      <div className="grid grid-cols-2 xl:grid-cols-4 gap-3">
        <StatCard title="External requests" value={net.externalCount}
                  icon={offline ? ShieldCheck : ShieldAlert} tone={offline ? "green" : "red"}
                  subtitle={`${net.localCount} local`} />
        <StatCard title="Event rows" value={storeMeta?.eventRowCount ?? 0} icon={Database} tone="blue"
                  subtitle={`${storeMeta?.itemRowCount ?? 0} item rows`} />
        <StatCard title="Unknown scans" value={status?.unknownScans.length ?? 0} icon={CircleHelp} tone="violet" />
        <StatCard title="Conflicts" value={status?.conflicts.length ?? 0} icon={AlertOctagon} tone="red" />
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-2 gap-4 items-start">
        <Card className="p-4 sm:p-5 space-y-3">
          <SectionTitle>{cloudLeft ? "Network" : "Offline guarantee"}</SectionTitle>
          <Note tone={offline ? "ok" : "error"}>
            External network requests since launch: <strong>{net.externalCount}</strong>
            {!offline
              ? " — the offline promise is broken; see the list below."
              : cloudLeft
                ? " from this page."
                : " — nothing has left this machine."}
          </Note>
          {desktopCloud && cloudLeft && (
            <Note tone="warn">
              Cloud sync {desktopCloud.connected ? "is on" : "was on"}: the program made{" "}
              <strong data-testid="health-cloud-requests">{desktopCloud.requests}</strong> request(s) to{" "}
              <span className="font-mono">{desktopCloud.endpoint}</span> since it started, only to that
              address and only while connected and online. Nothing else leaves this machine
              {hostMeta?.syncFolder ? " except the copies written to the shared sync folder" : ""}.
            </Note>
          )}
          <p className="text-xs" style={{ color: "var(--text-secondary)" }}>
            Local requests (to this host): {net.localCount}
          </p>
          {phone && (
            <Note tone="warn">
              This phone build is served by the cloud app, so its cloud sync is same-origin and is
              not in the count above. It made <strong>{phone.cloud?.requests ?? 0}</strong> request(s)
              to <span className="font-mono">{phone.cloud?.endpoint}</span> since this page opened,
              only while online and connected. Scanning and status never wait for them.
            </Note>
          )}
          {!offline && (
            <ul className="text-xs font-mono space-y-1">
              {net.records.filter((r) => r.external).map((r, i) => (
                <li key={i}>{r.method} {r.url}</li>
              ))}
            </ul>
          )}
        </Card>

        <Card className="p-4 sm:p-5 space-y-3">
          <SectionTitle>Storage</SectionTitle>
          {phone ? (
            <Note tone={phone.persistence === "persisted" ? "ok" : "warn"}>
              Phone build: the ledger lives in this browser&apos;s IndexedDB and reaches other devices
              through the cloud. Persistent storage:{" "}
              <strong data-testid="persistence">{phone.persistence}</strong>
              {phone.persistence === "persisted"
                ? " — the browser will not evict it."
                : " — the browser may evict it under storage pressure; sync to the cloud often."}
            </Note>
          ) : degraded ? (
            <Note tone="warn">
              No local host detected. Running on IndexedDB only — nothing is being
              mirrored to CSV, so a browser data wipe would lose this data.
              Launch via the exe to get CSV files on disk.
            </Note>
          ) : (
            <Note tone="ok">
              Host connected. Ledgers mirrored to <span className="font-mono">{hostMeta?.dataDir}</span>
            </Note>
          )}
          <KV rows={[
            ["device id", <span className="font-mono">{storeMeta?.deviceId ?? "—"}</span>],
            ["program version", <span className="font-mono">{storeMeta?.programVersion ?? "—"}</span>],
            ["schema version", <span className="font-mono">{storeMeta?.schemaVersion ?? "—"}</span>],
            ["status algorithm", <span className="font-mono">{storeMeta?.statusAlgorithmVersion ?? "—"}</span>],
            ["item rows", storeMeta?.itemRowCount ?? 0],
            ["event rows", storeMeta?.eventRowCount ?? 0],
          ]} />
        </Card>

        <Card className="p-4 sm:p-5 space-y-3">
          <SectionTitle>Last bootstrap</SectionTitle>
          {report ? (
            <KV rows={[
              ["imported from disk", `${report.importedFromDisk.items} items, ${report.importedFromDisk.events} events`],
              ["written to disk", `${report.writtenToDisk.items} items, ${report.writtenToDisk.events} events`],
              ["duplicates skipped", report.duplicatesSkipped],
              ["id collisions", report.collisions.length === 0
                ? "none"
                : <span style={{ color: "var(--accent-danger-text)" }}>{report.collisions.join(", ")}</span>],
            ]} />
          ) : <p style={{ color: "var(--text-secondary)" }}>—</p>}
        </Card>

        <Card className="p-4 sm:p-5 space-y-3">
          <SectionTitle>Conflicts</SectionTitle>
          {status && status.conflicts.length > 0 ? (
            <ul className="text-sm space-y-2" style={{ color: "var(--text-primary)" }}>
              {status.conflicts.map((c, i) => (
                <li key={i}>
                  <strong>{c.kind}</strong> on <span className="font-mono">{c.item_id}</span> — {c.detail}
                </li>
              ))}
            </ul>
          ) : <Note tone="ok">None.</Note>}
          {status && status.nonContractEventTypes.length > 0 && (
            <>
              <SectionTitle as="h3">Non-contract event types</SectionTitle>
              <Note tone="warn">
                These ledgers contain event types outside the manual&apos;s enum:{" "}
                <span className="font-mono">{status.nonContractEventTypes.join(", ")}</span>.
                They are read as identifier scans rather than dropped.
              </Note>
            </>
          )}
        </Card>

        <Card className="p-4 sm:p-5 space-y-3">
          <SectionTitle>Get the desktop app</SectionTitle>
          <p className="text-sm" style={{ color: "var(--text-secondary)" }}>
            The desktop program for Windows and Mac (CSV files on the computer, USB scanners) and
            the install steps for this phone app are on the cloud app&apos;s download page.
          </p>
          {phone ? (
            // Same origin as this phone build: an ordinary link, nothing is fetched in the background.
            <a
              href="/download"
              data-testid="get-desktop-app"
              className="inline-flex min-h-[44px] items-center rounded-xl px-4 text-sm font-semibold underline underline-offset-2"
              style={{ color: "var(--accent-text)", border: "1px solid var(--border-card)" }}
            >
              Open the download page
            </a>
          ) : (
            // The lab program and the desktop program make no network request, so the address is text to type.
            <p className="text-sm" style={{ color: "var(--text-primary)" }}>
              In a browser, go to{" "}
              <span className="font-mono" data-testid="get-desktop-app">{DOWNLOAD_PAGE_TEXT}</span>
            </p>
          )}
        </Card>
      </div>

      <section className="space-y-3">
        <SectionTitle>Unknown scans</SectionTitle>
        <p className="text-sm" style={{ color: "var(--text-secondary)" }}>
          Scans that matched no item. They are recorded, never discarded.
        </p>
        <RowsOrNone rows={status?.unknownScans ?? []} timeHead="time" caption="Unknown scans" />
      </section>

      <section className="space-y-3">
        <SectionTitle>Rows with unreadable timestamps</SectionTitle>
        <p className="text-sm" style={{ color: "var(--text-secondary)" }}>
          Kept out of status: a row whose time cannot be read could land anywhere in
          history. Fix the row in the CSV, or have an admin void it.
        </p>
        <RowsOrNone rows={status?.malformedRows ?? []} timeHead="datetime_utc" caption="Rows with unreadable timestamps" />
      </section>

      <section className="space-y-3">
        <SectionTitle>Rows dated in the future</SectionTitle>
        <p className="text-sm" style={{ color: "var(--text-secondary)" }}>
          Kept out of status: a reader or handheld with its clock ahead would otherwise pin an
          item where it says until that date. Fix the device's clock; an admin can void the rows.
        </p>
        <RowsOrNone rows={status?.futureRows ?? []} timeHead="datetime_utc" caption="Rows dated in the future" />
      </section>
    </Page>
  );
}

function Note({ tone, children }: { tone: "ok" | "warn" | "error"; children: ReactNode }) {
  const color = tone === "ok" ? "var(--accent-success-text)" : tone === "warn" ? "var(--accent-warning-text)" : "var(--accent-danger-text)";
  return <p className="text-sm" style={{ color }}>{children}</p>;
}

function KV({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className="grid grid-cols-[minmax(0,auto)_1fr] gap-x-4 gap-y-1.5 text-sm">
      {rows.map(([k, v]) => (
        <div key={k} className="contents">
          <dt style={{ color: "var(--text-secondary)" }}>{k}</dt>
          <dd className="min-w-0 break-words" style={{ color: "var(--text-primary)" }}>{v}</dd>
        </div>
      ))}
    </dl>
  );
}

function RowsOrNone({ rows, timeHead, caption }: { rows: EventRow[]; timeHead: string; caption: string }) {
  if (rows.length === 0) return <Note tone="ok">None.</Note>;
  return (
    <Table stack caption={caption}>
      <THead><TH>event_id</TH><TH>value</TH><TH>{timeHead}</TH><TH>by</TH></THead>
      <TBody>
        {rows.map((r) => (
          <TR key={r.event_id}>
            <TD label="event_id" mono>{r.event_id}</TD>
            <TD label="value" mono>{r.value}</TD>
            <TD label={timeHead} mono>{r.datetime_utc}</TD>
            <TD label="by">{r.user}</TD>
          </TR>
        ))}
      </TBody>
    </Table>
  );
}
