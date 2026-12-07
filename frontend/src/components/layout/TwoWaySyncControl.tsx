import { useId, useRef, useState, type KeyboardEvent } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import toast from "react-hot-toast";
import { ArrowLeftRight } from "lucide-react";
import { Button } from "@sear/ui";
import { Modal } from "@/components/ui/Modal";
import { apiDetail, syncApi, type IngestMode, type IngestState } from "@/api/ledger";
import { useAuthStore } from "@/store/auth";
import {
  CONFIRM_ON, MODE_LABEL, MODE_MEANING, MODES, changedMessage, needsConfirmation, statusLine, stepMode,
} from "@/lib/twoWaySync";

/** How often the control refreshes its last-run time and review count. */
const REFRESH_MS = 30_000;
export const INGEST_QUERY_KEY = ["ledger-ingest-state"] as const;

const DOT: Record<IngestMode, string> = {
  off: "var(--text-muted)",
  dry_run: "var(--accent-warning-text)",
  on: "var(--accent-success-text)",
};

/**
 * The admin's switch for ledger -> cloud sync: Off, Dry run, On.
 *
 * In the top bar on a desktop (`variant="bar"`) and in the phone's More sheet
 * (`variant="sheet"`). Admins only: for anyone else it renders nothing, so the
 * bar's layout never depends on a request. A radio group with roving focus and
 * arrow keys; turning it On asks first, because it is the one position that
 * writes to stock. Not optimistic: the dot and the checked radio change when
 * the server has stored the new mode.
 */
export function TwoWaySyncControl({ variant }: { variant: "bar" | "sheet" }) {
  const isAdmin = useAuthStore((s) => s.hasRole("admin"));
  if (!isAdmin) return null;
  return <AdminControl variant={variant} />;
}

function AdminControl({ variant }: { variant: "bar" | "sheet" }) {
  const qc = useQueryClient();
  const labelId = useId();
  const descId = useId();
  const radios = useRef<Partial<Record<IngestMode, HTMLButtonElement | null>>>({});
  const [confirming, setConfirming] = useState(false);
  const [withHistory, setWithHistory] = useState(false);
  const { data, isLoading, isError } = useQuery({
    queryKey: INGEST_QUERY_KEY,
    queryFn: syncApi.ingestState,
    refetchInterval: REFRESH_MS,
  });
  const save = useMutation({
    mutationFn: ({ mode, history }: { mode: IngestMode; history: boolean }) => syncApi.setIngestMode(mode, history),
    onSuccess: (next: IngestState) => {
      qc.setQueryData(INGEST_QUERY_KEY, next);
      toast.success(changedMessage(next.mode));
    },
    onError: (e: unknown) => toast.error(apiDetail(e, "Two-way sync was not changed; try again")),
  });

  const mode: IngestMode = data?.mode ?? "off";
  // Not disabled while saving: a disabled radio drops keyboard focus. choose()
  // ignores input until the save settles, and aria-busy says so.
  const disabled = isLoading || isError;

  function choose(next: IngestMode) {
    if (!data || next === mode || save.isPending) return;
    if (data.forced_off && next !== "off") {
      toast.error("This deployment keeps two-way sync off (LEDGER_INGEST_ENABLED=force-off)");
      return;
    }
    if (needsConfirmation(mode, next)) { setConfirming(true); return; }
    save.mutate({ mode: next, history: false });
  }

  function onKey(e: KeyboardEvent<HTMLDivElement>) {
    const next = stepMode(mode, e.key);
    if (!next) return;
    e.preventDefault();
    radios.current[next]?.focus();
    choose(next);
  }

  const status = isError ? "Status unavailable" : isLoading || !data ? "Loading…" : statusLine(data, Date.now());
  const sheet = variant === "sheet";

  const group = (
    <div
      role="radiogroup"
      aria-labelledby={labelId}
      aria-describedby={descId}
      onKeyDown={onKey}
      aria-busy={save.isPending}
      className={sheet ? "grid grid-cols-3 gap-1 p-1 rounded-2xl" : "inline-flex gap-0.5 p-0.5 rounded-xl"}
      style={{ background: "var(--bg-input, rgba(0,0,0,0.04))", border: "1px solid var(--border-subtle)" }}
    >
      {MODES.map((m) => {
        const checked = m === mode && Boolean(data);
        return (
          <button
            key={m}
            ref={(el) => { radios.current[m] = el; }}
            type="button"
            role="radio"
            aria-checked={checked}
            tabIndex={checked || (!data && m === "off") ? 0 : -1}
            disabled={disabled || (Boolean(data?.forced_off) && m !== "off")}
            onClick={() => choose(m)}
            data-mode={m}
            className={
              "min-h-[44px] min-w-[44px] px-3 rounded-lg text-xs font-semibold transition-colors "
              + "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 "
              + "disabled:cursor-not-allowed disabled:opacity-60"
            }
            style={checked
              ? { background: "var(--bg-card-solid)", color: "var(--text-primary)",
                  boxShadow: `inset 0 -2px 0 ${DOT[m]}, 0 1px 2px rgba(0,0,0,0.12)` }
              : { background: "transparent", color: "var(--text-secondary)" }}
          >
            {MODE_LABEL[m]}
          </button>
        );
      })}
    </div>
  );

  const heading = (
    <span id={labelId} className="inline-flex items-center gap-1.5 text-xs font-semibold whitespace-nowrap"
          style={{ color: "var(--text-primary)" }}>
      <span aria-hidden="true" data-testid="two-way-dot" data-mode={data ? mode : "unknown"}
            className="inline-block w-2 h-2 rounded-full"
            style={{ background: data ? DOT[mode] : "var(--border-card)" }} />
      <ArrowLeftRight size={13} aria-hidden="true" style={{ color: "var(--text-secondary)" }} />
      Two-way sync
    </span>
  );

  const description = (
    <span id={descId} className={sheet ? "block text-xs" : "sr-only"} style={{ color: "var(--text-muted)" }}>
      {status}. {MODE_MEANING[mode]}
    </span>
  );

  const confirm = (
    <Modal
      open={confirming}
      onClose={() => setConfirming(false)}
      title="Turn on two-way sync?"
      size="sm"
      footer={(
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="secondary" size="touch" onClick={() => setConfirming(false)}>Keep it {MODE_LABEL[mode].toLowerCase()}</Button>
          <Button size="touch" loading={save.isPending}
                  onClick={() => { setConfirming(false); save.mutate({ mode: "on", history: withHistory }); }}>
            Turn on
          </Button>
        </div>
      )}
    >
      <p className="text-sm" style={{ color: "var(--text-primary)" }}>{CONFIRM_ON}.</p>
      <p className="text-sm mt-2" style={{ color: "var(--text-secondary)" }}>
        From the next sync, a shelf scanned on a phone or lab computer moves the item's stock here, and new items
        registered offline are added. Anything the cloud cannot decide waits on the Ledger page for review.
        {data?.last_dry_run ? ` The last dry run would have applied ${data.last_dry_run.applied} and held ${data.last_dry_run.held}.` : ""}
      </p>
      {data && data.history_rows > 0 && (
        <label className="mt-3 flex items-start gap-3 min-h-[44px] text-sm" style={{ color: "var(--text-primary)" }}>
          <input type="checkbox" className="mt-1 w-5 h-5" checked={withHistory}
                 onChange={(e) => setWithHistory(e.target.checked)} />
          <span>
            Also apply the {data.history_rows} scan(s) {data.started ? "pushed while it was off" : "recorded before now"}.
            <span className="block text-xs" style={{ color: "var(--text-secondary)" }}>
              Left unticked, two-way sync starts with the next scan; the waiting ones stay on the Ledger page only.
            </span>
          </span>
        </label>
      )}
    </Modal>
  );

  if (sheet) {
    return (
      <section className="px-3 py-3 rounded-2xl space-y-2" data-testid="two-way-sync" data-variant="sheet"
               style={{ border: "1px solid var(--border-card)", background: "rgba(var(--accent-rgb,37,99,235),0.03)" }}>
        <div className="flex items-center justify-between gap-2">
          {heading}
          {data && data.open_reviews > 0 && (
            <Link to="/ledger-activity#review" className="text-xs font-semibold underline underline-offset-2 min-h-[44px] inline-flex items-center"
                  style={{ color: "var(--accent)" }}>
              {data.open_reviews} to review
            </Link>
          )}
        </div>
        {group}
        {description}
        {confirm}
      </section>
    );
  }
  return (
    <div className="hidden lg:flex items-center gap-2 shrink-0" data-testid="two-way-sync" data-variant="bar"
         title={status}>
      {heading}
      {group}
      {description}
      {confirm}
    </div>
  );
}
