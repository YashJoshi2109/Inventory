/**
 * Class-name joiner with clsx's call shape (strings, falsy, arrays, and
 * `{ className: condition }` objects).
 *
 * Written here rather than imported so the package has no runtime dependency
 * beyond React and lucide-react: the ledger ships inside a PyInstaller bundle,
 * and every dependency is one more thing its offline bundle audit has to clear.
 */
export type ClassValue =
  | string
  | number
  | null
  | undefined
  | false
  | ClassValue[]
  | Record<string, unknown>;

export function cn(...values: ClassValue[]): string {
  const out: string[] = [];
  for (const v of values) {
    if (!v) continue;
    if (typeof v === "string" || typeof v === "number") out.push(String(v));
    else if (Array.isArray(v)) {
      const inner = cn(...v);
      if (inner) out.push(inner);
    } else {
      for (const [k, on] of Object.entries(v)) if (on) out.push(k);
    }
  }
  return out.join(" ");
}
