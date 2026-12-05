import { useRef, type ReactNode } from "react";

/**
 * The frame every page sits in: desktop sidebar on the left, a top bar, an
 * optional banner (offline, demo, pending sync), the scrolling page, and the
 * phone bottom nav. Router-agnostic -- each app passes its own pieces in.
 *
 * The skip link is the first focusable element (WCAG 2.4.1). It moves focus
 * rather than navigating to `#main`, so it never touches a router's URL.
 */
export interface AppShellProps {
  sidebar?: ReactNode;
  topbar?: ReactNode;
  banner?: ReactNode;
  mobileNav?: ReactNode;
  /** Rendered last, outside the scroll area: toasters, sheets, dialogs. */
  overlay?: ReactNode;
  children: ReactNode;
}

export function AppShell({ sidebar, topbar, banner, mobileNav, overlay, children }: AppShellProps) {
  const mainRef = useRef<HTMLElement>(null);
  return (
    <div
      className="flex h-dvh overflow-hidden"
      style={{ background: "var(--bg-page)", transition: "background 0.25s ease" }}
    >
      <a
        href="#main"
        className="ui-skip-link"
        onClick={(e) => { e.preventDefault(); mainRef.current?.focus(); }}
      >
        Skip to content
      </a>
      {sidebar}
      <div className="flex-1 flex flex-col overflow-hidden min-w-0">
        {topbar}
        {banner}
        <main
          id="main"
          ref={mainRef}
          // Focusable so keyboard users can scroll it (WCAG 2.1.1) even on a
          // page with no controls; the skip link lands here.
          tabIndex={0}
          className="flex-1 overflow-y-auto focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent)]"
        >
          {children}
        </main>
      </div>
      {mobileNav}
      {overlay}
    </div>
  );
}

/** A full-width notice strip under the top bar. */
export function ShellBanner({
  tone = "info", icon, children, action,
}: {
  tone?: "info" | "warning";
  icon?: ReactNode;
  children: ReactNode;
  action?: ReactNode;
}) {
  const warning = tone === "warning";
  return (
    <div
      role="status"
      className="flex items-center justify-between gap-3 px-4 py-2 text-sm font-medium"
      style={{
        background: warning ? "rgba(234,108,0,0.07)" : "rgba(var(--accent-rgb,37,99,235),0.07)",
        borderBottom: warning
          ? "1px solid rgba(234,108,0,0.22)"
          : "1px solid rgba(var(--accent-rgb,37,99,235),0.18)",
        color: warning ? "var(--accent-warning)" : "var(--accent)",
        fontFamily: "'Outfit', sans-serif",
        fontSize: 13,
      }}
    >
      <span className="flex items-center gap-2 min-w-0">
        {icon}
        <span className="min-w-0">{children}</span>
      </span>
      {action}
    </div>
  );
}
