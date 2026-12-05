import type { ElementType, ReactNode } from "react";
import { cn } from "../cn.ts";

export type StatTone = "blue" | "orange" | "green" | "red" | "violet" | "cyan";

const TONE: Record<StatTone, { cssVar: string; rgbVar: string; bgClass: string }> = {
  blue: { cssVar: "--accent", rgbVar: "--accent-rgb", bgClass: "stat-card-blue" },
  orange: { cssVar: "--accent-2", rgbVar: "--accent-2-rgb", bgClass: "stat-card-orange" },
  green: { cssVar: "--accent-success", rgbVar: "--accent-success-rgb", bgClass: "stat-card-green" },
  red: { cssVar: "--accent-danger", rgbVar: "--accent-danger-rgb", bgClass: "stat-card-red" },
  violet: { cssVar: "--accent-violet", rgbVar: "--accent-violet-rgb", bgClass: "stat-card-violet" },
  cyan: { cssVar: "--accent-cyan", rgbVar: "--accent-cyan-rgb", bgClass: "stat-card-cyan" },
};

export interface StatCardProps {
  title: string;
  value: ReactNode;
  subtitle?: ReactNode;
  /** A lucide-react icon, or anything taking `size` and `style`. */
  icon: ElementType;
  tone?: StatTone;
  /** Rendered top-right, e.g. a trend badge. */
  corner?: ReactNode;
  className?: string;
}

/**
 * The Dashboard KPI tile: tinted glass, an icon chip, a big tabular number and
 * an uppercase label. Static on purpose -- the cloud dashboard animates its
 * own copy with framer-motion; the ledger does not ship framer-motion.
 */
export function StatCard({
  title, value, subtitle, icon: Icon, tone = "blue", corner, className,
}: StatCardProps) {
  const t = TONE[tone];
  return (
    <div
      className={cn("rounded-2xl p-4 md:p-5 relative overflow-hidden card-hover", t.bgClass, className)}
      style={{ backdropFilter: "blur(24px) saturate(1.8)" }}
    >
      <div
        className="absolute -top-6 -right-6 w-24 h-24 rounded-full blur-2xl opacity-20 pointer-events-none"
        style={{ background: `var(${t.cssVar})` }}
        aria-hidden="true"
      />
      <div className="flex items-start justify-between mb-3 relative">
        <div
          className="w-10 h-10 rounded-xl flex items-center justify-center shrink-0"
          style={{
            background: `rgba(var(${t.rgbVar}), 0.12)`,
            border: `1px solid rgba(var(${t.rgbVar}), 0.22)`,
          }}
        >
          <Icon size={18} style={{ color: `var(${t.cssVar})` }} aria-hidden />
        </div>
        {corner}
      </div>
      <p
        className="leading-none mb-1 tabular-nums relative"
        style={{
          fontFamily: "'JetBrains Mono', monospace",
          fontWeight: 700,
          fontSize: "clamp(22px, 4vw, 34px)",
          color: "var(--text-primary)",
        }}
      >
        {value}
      </p>
      <p
        className="text-xs font-semibold uppercase tracking-wider mb-0.5"
        style={{ color: "var(--text-secondary)", fontFamily: "'Outfit', sans-serif" }}
      >
        {title}
      </p>
      {subtitle && (
        <p className="text-[11px]" style={{ color: "var(--text-muted)", fontFamily: "'Outfit', sans-serif" }}>
          {subtitle}
        </p>
      )}
    </div>
  );
}
