import { useEffect, useRef, useState } from "react";
import toast from "react-hot-toast";
import { ArrowDown, Tags } from "lucide-react";
import { Button, Card, SectionTitle } from "@sear/ui";
import type { LedgerService } from "../../service/ledgerService.ts";
import type { RelabelPlan } from "../../service/types.ts";
import { AdminElsewhere, AdminPinField, FormError, errorText } from "./AdminPin.tsx";

/**
 * Give an item its permanent tag (requirements gap 11), at the bench with the
 * wedge scanner: scan the label the item carries, scan the new tag or
 * barcode, check what will be written, enter the PIN. Each box takes a scan
 * (a wedge types and presses Enter) and moves the focus on, so the whole
 * flow runs without touching the mouse.
 */
export function RelabelView({ service, onChanged, onOpenItem }: {
  service: LedgerService;
  onChanged: () => void;
  onOpenItem: (itemId: string) => void;
}) {
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [plan, setPlan] = useState<RelabelPlan | null>(null);
  const [pin, setPin] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const fromRef = useRef<HTMLInputElement>(null);
  const toRef = useRef<HTMLInputElement>(null);

  useEffect(() => { fromRef.current?.focus(); }, []);

  useEffect(() => {
    setPlan(null);
    if (!from.trim() || !to.trim()) return;
    let stale = false;
    service.previewRelabel(from, to).then(
      (p) => { if (!stale) { setPlan(p); setError(null); } },
      (e) => { if (!stale) setError(errorText(e)); },
    );
    return () => { stale = true; };
  }, [service, from, to]);

  async function commit(e: React.FormEvent) {
    e.preventDefault();
    if (!plan) return;
    setBusy(true); setError(null);
    try {
      const { row } = await service.relabelItem(from, to, { pin });
      toast.success(`${row.item_id} relabelled. ${plan.from} still finds it.`);
      setFrom(""); setTo(""); setPin(""); setPlan(null);
      onChanged();
      fromRef.current?.focus();
    } catch (err) { setError(errorText(err)); } finally { setBusy(false); }
  }

  if (!service.adminPossibleHere()) {
    return <Card className="p-4 sm:p-6 max-w-2xl"><AdminElsewhere what="Relabelling is a revise, so it is done" /></Card>;
  }

  const box = { minHeight: 52, background: "var(--bg-input)", border: "1px solid var(--border-subtle)", color: "var(--text-primary)" };

  return (
    <Card className="p-4 sm:p-6 max-w-2xl space-y-5">
      <SectionTitle>Scan, then scan again</SectionTitle>
      <form onSubmit={commit} className="space-y-4">
        <div className="flex flex-col gap-1.5">
          <label htmlFor="relabel-from" className="text-[13px] font-semibold" style={{ color: "var(--text-secondary)" }}>
            The label it carries now
          </label>
          <input id="relabel-from" ref={fromRef} value={from} autoComplete="off" spellCheck={false}
                 placeholder="T-0042"
                 onChange={(e) => setFrom(e.target.value)}
                 onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); toRef.current?.focus(); } }}
                 className="ui-focus w-full rounded-xl px-3 font-mono text-base" style={box} />
        </div>
        <ArrowDown size={18} aria-hidden="true" style={{ color: "var(--text-muted)" }} />
        <div className="flex flex-col gap-1.5">
          <label htmlFor="relabel-to" className="text-[13px] font-semibold" style={{ color: "var(--text-secondary)" }}>
            Its new RFID tag or GTIN barcode
          </label>
          <input id="relabel-to" ref={toRef} value={to} autoComplete="off" spellCheck={false}
                 placeholder="EPC or GTIN"
                 onChange={(e) => setTo(e.target.value)}
                 onKeyDown={(e) => { if (e.key === "Enter") e.preventDefault(); }}
                 className="ui-focus w-full rounded-xl px-3 font-mono text-base" style={box} />
        </div>

        {plan && (
          <div className="rounded-2xl p-4 space-y-2 text-sm" data-testid="relabel-plan"
               style={{ background: "rgba(var(--accent-rgb), 0.07)", border: "1px solid rgba(var(--accent-rgb), 0.3)" }}>
            <p style={{ color: "var(--text-primary)" }}>
              <button type="button" onClick={() => onOpenItem(plan.item.item_id)}
                      className="ui-focus font-mono font-semibold underline underline-offset-4" style={{ color: "var(--accent-text)" }}>
                {plan.item.item_id}
              </button>{" "}
              {plan.item.description}
            </p>
            <p style={{ color: "var(--text-secondary)" }}>
              Adds {plan.field === "epc" ? "EPC" : "GTIN"} <span className="font-mono" style={{ color: "var(--text-primary)" }}>{plan.value}</span>
              {plan.item[plan.field] ? <> in place of <span className="font-mono">{plan.item[plan.field]}</span></> : null}.
              {" "}<span className="font-mono">{plan.from}</span> keeps finding it.
            </p>
          </div>
        )}

        <FormError message={error} />
        <AdminPinField id="relabel-pin" value={pin} onChange={setPin} hint="Relabelling writes a revise row, so it needs the admin PIN." />
        <Button type="submit" size="touch" disabled={!plan || !pin || busy} loading={busy}
                leftIcon={<Tags size={16} aria-hidden="true" />}>
          Relabel item
        </Button>
      </form>
    </Card>
  );
}
