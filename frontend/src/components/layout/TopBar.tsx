import { useLocation } from "react-router-dom";
import { LogOut, Mail, Search } from "lucide-react";
import { TopBar as SharedTopBar, TopBarIconButton, ThemeToggle, UserAvatar } from "@sear/ui";
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { useAuthStore } from "@/store/auth";
import { dashboardApi } from "@/api/dashboard";
import { useThemeStore } from "@/store/theme";
import { ProfessorCard } from "./ProfessorCard";
import { TwoWaySyncControl } from "./TwoWaySyncControl";

const titles: Record<string, string> = {
  "/dashboard":    "Dashboard",
  "/inventory":    "Inventory",
  "/scan":         "Scan",
  "/locations":    "Locations",
  "/transactions": "Transactions",
  "/alerts":       "Alerts",
  "/import":       "Import",
  "/ai":           "AI Insights",
  "/users":        "Users",
  "/settings":     "Settings",
};

export function TopBar() {
  const { pathname } = useLocation();
  const title = titles[pathname] ?? "SEAR Lab";
  const navigate = useNavigate();
  const [query, setQuery] = useState("");
  const { user, logout } = useAuthStore();
  const { theme, toggle } = useThemeStore();

  const { data: emailStatus } = useQuery({
    queryKey: ["email-service-status"],
    queryFn: () => dashboardApi.getEmailServiceStatus(),
    staleTime: 5 * 60_000,
    enabled: Boolean(user),
  });

  const handleSearch = (e: React.FormEvent) => {
    e.preventDefault();
    if (query.trim()) {
      navigate(`/inventory?q=${encodeURIComponent(query.trim())}`);
    }
  };

  const onLogout = () => {
    logout();
    navigate("/login");
  };

  return (
    <SharedTopBar title={title} afterTitle={<ProfessorCard />}>
      {/* Email service status badge */}
      {user && emailStatus?.active_provider === "brevo" && emailStatus.daily_limit_hint != null && (
        <div
          className="hidden sm:flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg shrink-0 max-w-[200px]"
          style={{
            background: "rgba(99,102,241,0.08)",
            border: "1px solid rgba(99,102,241,0.18)",
          }}
          title={emailStatus.note || `Brevo transactional email — about ${emailStatus.daily_limit_hint} sends/day on typical free tier.`}
        >
          <Mail size={13} style={{ color: "#6366f1", flexShrink: 0 }} aria-hidden />
          <span
            className="text-[11px] font-medium leading-tight truncate"
            style={{ color: "#6366f1" }}
          >
            Brevo ~{emailStatus.daily_limit_hint}/day
            {emailStatus.brevo_credits_remaining != null
              ? ` · ${emailStatus.brevo_credits_remaining} cr.`
              : ""}
          </span>
        </div>
      )}

      {/* Search input — hidden on mobile */}
      <form onSubmit={handleSearch} className="hidden sm:flex items-center">
        <div className="relative">
          <Search
            size={14}
            className="absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
            style={{ color: "var(--text-muted)" }}
          />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search items..."
            aria-label="Search items"
            className="focus:outline-none transition-all"
            style={{
              paddingLeft: 36,
              paddingRight: 16,
              paddingTop: 7,
              paddingBottom: 7,
              fontSize: 13,
              width: 240,
              borderRadius: 12,
              background: "var(--bg-input, rgba(0,0,0,0.04))",
              border: "1px solid var(--border-subtle)",
              color: "var(--text-primary)",
              fontFamily: "'Outfit', sans-serif",
            }}
            onFocus={(e) => {
              e.currentTarget.style.borderColor = "var(--accent)";
            }}
            onBlur={(e) => {
              e.currentTarget.style.borderColor = "var(--border-subtle)";
            }}
          />
        </div>
      </form>

      <TwoWaySyncControl variant="bar" />

      <ThemeToggle theme={theme} onToggle={toggle} />

      {/* Desktop user actions */}
      {user && (
        <div className="hidden lg:flex items-center gap-3">
          {/* User name */}
          <div className="text-right leading-tight">
            <p className="text-[11px]" style={{ color: "var(--text-muted)" }}>
              Welcome
            </p>
            <p
              className="text-sm font-semibold max-w-[180px] truncate"
              style={{ color: "var(--text-primary)" }}
            >
              {user.full_name}
            </p>
          </div>

          <UserAvatar name={user.full_name} />

          {/* Logout */}
          <TopBarIconButton
            onClick={onLogout}
            title="Logout"
            aria-label="Logout"
            className="hover:!border-[#ef4444] hover:!text-[#ef4444]"
          >
            <LogOut size={15} />
          </TopBarIconButton>
        </div>
      )}
    </SharedTopBar>
  );
}
