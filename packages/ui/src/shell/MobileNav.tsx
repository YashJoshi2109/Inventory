import type { ButtonHTMLAttributes, ElementType, ReactNode } from "react";
import { cn } from "../cn.ts";

/**
 * The phone and tablet bottom nav (below lg): a 64px row of evenly spaced
 * targets with the primary action raised in the middle, fixed in place so a
 * thumb always finds it in the same spot (Fitts).
 *
 * Router-agnostic, like the sidebar: the cloud app wraps the bodies in NavLink,
 * the ledger uses the button variants.
 */
export function MobileNav({
  children, adornment, after, label = "Main",
}: {
  children: ReactNode;
  /** Absolutely positioned extras inside the bar (e.g. a usage pill). */
  adornment?: ReactNode;
  /** Siblings of the row inside the nav (e.g. a "More" sheet). */
  after?: ReactNode;
  label?: string;
}) {
  return (
    <nav
      aria-label={label}
      className="lg:hidden fixed bottom-0 left-0 right-0 z-40 safe-bottom"
      style={{
        background: "var(--bg-mobile-nav)",
        backdropFilter: "blur(24px) saturate(1.8)",
        borderTop: "1px solid var(--border-subtle)",
        transition: "background 0.25s ease",
      }}
    >
      {adornment}
      <div className="flex items-end justify-around px-2" style={{ height: 64 }}>
        {children}
      </div>
      {after}
    </nav>
  );
}

export const mobileNavItemClassName =
  "flex flex-col items-center justify-end gap-0.5 min-w-0 flex-1 pb-2 ui-focus";

export function MobileNavItemBody({
  icon: Icon, label, active, badge,
}: { icon: ElementType; label: ReactNode; active: boolean; badge?: ReactNode }) {
  return (
    <>
      <div
        className="flex items-center justify-center rounded-xl transition-all duration-150 relative"
        style={{
          width: 40,
          height: 32,
          background: active ? "rgba(var(--accent-rgb,37,99,235),0.10)" : "transparent",
          color: active ? "var(--accent)" : "var(--text-muted)",
        }}
      >
        <Icon size={22} aria-hidden="true" />
        {badge}
      </div>
      <span
        className="text-[10px] font-medium leading-none"
        style={{ color: active ? "var(--accent)" : "var(--text-muted)" }}
      >
        {label}
      </span>
    </>
  );
}

/** The raised centre button: the one action the bar exists for. */
export function MobileNavFabBody({
  icon: Icon, label, active,
}: { icon: ElementType; label: ReactNode; active: boolean }) {
  return (
    <>
      <div
        className="flex items-center justify-center rounded-2xl transition-all duration-200"
        style={{
          width: 56,
          height: 56,
          marginBottom: -16,
          transform: active ? "scale(1.08)" : "scale(1)",
          background: "linear-gradient(135deg, var(--accent), var(--accent-hover, #1d4ed8))",
          boxShadow: "0 4px 20px rgba(var(--accent-rgb,37,99,235),0.40)",
        }}
      >
        <Icon size={24} className="text-white" aria-hidden="true" />
      </div>
      <span
        className="text-[10px] font-medium leading-none"
        style={{ color: active ? "var(--accent)" : "var(--text-muted)", marginTop: 20 }}
      >
        {label}
      </span>
    </>
  );
}

type NavButtonProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children"> & {
  icon: ElementType;
  label: ReactNode;
  active: boolean;
  badge?: ReactNode;
  /** Render as the raised centre action. */
  primary?: boolean;
};

/** A bottom-nav entry for apps without a router. */
export function MobileNavButton({
  icon, label, active, badge, primary = false, className, ...rest
}: NavButtonProps) {
  return (
    <button
      type="button"
      aria-current={active ? "page" : undefined}
      className={cn(mobileNavItemClassName, "h-full", className)}
      {...rest}
    >
      {primary
        ? <MobileNavFabBody icon={icon} label={label} active={active} />
        : <MobileNavItemBody icon={icon} label={label} active={active} badge={badge} />}
    </button>
  );
}
