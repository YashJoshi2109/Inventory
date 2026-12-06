import { useState } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import toast from "react-hot-toast";
import { CheckCircle2, ClipboardCheck, ListChecks, ScanSearch } from "lucide-react";
import {
  Badge, Button, Card, EmptyState, SectionTitle, Table, TBody, TD, TH, THead, TR,
} from "@sear/ui";
import {
  apiDetail, syncApi, type IngestReport, type Review, type ReviewEvent,
} from "@/api/ledger";
import { INGEST_QUERY_KEY } from "@/components/layout/TwoWaySyncControl";
import { Modal } from "@/components/ui/Modal";
import { MODE_LABEL, MODE_MEANING, REVIEW_TITLE, reviewActions, sinceLabel } from "@/lib/twoWaySync";

const REVIEWS_KEY = ["ledger-reviews"] as const;
const REFRESH_MS = 30_000;

/**
 * Admin half of the Ledger page: where two-way sync stands, what it would do
 * or did, the needs-review list, and the re-sync check. The switch itself is
 * in the top bar (and the phone's More sheet); this page explains it.
 */
export function TwoWaySyncPanel() {
  return (
    <>
      <SyncSummary />
      <ReviewList />
      <ResyncCheckCard />
    </>
  );
}

function SyncSummary() {
  const qc = useQueryClient();
  const { data, isLoading, isError } = useQuery({
    queryKey: INGEST_QUERY_KEY, queryFn: syncApi.ingestState, refetchInterval: REFRESH_MS,
  });
  const run = useMutation({
    mutationFn: (dry: boolean) => syncApi.runIngest(dry),
    onSuccess: (r) => {
      toast.success(r.dry_run ? `Dry run: ${r.applied} would apply, ${r.held} would wait for review`
        : `Applied ${r.applied}, ${r.held} waiting for review`);
      void qc.invalidateQueries({ queryKey: INGEST_QUERY_KEY });
      void qc.invalidateQueries({ queryKey: REVIEWS_KEY });
    },
    onError: (e: unknown) => toast.error(apiDetail(e, "The run did not start; try again")),
  });

  return (
    <section aria-labelledby="two-way-heading" className="space-y-3">
      <SectionTitle><span id="two-way-heading">Phone and desktop scans into cloud stock</span></SectionTitle>
      <Card className="p-4 sm:p-5 space-y-4">
        {isLoading ? (
          <p className="text-sm" style={{ color: "var(--text-muted)" }}>Loading two-way sync…</p>
        ) : isError || !data ? (
          <p role="alert" className="text-sm" style={{ color: "var(--accent-danger-text)" }}>
            Two-way sync status could not be loaded. Reload the page; if it stays, check the backend logs.
          </p>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant={data.mode === "on" ? "success" : data.mode === "dry_run" ? "warning" : "default"} dot>
                {MODE_LABEL[data.mode]}
              </Badge>
              {data.forced_off && <Badge variant="danger">held off by the deployment</Badge>}
              <span className="text-sm" style={{ color: "var(--text-secondary)" }}>
                {data.changed_by
                  ? `Set by ${data.changed_by} ${sinceLabel(data.changed_at, Date.now())}.`
                  : `Default from the deployment (${data.env_default}).`}
              </span>
            </div>
            <p className="text-sm max-w-prose" style={{ color: "var(--text-primary)" }}>{MODE_MEANING[data.mode]}</p>
            <div className="grid gap-4 md:grid-cols-2">
              <RunReport title="Last applied" report={data.last_run} />
              <RunReport title="Last dry run" report={data.last_dry_run} showChanges />
            </div>
            <div className="flex flex-wrap gap-2">
              <Button size="touch" variant="secondary" loading={run.isPending && run.variables === true}
                      onClick={() => run.mutate(true)}>
                Run a dry run now
              </Button>
              {data.mode === "on" && (
                <Button size="touch" loading={run.isPending && run.variables === false} onClick={() => run.mutate(false)}>
                  Apply new scans now
                </Button>
              )}
            </div>
          </>
        )}
      </Card>
    </section>
  );
}

function RunReport({ title, report, showChanges = false }: {
  title: string; report: IngestReport | null; showChanges?: boolean;
}) {
  if (!report) {
    return (
      <div className="space-y-1">
        <h3 className="text-sm font-semibold" style={{ color: "var(--text-primary)" }}>{title}</h3>
        <p className="text-sm" style={{ color: "var(--text-muted)" }}>Never run.</p>
      </div>
    );
  }
  const counts: [string, number][] = [
    ["applied", report.applied], ["already true", report.noop], ["waiting for review", report.held],
    ["not stock changes", report.skipped], ["items created", report.items_created],
  ];
  return (
    <div className="space-y-2" data-testid={showChanges ? "dry-run-report" : "last-run-report"}>
      <h3 className="text-sm font-semibold" style={{ color: "var(--text-primary)" }}>
        {title} <span className="font-normal" style={{ color: "var(--text-muted)" }}>
          {sinceLabel(report.finished_at || report.started_at, Date.now())}
        </span>
      </h3>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm">
        {counts.map(([label, n]) => (
          <div key={label} className="flex justify-between gap-2">
            <dt style={{ color: "var(--text-secondary)" }}>{label}</dt>
            <dd className="font-mono" style={{ color: "var(--text-primary)" }}>{n}</dd>
          </div>
        ))}
      </dl>
      {report.errors.length > 0 && (
        <p role="alert" className="text-sm" style={{ color: "var(--accent-danger-text)" }}>
          {report.errors.length} row(s) failed and are on the review list.
        </p>
      )}
      {showChanges && report.changes.length > 0 && (
        <details className="text-sm">
          <summary className="cursor-pointer min-h-[44px] inline-flex items-center" style={{ color: "var(--accent)" }}>
            What it would change ({report.changes.length})
          </summary>
          <ul className="mt-1 space-y-0.5 font-mono text-xs" style={{ color: "var(--text-secondary)" }}>
            {report.changes.map((line) => <li key={line}>{line}</li>)}
          </ul>
        </details>
      )}
    </div>
  );
}

function eventWords(e: ReviewEvent): string {
  const where = e.location_context ? ` ${e.location_context}` : "";
  const what = e.command_context || e.event_type;
  return `${what}${where}`;
}

function ReviewList() {
  const { data, isLoading, isError } = useQuery({
    queryKey: REVIEWS_KEY, queryFn: () => syncApi.reviews("open"), refetchInterval: REFRESH_MS,
  });
  return (
    <section id="review" aria-labelledby="review-heading" className="space-y-3 scroll-mt-20">
      <SectionTitle>
        <span id="review-heading" className="inline-flex items-center gap-2">
          <ListChecks size={16} aria-hidden="true" /> Needs review
        </span>
      </SectionTitle>
      <p className="text-sm max-w-prose" style={{ color: "var(--text-secondary)" }}>
        Scans the cloud will not apply on its own: two devices disagreeing within seconds, a shelf or item it does not
        know, or a move its stock cannot carry out. Keeping one side of a conflict voids the others on every phone and
        computer at their next sync.
      </p>
      <Card className="p-0 overflow-hidden">
        {isLoading ? (
          <p className="p-5 text-sm" style={{ color: "var(--text-muted)" }}>Loading the review list…</p>
        ) : isError ? (
          <p role="alert" className="p-5 text-sm" style={{ color: "var(--accent-danger-text)" }}>
            The review list could not be loaded. Reload the page.
          </p>
        ) : !data?.length ? (
          <EmptyState icon={<CheckCircle2 size={40} aria-hidden="true" />} title="Nothing to review."
                      description="Scans the cloud cannot apply on its own will wait here." />
        ) : (
          <ul className="divide-y" style={{ borderColor: "var(--border-subtle)" }}>
            {data.map((r) => <ReviewRow key={r.id} review={r} />)}
          </ul>
        )}
      </Card>
    </section>
  );
}

function ReviewRow({ review }: { review: Review }) {
  const qc = useQueryClient();
  const [keep, setKeep] = useState(review.events[0]?.event_id ?? "");
  // Keeping one side and voiding both append rows every device obeys: asked first.
  const [asking, setAsking] = useState<"keep" | "void" | null>(null);
  const done = (msg: string) => {
    toast.success(msg);
    void qc.invalidateQueries({ queryKey: REVIEWS_KEY });
    void qc.invalidateQueries({ queryKey: INGEST_QUERY_KEY });
  };
  const fail = (e: unknown) => toast.error(apiDetail(e, "The review was not saved; try again"));
  const resolve = useMutation({ mutationFn: () => syncApi.resolve(review.id, keep),
    onSuccess: (r) => done(`Kept ${keep}; voided ${r.voids.length} on every device`), onError: fail });
  const retry = useMutation({ mutationFn: () => syncApi.retry(review.id),
    onSuccess: () => done("Tried again"), onError: fail });
  const dismiss = useMutation({ mutationFn: (v: boolean) => syncApi.dismiss(review.id, v),
    onSuccess: (_r, v) => done(v ? "Dismissed and voided on every device" : "Dismissed"), onError: fail });
  const busy = resolve.isPending || retry.isPending || dismiss.isPending;
  const actions = reviewActions(review);
  const groupName = `keep-${review.id}`;

  return (
    <li className="p-4 sm:p-5 space-y-3" data-testid="review" data-kind={review.kind}>
      <Modal
        open={asking !== null}
        onClose={() => setAsking(null)}
        title={asking === "keep" ? "Keep this one and void the others?" : "Void on every device?"}
        size="sm"
        footer={(
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="secondary" size="touch" onClick={() => setAsking(null)}>Cancel</Button>
            <Button size="touch" variant={asking === "void" ? "danger" : "primary"}
                    onClick={() => {
                      const what = asking;
                      setAsking(null);
                      if (what === "keep") resolve.mutate();
                      else dismiss.mutate(true);
                    }}>
              {asking === "keep" ? "Keep it" : "Void them"}
            </Button>
          </div>
        )}
      >
        <p className="text-sm" style={{ color: "var(--text-primary)" }}>
          {asking === "keep"
            ? `${keep} stays. The other ${review.events.length - 1} scan(s) are voided on every phone and computer, and what the cloud applied of them is undone.`
            : `The ${review.events.length} scan(s) here are voided on every phone and computer at their next sync.`}
        </p>
        <p className="text-sm mt-2" style={{ color: "var(--text-secondary)" }}>
          Void rows are permanent: the ledger is append-only, so a mistake is fixed with another correction.
        </p>
      </Modal>
      <div className="flex flex-wrap items-baseline gap-2">
        <h3 className="text-sm font-semibold" style={{ color: "var(--text-primary)" }}>{REVIEW_TITLE[review.kind]}</h3>
        {review.item && (
          <Link to={`/inventory/${review.item.id}`} className="text-sm underline underline-offset-2">
            {review.item.name} <span className="font-mono text-xs">({review.item.sku})</span>
          </Link>
        )}
      </div>
      <p className="text-sm" style={{ color: "var(--text-secondary)" }}>{review.detail}</p>
      <fieldset className="space-y-1">
        <legend className="sr-only">{actions.includes("keep") ? "Which one to keep" : "Rows held"}</legend>
        {review.events.map((e) => (
          <label key={e.event_id} className="flex items-center gap-3 min-h-[44px] text-sm">
            {actions.includes("keep") && (
              <input type="radio" name={groupName} value={e.event_id} checked={keep === e.event_id}
                     onChange={() => setKeep(e.event_id)} className="w-5 h-5" />
            )}
            <span>
              <span className="font-mono text-xs">{e.device_id}</span>{" "}
              <span style={{ color: "var(--text-primary)" }}>{eventWords(e)}</span>{" "}
              <span style={{ color: "var(--text-muted)" }}>by {e.user || "unknown"} at {e.datetime_utc || "?"}</span>
            </span>
          </label>
        ))}
      </fieldset>
      <div className="flex flex-wrap gap-2">
        {actions.includes("keep") && (
          <Button size="touch" loading={resolve.isPending} disabled={busy || !keep} onClick={() => setAsking("keep")}>
            Keep the selected one
          </Button>
        )}
        {actions.includes("retry") && (
          <Button size="touch" variant="secondary" loading={retry.isPending} disabled={busy} onClick={() => retry.mutate()}>
            Try again
          </Button>
        )}
        {actions.includes("dismiss") && (
          <Button size="touch" variant="ghost" disabled={busy} onClick={() => dismiss.mutate(false)}>
            Leave unapplied
          </Button>
        )}
        {actions.includes("void") && (
          <Button size="touch" variant="danger" disabled={busy} onClick={() => setAsking("void")}>
            Void on every device
          </Button>
        )}
      </div>
    </li>
  );
}

function ResyncCheckCard() {
  const check = useMutation({ mutationFn: syncApi.resyncCheck,
    onError: (e: unknown) => toast.error(apiDetail(e, "The check did not run; try again")) });
  const r = check.data;
  return (
    <section aria-labelledby="resync-heading" className="space-y-3">
      <SectionTitle>
        <span id="resync-heading" className="inline-flex items-center gap-2">
          <ScanSearch size={16} aria-hidden="true" /> Re-sync check
        </span>
      </SectionTitle>
      <Card className="p-4 sm:p-5 space-y-3">
        <p className="text-sm max-w-prose" style={{ color: "var(--text-secondary)" }}>
          Compares every item, its labels, category and quantity per shelf in the cloud with what a phone that has
          pulled everything would show. Reads only.
        </p>
        <Button size="touch" variant="secondary" loading={check.isPending} onClick={() => check.mutate()}
                leftIcon={<ClipboardCheck size={16} aria-hidden="true" />}>
          Run the re-sync check
        </Button>
        {r && (
          <div className="space-y-2" data-testid="resync-result" aria-live="polite">
            <p className="text-sm" style={{ color: r.in_sync ? "var(--accent-success-text)" : "var(--accent-warning-text)" }}>
              {r.in_sync
                ? `In step: ${r.real_items} items match the ledger.`
                : `${r.differences_total} difference(s) across ${r.real_items} items; ${r.outbox_pending} change(s) not yet published, ${r.outbox_stuck} stuck.`}
            </p>
            {r.differences.length > 0 && (
              <Table stack caption="Where the cloud and the ledger differ">
                <THead><TH>Item</TH><TH>What</TH><TH>Cloud</TH><TH>Ledger</TH></THead>
                <TBody>
                  {r.differences.map((d) => (
                    <TR key={`${d.item_id}-${d.field}`}>
                      <TD label="Item" mono>{d.sku || d.item_id}</TD>
                      <TD label="What">{d.field}</TD>
                      <TD label="Cloud" mono>{d.cloud}</TD>
                      <TD label="Ledger" mono>{d.ledger}</TD>
                    </TR>
                  ))}
                </TBody>
              </Table>
            )}
          </div>
        )}
      </Card>
    </section>
  );
}
