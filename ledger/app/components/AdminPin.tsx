import { useId } from "react";
import { KeyRound } from "lucide-react";
import { AdminRefusedError, ItemDraftError } from "../../service/ledgerService.ts";

/**
 * The admin PIN, asked for at the moment of the action it unlocks (manual
 * section 4), rather than once in a corner: the person sees exactly which
 * change the PIN is for. The host or the desktop's main process checks it and
 * keeps the attempt count; this field only carries it.
 */
export function AdminPinField({
  value, onChange, hint = "Revise, retire, relabel and RFID settings need the admin PIN.", id,
}: { value: string; onChange: (v: string) => void; hint?: string; id?: string }) {
  const generated = useId();
  const fieldId = id ?? `admin-pin-${generated.replace(/:/g, "")}`;
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={fieldId} className="text-[13px] font-semibold inline-flex items-center gap-1.5"
             style={{ color: "var(--text-secondary)" }}>
        <KeyRound size={14} aria-hidden="true" /> Admin PIN
      </label>
      <input
        id={fieldId}
        type="password"
        inputMode="numeric"
        autoComplete="off"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="ui-focus w-full rounded-xl px-3 text-sm"
        style={{ minHeight: 44, background: "var(--bg-input)", border: "1px solid var(--border-subtle)", color: "var(--text-primary)" }}
        aria-describedby={`${fieldId}-hint`}
      />
      <p id={`${fieldId}-hint`} className="text-xs" style={{ color: "var(--text-muted)" }}>{hint}</p>
    </div>
  );
}

/**
 * An error as a sentence the person can act on. A refused PIN says whether it
 * was wrong, locked (and for how long), or not set at all; a refused draft
 * lists each field.
 */
export function errorText(err: unknown): string {
  if (err instanceof AdminRefusedError) {
    if (err.reason === "locked") return `Too many wrong PINs. Try again in ${err.retryAfterS ?? "a few"} s.`;
    if (err.reason === "unset") return err.message;
    if (err.reason === "unavailable") return err.message;
    return "That PIN is not right. Nothing was written.";
  }
  if (err instanceof ItemDraftError) return err.errors.map((e) => e.message).join(". ") + ".";
  return err instanceof Error ? err.message : String(err);
}

/** Said where admin changes cannot be made at all (the phone), instead of offering a PIN box that can never work. */
export function AdminElsewhere({ what }: { what: string }) {
  return (
    <p className="rounded-2xl p-3 text-sm" data-testid="admin-elsewhere"
       style={{ background: "rgba(var(--accent-rgb), 0.07)", border: "1px solid rgba(var(--accent-rgb), 0.3)", color: "var(--text-primary)" }}>
      {what} on a lab laptop: the admin PIN is kept there, never on a phone. Everything else here works offline.
    </p>
  );
}

/** The error panel every form here uses: announced, and coloured as an error in both themes. */
export function FormError({ message }: { message: string | null }) {
  if (!message) return null;
  return (
    <p role="alert" className="rounded-2xl p-3 text-sm"
       style={{
         background: "rgba(var(--accent-danger-rgb), 0.10)",
         border: "1px solid rgba(var(--accent-danger-rgb), 0.35)",
         color: "var(--accent-danger-text)",
       }}>
      {message}
    </p>
  );
}
