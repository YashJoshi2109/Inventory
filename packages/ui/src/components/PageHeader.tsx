import type { ReactNode } from "react";
import { cn } from "../cn.ts";

/**
 * Page body container and title block, as the cloud Dashboard, Inventory and
 * Scan pages lay them out: an eyebrow line, a Syne heading, a muted subtitle,
 * and actions on the right from the `sm` breakpoint up.
 *
 * `pb-24 lg:pb-8` leaves room for the fixed mobile nav so the last row of a
 * page is never hidden behind it.
 */
export function Page({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <div className={cn("px-4 py-6 md:px-6 md:py-8 pb-28 lg:pb-8 space-y-5 max-w-screen-2xl mx-auto", className)}>
      {children}
    </div>
  );
}

export interface PageHeaderProps {
  title: ReactNode;
  eyebrow?: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
  className?: string;
}

export function PageHeader({ title, eyebrow, subtitle, actions, className }: PageHeaderProps) {
  return (
    <div className={cn("flex flex-col sm:flex-row sm:items-center justify-between gap-4", className)}>
      <div className="min-w-0">
        {eyebrow && (
          <div
            className="text-xs font-medium uppercase tracking-widest mb-1"
            style={{ color: "var(--text-muted)", fontFamily: "'Outfit', sans-serif" }}
          >
            {eyebrow}
          </div>
        )}
        <h1
          className="leading-tight"
          style={{
            fontFamily: "'Syne', sans-serif",
            fontWeight: 800,
            fontSize: "clamp(22px, 4vw, 30px)",
            color: "var(--text-primary)",
          }}
        >
          {title}
        </h1>
        {subtitle && (
          <p className="text-sm mt-0.5" style={{ color: "var(--text-muted)", fontFamily: "'Outfit', sans-serif" }}>
            {subtitle}
          </p>
        )}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2 shrink-0">{actions}</div>}
    </div>
  );
}

/** A section heading inside a card or page, h2-level by default. */
export function SectionTitle({
  children, as: As = "h2", className,
}: { children: ReactNode; as?: "h2" | "h3"; className?: string }) {
  return (
    <As
      className={cn("text-base font-semibold", className)}
      style={{ color: "var(--text-primary)", fontFamily: "'Syne', sans-serif", fontWeight: 700 }}
    >
      {children}
    </As>
  );
}
