import React from "react";
import { NavLink } from "react-router-dom";
import {
  LayoutDashboard, Package, MapPin, QrCode,
  ClipboardList, Upload, Users,
  Beaker, BrainCircuit, Bell, LogOut, Bot, Settings, Camera, Zap, Wifi, FlaskConical, Download, BookOpenCheck,
} from "lucide-react";
import {
  Sidebar as SharedSidebar, SidebarBrand, SidebarSection, SidebarItemBody, CountBadge,
  sidebarItemClassName, sidebarItemStyle,
} from "@sear/ui";
import { useAuthStore } from "@/store/auth";
import { useSandboxStore } from "@/store/sandbox";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { transactionsApi } from "@/api/transactions";
import { roleRequestApi } from "@/api/auth";
import { apiClient } from "@/api/client";

type NavItem = {
  to: string;
  label: string;
  icon: React.ElementType;
  highlight?: boolean;
  highlight2?: boolean;
  highlight3?: boolean;
  roles?: string[];
  group?: string;
};

const navItems: NavItem[] = [
  { to: "/dashboard",    label: "Dashboard",    icon: LayoutDashboard },
  { to: "/inventory",    label: "Inventory",    icon: Package },
  { to: "/scan",         label: "Scan",         icon: QrCode,        highlight: true,  group: "Tools" },
  { to: "/smart-scan",   label: "Smart Scan",   icon: Camera,        highlight: true },
  { to: "/rfid-scan",   label: "RFID Scan",    icon: Wifi,          highlight: true },
  { to: "/copilot",      label: "AI Copilot",   icon: Bot,           highlight2: true },
  { to: "/ai",           label: "AI Insights",  icon: BrainCircuit },
  { to: "/transactions", label: "Transactions", icon: ClipboardList, group: "Manage" },
  { to: "/ledger-activity", label: "Ledger",    icon: BookOpenCheck },
  { to: "/alerts",       label: "Alerts",       icon: Bell },
  { to: "/locations",    label: "Locations",    icon: MapPin },
  { to: "/import",       label: "Import",       icon: Upload,        roles: ["admin", "manager"] },
  { to: "/energy",       label: "Energy Hub",   icon: Zap,           highlight3: true },
  { to: "/users",        label: "Users",        icon: Users,         roles: ["admin", "manager"], group: "Admin" },
  // The public download page (/download): desktop program and phone app.
  { to: "/download",     label: "Get the app",  icon: Download },
  { to: "/settings",     label: "Settings",     icon: Settings },
];

export function Sidebar() {
  const { hasRole } = useAuthStore();
  const { data: alerts } = useQuery({
    queryKey: ["alerts"],
    queryFn: () => transactionsApi.getAlerts(),
    refetchInterval: 60_000,
  });

  const { data: roleRequests = [] } = useQuery({
    queryKey: ["role-requests"],
    queryFn: () => roleRequestApi.list("pending"),
    enabled: hasRole("admin", "manager"),
    refetchInterval: 60_000,
  });

  const alertCount =
    (alerts?.filter((a) => !a.is_resolved).length ?? 0) +
    (hasRole("admin", "manager") ? roleRequests.length : 0);

  const renderedGroups = new Set<string>();

  return (
    <SharedSidebar
      brand={<SidebarBrand icon={Beaker} title="SEAR Lab" subtitle="Inventory v1.0" />}
      footer={<><SandboxToggle /><UserCard /></>}
    >
      {navItems.map(({ to, label, icon, highlight2, highlight3, roles, group }) => {
        if (roles && !hasRole(...roles)) return null;

        // Render section label once per group
        let groupLabel: React.ReactNode = null;
        if (group && !renderedGroups.has(group)) {
          // For Admin, only show if user has the role
          if (!(group === "Admin" && !hasRole("admin", "manager"))) {
            renderedGroups.add(group);
            groupLabel = <SidebarSection key={`group-${group}`}>{group}</SidebarSection>;
          }
        }

        const item = (
          <NavLink
            key={to}
            to={to}
            className={sidebarItemClassName}
            style={({ isActive }) => sidebarItemStyle(isActive)}
          >
            {({ isActive }) => (
              <SidebarItemBody
                icon={icon}
                label={label}
                active={isActive}
                activeIconColor={highlight2 ? "#8b5cf6" : highlight3 ? "#f59e0b" : undefined}
                activeTextColor={highlight2 ? "#7c3aed" : highlight3 ? "#d97706" : undefined}
                trailing={
                  label === "AI Copilot" ? (
                    <span
                      style={{
                        fontSize: 9,
                        fontWeight: 700,
                        padding: "2px 6px",
                        borderRadius: 999,
                        textTransform: "uppercase",
                        letterSpacing: "0.06em",
                        background: "rgba(139,92,246,0.13)",
                        color: "var(--accent-violet-text)",
                        border: "1px solid rgba(139,92,246,0.25)",
                      }}
                    >
                      New
                    </span>
                  ) : label === "Alerts" ? (
                    <CountBadge count={alertCount} />
                  ) : null
                }
              />
            )}
          </NavLink>
        );

        return groupLabel ? [groupLabel, item] : item;
      })}
    </SharedSidebar>
  );
}

function SandboxToggle() {
  const { sandboxMode, setSandboxMode } = useSandboxStore();
  const queryClient = useQueryClient();
  const [seeding, setSeeding] = React.useState(false);

  const handleToggle = async () => {
    const next = !sandboxMode;
    setSandboxMode(next);
    queryClient.clear();

    if (next) {
      setSeeding(true);
      try {
        await apiClient.post("/sandbox/seed", {}, {
          headers: { "X-Sandbox-Mode": "true" },
        });
      } catch {
        // Non-fatal: already seeded or backend not yet migrated
      } finally {
        setSeeding(false);
        queryClient.invalidateQueries();
      }
    } else {
      queryClient.invalidateQueries();
    }
  };

  return (
    <div className="px-3 pb-2 shrink-0">
      <button
        onClick={handleToggle}
        disabled={seeding}
        title={sandboxMode ? "Exit sandbox mode" : "Enter sandbox mode"}
        style={{
          width: "100%",
          display: "flex",
          alignItems: "center",
          gap: 10,
          padding: "8px 12px",
          borderRadius: 10,
          border: `1px solid ${sandboxMode ? "rgba(139,92,246,0.35)" : "var(--border-card)"}`,
          background: sandboxMode ? "rgba(139,92,246,0.08)" : "transparent",
          cursor: seeding ? "not-allowed" : "pointer",
          transition: "all 0.2s ease",
          opacity: seeding ? 0.7 : 1,
        }}
      >
        <FlaskConical
          size={15}
          style={{ color: sandboxMode ? "#8b5cf6" : "var(--text-muted)", flexShrink: 0 }}
        />
        <span
          style={{
            flex: 1,
            fontSize: 12,
            fontWeight: 500,
            textAlign: "left",
            color: sandboxMode ? "#8b5cf6" : "var(--text-muted)",
          }}
        >
          {seeding ? "Setting up…" : "Sandbox Mode"}
        </span>
        {/* Toggle pill */}
        <span
          style={{
            display: "inline-flex",
            width: 32,
            height: 18,
            borderRadius: 999,
            background: sandboxMode ? "#8b5cf6" : "var(--border-subtle)",
            position: "relative",
            transition: "background 0.2s ease",
            flexShrink: 0,
          }}
        >
          <span
            style={{
              position: "absolute",
              top: 2,
              left: sandboxMode ? 16 : 2,
              width: 14,
              height: 14,
              borderRadius: "50%",
              background: "white",
              transition: "left 0.2s ease",
              boxShadow: "0 1px 3px rgba(0,0,0,0.3)",
            }}
          />
        </span>
      </button>
    </div>
  );
}

function UserCard() {
  const { user, logout } = useAuthStore();
  if (!user) return null;

  return (
    <div
      className="px-3 py-3 shrink-0"
      style={{ borderTop: "1px solid var(--border-subtle)" }}
    >
      <div
        className="flex items-center gap-3 px-3 py-2.5 rounded-xl group"
        style={{
          background: "rgba(128,128,128,0.04)",
          border: "1px solid var(--border-card)",
        }}
      >
        {/* Avatar */}
        <div
          className="w-8 h-8 rounded-xl flex items-center justify-center text-sm font-bold text-white shrink-0"
          style={{
            background: "linear-gradient(135deg, var(--accent), #1d4ed8)",
          }}
        >
          {user.full_name[0]?.toUpperCase()}
        </div>

        {/* Name + role */}
        <div className="flex-1 min-w-0">
          <p
            className="text-sm font-semibold truncate"
            style={{ color: "var(--text-primary)" }}
          >
            {user.full_name}
          </p>
          <p
            className="text-[11px] truncate capitalize"
            style={{ color: "var(--text-muted)" }}
          >
            {user.roles[0]?.name ?? "viewer"}
          </p>
        </div>

        {/* Logout */}
        <button
          onClick={logout}
          title="Sign out"
          className="transition-colors"
          style={{ color: "var(--text-muted)" }}
          onMouseEnter={(e) => (e.currentTarget.style.color = "#ef4444")}
          onMouseLeave={(e) => (e.currentTarget.style.color = "var(--text-muted)")}
        >
          <LogOut size={14} />
        </button>
      </div>
    </div>
  );
}
