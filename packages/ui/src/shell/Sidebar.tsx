import type { ButtonHTMLAttributes, CSSProperties, ElementType, ReactNode } from "react";
import { cn } from "../cn.ts";

/**
 * Desktop sidebar (lg and up): brand block, a vertical nav, and a footer slot.
 *
 * Router-agnostic. The cloud app wraps `SidebarItemBody` in react-router's
 * NavLink and styles the link with `sidebarItemStyle`; the ledger, which has no
 * router, uses `SidebarButton`. Both end up with the same pixels.
 */
export function Sidebar({
  brand, footer, children, label = "Main",
}: { brand?: ReactNode; footer?: ReactNode; children: ReactNode; label?: string }) {
  return (
    <aside
      className="hidden lg:flex flex-col w-64 shrink-0 relative"
      style={{
        background: "var(--bg-sidebar)",
        backdropFilter: "blur(24px) saturate(1.8)",
        borderRight: "1px solid var(--border-subtle)",
        transition: "background 0.25s ease",
      }}
    >
      {brand}
      <nav
        aria-label={label}
        className="flex-1 px-3 py-4 overflow-y-auto scrollbar-none"
        style={{ display: "flex", flexDirection: "column", gap: 2 }}
      >
        {children}
      </nav>
      {footer}
    </aside>
  );
}

export function SidebarBrand({
  icon: Icon, title, subtitle,
}: { icon: ElementType; title: ReactNode; subtitle?: ReactNode }) {
  return (
    <div
      className="flex items-center gap-3 px-5 shrink-0"
      style={{ height: 64, borderBottom: "1px solid var(--border-subtle)" }}
    >
      <div
        className="w-9 h-9 rounded-2xl flex items-center justify-center animate-glow-pulse shrink-0"
        style={{
          background: "linear-gradient(135deg, var(--accent), #1d4ed8)",
          boxShadow: "0 0 16px rgba(37,99,235,0.35)",
        }}
        aria-hidden="true"
      >
        <Icon size={18} className="text-white" />
      </div>
      <div className="min-w-0">
        <p
          className="truncate"
          style={{
            fontFamily: "'Syne', sans-serif",
            fontWeight: 700,
            fontSize: 15,
            color: "var(--text-primary)",
            lineHeight: 1.2,
          }}
        >
          {title}
        </p>
        {subtitle && <p className="truncate" style={{ fontSize: 11, color: "var(--text-muted)" }}>{subtitle}</p>}
      </div>
    </div>
  );
}

export function SidebarSection({ children }: { children: ReactNode }) {
  return (
    <div
      style={{
        fontSize: 10,
        fontWeight: 600,
        letterSpacing: "0.12em",
        textTransform: "uppercase",
        color: "var(--text-muted)",
        paddingLeft: 12,
        paddingTop: 12,
        paddingBottom: 4,
      }}
    >
      {children}
    </div>
  );
}

export const sidebarItemClassName =
  "flex items-center gap-3 text-sm font-medium transition-all duration-150 relative ui-focus";

export function sidebarItemStyle(active: boolean): CSSProperties {
  return {
    padding: "8px 12px",
    borderRadius: 10,
    textDecoration: "none",
    color: active ? "var(--accent)" : "var(--text-secondary)",
    background: active ? "rgba(var(--accent-rgb, 37,99,235), 0.08)" : "transparent",
  };
}

export interface SidebarItemBodyProps {
  icon: ElementType;
  label: ReactNode;
  active: boolean;
  /** Icon colour when active; defaults to the accent. */
  activeIconColor?: string;
  /** Label colour when active; defaults to the accent. */
  activeTextColor?: string;
  /** Pills and count badges on the right. */
  trailing?: ReactNode;
}

export function SidebarItemBody({
  icon: Icon, label, active, activeIconColor = "var(--accent)", activeTextColor = "var(--accent)", trailing,
}: SidebarItemBodyProps) {
  return (
    <>
      {active && (
        <span
          aria-hidden="true"
          style={{
            position: "absolute",
            left: 0,
            top: "20%",
            height: "60%",
            width: 3,
            borderRadius: "0 3px 3px 0",
            background: "var(--accent)",
          }}
        />
      )}
      <Icon
        size={17}
        aria-hidden="true"
        style={{
          opacity: active ? 1 : 0.55,
          color: active ? activeIconColor : "var(--text-secondary)",
          flexShrink: 0,
          transition: "color 0.15s, opacity 0.15s",
        }}
      />
      <span
        className="flex-1 truncate text-left"
        style={{ color: active ? activeTextColor : "var(--text-secondary)", transition: "color 0.15s" }}
      >
        {label}
      </span>
      {trailing}
    </>
  );
}

/**
 * A sidebar entry for apps without a router. Marks itself `aria-current`, and
 * is 44px tall: a nav target is a primary action at a scan station.
 */
export function SidebarButton({
  icon, label, active, trailing, className, style, ...rest
}: Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children"> & SidebarItemBodyProps) {
  return (
    <button
      type="button"
      aria-current={active ? "page" : undefined}
      className={cn(sidebarItemClassName, "w-full", className)}
      style={{ ...sidebarItemStyle(active), minHeight: 44, ...style }}
      {...rest}
    >
      <SidebarItemBody icon={icon} label={label} active={active} trailing={trailing} />
    </button>
  );
}

/** The red count bubble used for alerts. */
export function CountBadge({ count, label }: { count: number; label?: string }) {
  if (count <= 0) return null;
  return (
    <span
      title={label}
      aria-hidden="true"
      style={{
        fontSize: 10,
        fontWeight: 700,
        padding: "2px 6px",
        borderRadius: 999,
        minWidth: 20,
        textAlign: "center",
        background: "#dc2626",
        color: "white",
      }}
    >
      {count > 9 ? "9+" : count}
    </span>
  );
}
