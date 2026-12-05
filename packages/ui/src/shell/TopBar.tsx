import type { ButtonHTMLAttributes, ReactNode } from "react";
import { Moon, Sun } from "lucide-react";
import { cn } from "../cn.ts";

/**
 * The 58px frosted bar above every page: the page title on the left (Syne on
 * desktop, compact on phones), then whatever the app puts on the right.
 */
export function TopBar({
  title, children, afterTitle, titleAs: Title = "h1",
}: {
  title: ReactNode;
  children?: ReactNode;
  afterTitle?: ReactNode;
  /** "p" when the page body carries its own h1, so there is exactly one. */
  titleAs?: "h1" | "p";
}) {
  return (
    <header
      className="glass-topbar px-4 lg:px-6 flex items-center gap-3 shrink-0 relative"
      style={{
        height: 58,
        borderBottom: "1px solid var(--border-subtle)",
        transition: "background 0.25s ease",
        zIndex: 50,
      }}
    >
      <Title
        className="lg:hidden text-base font-bold shrink-0 truncate"
        style={{ color: "var(--text-primary)" }}
      >
        {title}
      </Title>
      <Title
        className="hidden lg:block shrink-0"
        style={{
          fontFamily: "'Syne', sans-serif",
          fontWeight: 700,
          fontSize: 18,
          color: "var(--text-primary)",
          lineHeight: 1,
        }}
      >
        {title}
      </Title>
      {afterTitle}
      <div className="flex-1" />
      {children}
    </header>
  );
}

/** The square 36px icon button used in the top bar (theme, logout, ...). */
export function TopBarIconButton({
  className, style, children, ...rest
}: ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type="button"
      className={cn(
        "flex items-center justify-center shrink-0 transition-all duration-150 ui-focus",
        "border border-[var(--border-subtle)] text-[var(--text-secondary)]",
        "hover:border-[var(--accent)] hover:text-[var(--accent)]",
        className,
      )}
      style={{
        width: 36,
        height: 36,
        borderRadius: 10,
        background: "var(--bg-input, rgba(0,0,0,0.04))",
        ...style,
      }}
      {...rest}
    >
      {children}
    </button>
  );
}

export type ThemeName = "light" | "dark";

export function ThemeToggle({
  theme, onToggle, className,
}: { theme: ThemeName; onToggle: () => void; className?: string }) {
  const label = theme === "dark" ? "Switch to light mode" : "Switch to dark mode";
  return (
    <TopBarIconButton onClick={onToggle} title={label} aria-label={label} className={className}>
      {theme === "dark" ? <Sun size={16} aria-hidden="true" /> : <Moon size={16} aria-hidden="true" />}
    </TopBarIconButton>
  );
}

/** The gradient initial square used for the signed-in person. */
export function UserAvatar({ name, size = 32 }: { name: string; size?: number }) {
  return (
    <div
      className="rounded-xl flex items-center justify-center text-sm font-bold text-white shrink-0"
      style={{ width: size, height: size, background: "linear-gradient(135deg, var(--accent), #1d4ed8)" }}
      aria-hidden="true"
    >
      {name.trim()[0]?.toUpperCase() ?? "?"}
    </div>
  );
}
