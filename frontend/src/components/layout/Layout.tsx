import { Outlet } from "react-router-dom";
import { Toaster } from "react-hot-toast";
import { AppShell, ShellBanner, toasterProps } from "@sear/ui";
import { Sidebar } from "./Sidebar";
import { MobileNav } from "./MobileNav";
import { TopBar } from "./TopBar";
import { useOffline } from "@/hooks/useOffline";
import { WifiOff, RefreshCw } from "lucide-react";

/**
 * The frame, the banner and the toast look come from the shared design system
 * (packages/ui), which the offline ledger renders with as well. What stays here
 * is what only the cloud app has: routing, auth-aware nav, and the sync queue.
 */
export function Layout() {
  const { isOnline, pendingCount, isSyncing, syncNow } = useOffline();

  return (
    <AppShell
      sidebar={<Sidebar />}
      topbar={<TopBar />}
      banner={
        (!isOnline || pendingCount > 0) && (
          <ShellBanner
            tone={!isOnline ? "warning" : "info"}
            icon={<WifiOff size={13} aria-hidden="true" />}
            action={
              isOnline && pendingCount > 0 && (
                <button
                  onClick={syncNow}
                  disabled={isSyncing}
                  className="flex items-center gap-1.5 disabled:opacity-50 transition-opacity"
                  style={{ color: "var(--accent)" }}
                >
                  <RefreshCw size={12} className={isSyncing ? "animate-spin" : ""} />
                  Sync now
                </button>
              )
            }
          >
            {!isOnline
              ? "Offline mode — scans queued locally"
              : `${pendingCount} pending sync${pendingCount !== 1 ? "s" : ""}`}
          </ShellBanner>
        )
      }
      mobileNav={<MobileNav />}
      overlay={<Toaster {...toasterProps} />}
    >
      <Outlet />
    </AppShell>
  );
}
