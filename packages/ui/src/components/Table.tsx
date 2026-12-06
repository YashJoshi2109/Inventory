import type { HTMLAttributes, ReactNode, TdHTMLAttributes, ThHTMLAttributes } from "react";
import { cn } from "../cn.ts";

/**
 * Data table in the Inventory page's style: a glass card, uppercase column
 * heads over a 2px rule, hairline row dividers, hover tint.
 *
 * `stack` turns each row into a labelled card below the `md` breakpoint (one
 * DOM, no duplicate mobile list), so a phone in portrait reads every field
 * without scrolling sideways. Changing a table's `display` makes some browsers
 * drop its semantics, so the roles are stated explicitly; screen readers and
 * `getByRole("cell")` see a table at every width.
 */
export function Table({
  children, stack = false, className, caption, ...rest
}: HTMLAttributes<HTMLTableElement> & { stack?: boolean; caption?: ReactNode }) {
  return (
    <div className={cn("glass rounded-2xl overflow-hidden", className)}>
      {/* A wide table scrolls sideways inside its card, never the page. A
          stacking table only needs that from md up, where it is a table. The
          scroller is focusable so a keyboard can scroll it (WCAG 2.1.1). */}
      <div
        className={cn(stack ? "md:overflow-x-auto" : "overflow-x-auto", "ui-focus")}
        tabIndex={0}
        role={typeof caption === "string" ? "region" : undefined}
        aria-label={typeof caption === "string" ? caption : undefined}
      >
        <table role="table" className={cn("w-full text-sm", stack && "ui-table-stack")} {...rest}>
          {caption && <caption className="sr-only">{caption}</caption>}
          {children}
        </table>
      </div>
    </div>
  );
}

export function THead({ children }: { children: ReactNode }) {
  return (
    <thead role="rowgroup">
      <tr role="row" style={{ borderBottom: "2px solid var(--border-card)" }}>{children}</tr>
    </thead>
  );
}

export function TH({ className, children, ...rest }: ThHTMLAttributes<HTMLTableCellElement>) {
  return (
    <th
      role="columnheader"
      scope="col"
      className={cn("px-4 py-3 text-left text-xs font-medium uppercase tracking-wide whitespace-nowrap", className)}
      style={{ color: "var(--text-secondary)" }}
      {...rest}
    >
      {children}
    </th>
  );
}

export function TBody({ children }: { children: ReactNode }) {
  return <tbody role="rowgroup">{children}</tbody>;
}

export function TR({
  className, tone, children, ...rest
}: HTMLAttributes<HTMLTableRowElement> & { tone?: "danger" | "warning" }) {
  return (
    <tr
      role="row"
      className={cn("ui-row transition-colors", className)}
      style={{
        borderBottom: "1px solid var(--border-subtle)",
        background: tone === "danger"
          ? "rgba(var(--accent-danger-rgb), 0.07)"
          : tone === "warning"
          ? "rgba(var(--accent-warning-rgb), 0.07)"
          : undefined,
      }}
      {...rest}
    >
      {children}
    </tr>
  );
}

export function TD({
  className, label, mono = false, muted = false, children, ...rest
}: TdHTMLAttributes<HTMLTableCellElement> & {
  /** Column name, shown beside the value when the table stacks on a phone. */
  label?: string;
  mono?: boolean;
  muted?: boolean;
}) {
  return (
    <td
      role="cell"
      data-label={label}
      className={cn("px-4 py-3 align-middle", mono && "font-mono text-xs", className)}
      style={{ color: muted ? "var(--text-muted)" : "var(--text-primary)" }}
      {...rest}
    >
      {children}
    </td>
  );
}
