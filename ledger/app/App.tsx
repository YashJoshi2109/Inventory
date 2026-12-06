import { useCallback, useEffect, useMemo, useState } from "react";
import toast, { Toaster } from "react-hot-toast";
import {
  ClipboardList, Download, FlaskConical, HeartPulse, LayoutDashboard, LogOut, Package, QrCode, RefreshCw,
  ScanLine, Share, X,
} from "lucide-react";
import {
  AppShell, Badge, Button, Card, CountBadge, MobileNav, MobileNavButton, ShellBanner, Sidebar,
  SidebarBrand, SidebarButton, SkeletonApp, ThemeToggle, TopBar, TopBarIconButton, UserAvatar,
  toasterProps,
} from "@sear/ui";
import { applyTheme, readTheme, type Theme } from "./theme.ts";
import { bootApp, type BootedApp } from "./boot.ts";
import { useAppUpdate, useInstall, useOnline } from "./pwa.ts";
import { NameGate } from "./components/NameGate.tsx";
import { ScanPanel } from "./components/ScanPanel.tsx";
import { StatusTable } from "./components/StatusTable.tsx";
import { ItemsPanel, type ItemsView } from "./components/ItemsPanel.tsx";
import { PrintSheets, type PrintKind } from "./components/PrintSheets.tsx";
import { LogPanel } from "./components/LogPanel.tsx";
import { ItemDetail } from "./components/ItemDetail.tsx";
import { MovementPanel } from "./components/MovementPanel.tsx";
import { HealthPanel } from "./components/HealthPanel.tsx";
import { SyncPanel } from "./components/SyncPanel.tsx";
import type { CloudSyncStatus, CorrectionMark, EventRow, ItemRow, StatusView, StoreMeta } from "../service/types.ts";
import { CloudBadge } from "./components/CloudSyncCard.tsx";
import { CloudFirstRun } from "./components/CloudFirstRun.tsx";
import { runtimeStory } from "./runtimeStory.ts";

type Tab = "scan" | "status" | "items" | "log" | "sync" | "health";

/** Opportunistic sync (manual §3 rule 5): when the folder is there, every minute. */
const AUTO_SYNC_MS = 60_000;
/** The phone's cloud sync: every 30 s while online, and at once on reconnecting. */
const CLOUD_SYNC_MS = 30_000;
/** The desktop page reads its main process's cloud status this often (no request leaves). */
const DESKTOP_CLOUD_FOLLOW_MS = 2_000;
/** The desktop page writes the reader's decided observations this often (no request leaves). */
const READER_TAKE_MS = 1_000;

/** The Status tab's two views; Movement lives here rather than as an eighth tab (Hick: seven at most). */
type StatusTabView = "status" | "movement";
const STATUS_VIEWS: { id: StatusTabView; label: string }[] = [
  { id: "status", label: "Item status" },
  { id: "movement", label: "Movement" },
];

/**
 * Top-level navigation. Six entries: within Hick's and Miller's bound of
 * seven, and the same six on every screen size. `name` is the accessible name
 * the e2e suite (and a screen-reader user) asks for: the lowercase tab id,
 * except the log, which is "Event log" so it is never confused with the scan
 * box's "Record scan" button. Every name contains its visible label (WCAG
 * 2.5.3, label in name). Only one nav is ever in the accessibility tree: the
 * sidebar is display:none below lg and the bottom bar is display:none from lg.
 */
const NAV: { id: Tab; name: string; label: string; title: string; icon: typeof QrCode }[] = [
  { id: "scan", name: "scan", label: "Scan", title: "Scan", icon: QrCode },
  { id: "status", name: "status", label: "Status", title: "Status", icon: LayoutDashboard },
  { id: "items", name: "items", label: "Items", title: "Items", icon: Package },
  { id: "log", name: "Event log", label: "Log", title: "Event log", icon: ClipboardList },
  { id: "sync", name: "sync", label: "Sync", title: "Sync and admin", icon: RefreshCw },
  { id: "health", name: "health", label: "Health", title: "Health", icon: HeartPulse },
];

/**
 * The print view is addressable, so the desktop app's Print menu (and a
 * bookmark) can open it: #print/shelves, #print/items, #print/commands.
 */
const PRINT_HASH = /^#print\/(shelves|items|commands)$/;
function printKindFromHash(): PrintKind | null {
  const m = PRINT_HASH.exec(window.location.hash);
  return m ? (m[1] as PrintKind) : null;
}

/** Bottom-nav order on phones: Scan sits raised in the middle, under the thumb. */
const MOBILE_ORDER: Tab[] = ["status", "items", "scan", "log", "sync", "health"];

export function App() {
  const [booted, setBooted] = useState<BootedApp | null>(null);
  const [bootError, setBootError] = useState<string | null>(null);
  const [user, setUser] = useState("");
  const [tab, setTab] = useState<Tab>("scan");
  const [theme, setTheme] = useState<Theme>(readTheme);
  const online = useOnline();
  const install = useInstall();
  const update = useAppUpdate();
  const [installHidden, setInstallHidden] = useState(false);

  useEffect(() => { applyTheme(theme); }, [theme]);

  const [status, setStatus] = useState<StatusView | null>(null);
  const [items, setItems] = useState<ItemRow[]>([]);
  const [events, setEvents] = useState<EventRow[]>([]);
  const [storeMeta, setStoreMeta] = useState<StoreMeta | null>(null);
  const [syncFolder, setSyncFolder] = useState("");
  const [itemsView, setItemsView] = useState<ItemsView>("master");
  const [printKind, setPrintKind] = useState<PrintKind | null>(printKindFromHash);
  const [statusView, setStatusView] = useState<StatusTabView>("status");
  const [itemDetail, setItemDetail] = useState<string | null>(null);
  const [marks, setMarks] = useState<Record<string, CorrectionMark>>({});
  /** Goes up on every refresh, so views that read the ledgers themselves re-read them. */
  const [version, setVersion] = useState(0);

  useEffect(() => {
    const onHash = () => setPrintKind(printKindFromHash());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  const openPrint = useCallback((kind: PrintKind) => {
    if (window.location.hash !== `#print/${kind}`) window.location.hash = `#print/${kind}`;
    setPrintKind(kind);
  }, []);
  const closePrint = useCallback(() => {
    history.replaceState(null, "", window.location.pathname + window.location.search);
    setPrintKind(null);
  }, []);
  const openCodes = useCallback((view: ItemsView) => {
    setItemsView(view);
    setTab("items");
  }, []);
  // One row per item, as status computes it: the codes a label should carry.
  const labelItems = useMemo(() => (status?.rows ?? []).map((r) => ({
    item_id: r.item_id, description: r.description, gtin: r.gtin, serial_number: r.serial_number, epc: r.epc,
  })), [status]);

  useEffect(() => {
    bootApp().then(setBooted).catch((e) =>
      setBootError(e instanceof Error ? e.message : String(e)));
  }, []);

  // A deterministic readiness marker on <html>: "ready" once boot has finished
  // and the first real screen has committed, "error" when boot failed. Tests
  // and tools wait for it instead of guessing from the DOM, so nothing (an
  // accessibility audit above all) runs against the loading screen by accident.
  useEffect(() => {
    const root = document.documentElement;
    if (booted) root.dataset.appReady = "ready";
    else if (bootError) root.dataset.appReady = "error";
    return () => { delete root.dataset.appReady; };
  }, [booted, bootError]);

  const refresh = useCallback(async () => {
    if (!booted) return;
    const [s, i, e, m, c] = await Promise.all([
      booted.service.getStatus(),
      booted.service.getItems(),
      booted.service.getEvents(),
      booted.service.meta(),
      booted.service.correctionMarks(),
    ]);
    setStatus(s); setItems(i); setEvents(e); setStoreMeta(m); setMarks(c);
    setVersion((v) => v + 1);
    if (booted.service.canSync()) setSyncFolder((await booted.service.syncStatus())?.syncFolder ?? "");
  }, [booted]);

  useEffect(() => { void refresh(); }, [refresh]);

  useEffect(() => {
    if (!booted || !booted.service.canSync()) return;
    let stopped = false;
    const once = async () => {
      const s = await booted.service.syncStatus();
      if (stopped || !s?.reachable) return;
      await booted.service.sync().catch(() => undefined);
      if (!stopped) await refresh();
    };
    void once();
    const timer = setInterval(() => void once(), AUTO_SYNC_MS);
    return () => { stopped = true; clearInterval(timer); };
  }, [booted, refresh]);

  // The phone's cloud relay. Never awaited by anything the person does: a scan
  // is committed to IndexedDB first and the sync catches up when it can.
  // The desktop's cloud relay runs in its main process, on its own schedule.
  // The page makes no request: it follows the status and takes in rows the
  // main process has already written to disk.
  const [cloud, setCloud] = useState<CloudSyncStatus | null>(null);
  useEffect(() => {
    if (!booted || !booted.service.cloudSelfScheduled()) return;
    let stopped = false;
    const follow = async () => {
      const r = await booted.service.takeInCloud().catch(() => null);
      if (stopped) return;
      setCloud(booted.service.cloudStatus());
      if (r && (r.itemsAdded || r.eventsAdded)) await refresh();
    };
    void follow();
    const timer = setInterval(() => void follow(), DESKTOP_CLOUD_FOLLOW_MS);
    return () => { stopped = true; clearInterval(timer); };
  }, [booted, refresh]);

  useEffect(() => {
    if (!booted || !booted.service.canCloudSync() || booted.service.cloudSelfScheduled()) return;
    let stopped = false;
    const once = async () => {
      const s = booted.service.cloudStatus();
      if (stopped || !s?.connected || !s.online) return;
      const r = await booted.service.syncCloud().catch(() => null);
      if (!stopped && r && (r.imported.items || r.imported.events)) await refresh();
    };
    void once();
    const timer = setInterval(() => void once(), CLOUD_SYNC_MS);
    const onVisible = () => { if (document.visibilityState === "visible") void once(); };
    window.addEventListener("online", once);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      stopped = true;
      clearInterval(timer);
      window.removeEventListener("online", once);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [booted, refresh]);

  // The desktop's live reader: the main process decides observations and
  // queues them; the page writes them as this device's rows, then refreshes.
  // Only while someone is logged in, because a handheld scan carries a name.
  useEffect(() => {
    if (!booted || !user || !booted.service.hasLiveReader()) return;
    let stopped = false;
    let running = false;
    const take = async () => {
      if (running) return;
      running = true;
      try {
        const r = await booted.service.takeReaderInput();
        if (stopped) return;
        for (const why of r.refused) toast.error(`Handheld scan not recorded: ${why}`);
        if (r.observations || r.scans) await refresh();
      } catch (e) {
        if (!stopped) toast.error(`Reader input not written: ${e instanceof Error ? e.message : String(e)}`, { id: "reader-take" });
      } finally { running = false; }
    };
    const timer = setInterval(() => void take(), READER_TAKE_MS);
    return () => { stopped = true; clearInterval(timer); };
  }, [booted, user, refresh]);

  const openItem = useCallback((itemId: string) => {
    setItemDetail(itemId);
    setTab("items");
  }, []);

  const toggleTheme = () => setTheme(theme === "dark" ? "light" : "dark");

  if (bootError) {
    return (
      <main className="min-h-dvh flex items-center justify-center p-4">
        <Card elevated className="max-w-md w-full p-6 space-y-2">
          <h1 className="font-display text-xl font-bold" style={{ color: "var(--text-primary)" }}>
            Could not start
          </h1>
          <p role="alert" style={{ color: "var(--accent-danger)" }}>{bootError}</p>
        </Card>
      </main>
    );
  }
  if (!booted) {
    return (
      // A generic <div> may not carry aria-label (axe aria-prohibited-attr), and
      // the placeholder shapes say nothing to a screen reader. The words are a
      // polite status message; the skeleton is decoration.
      <div aria-busy="true">
        <p role="status" className="sr-only">Starting the inventory ledger…</p>
        <div aria-hidden="true">
          <SkeletonApp />
        </div>
      </div>
    );
  }

  // Where the data lives and what leaves, in this runtime: the words follow
  // the facts (the phone build, a bare browser tab, the lab program with or
  // without cloud sync and a sync folder), never a fixed slogan.
  const cloudNow = cloud ?? booted.service.cloudStatus();

  // An empty ledger on a device that can reach the cloud offers the lab's
  // inventory first: it is already there, published by the cloud app. One
  // action, offered the same way on Scan (in the first-run coach mark),
  // Status and Items: not connected -> the sign-in on Sync; connected -> sync.
  const cloudLoad = !booted.service.canCloudSync() ? undefined : {
    connected: Boolean(cloudNow?.connected),
    onConnect: () => {
      setTab("sync");
      requestAnimationFrame(() => {
        const field = document.getElementById("cloud-username");
        field?.scrollIntoView({ block: "center" });
        field?.focus();
      });
    },
    onSync: async () => {
      const r = await booted.service.syncCloud().catch(() => null);
      setCloud(booted.service.cloudStatus());
      if (r && !r.ok && r.error) toast.error(r.error);
      await refresh();
    },
  };
  const firstRun = (onAddItems?: () => void) => cloudLoad && (
    <CloudFirstRun {...cloudLoad} onAddItems={onAddItems} />
  );
  const story = runtimeStory({
    pwa: booted.pwa,
    hasHost: Boolean(booted.hostMeta),
    desktop: booted.service.cloudSelfScheduled(),
    cloudOn: Boolean(cloudNow?.connected),
    syncFolder: syncFolder || booted.hostMeta?.syncFolder || "",
    online,
  });

  const updateBanner = update.available ? <UpdateBanner onReload={update.apply} /> : null;
  const printOverlay = printKind ? (
    <PrintSheets
      kind={printKind}
      onKind={openPrint}
      onClose={closePrint}
      locations={booted.service.config.locations}
      items={labelItems}
      armSeconds={booted.service.config.armSeconds}
    />
  ) : null;

  if (!user) {
    return (
      <>
      {printOverlay}
      <NameGate
        notice={updateBanner}
        story={story}
        theme={theme}
        onToggleTheme={toggleTheme}
        onPick={(name) => { booted.service.setUser(name); setUser(name); setTab("scan"); }}
      />
      </>
    );
  }

  const conflictCount = status?.conflicts.length ?? 0;
  const unknownCount = status?.unknownScans.length ?? 0;
  const healthCount = conflictCount + unknownCount;
  const healthHint = `${conflictCount} conflict(s), ${unknownCount} unknown scan(s)`;
  const current = NAV.find((n) => n.id === tab)!;

  return (
    <AppShell
      sidebar={
        <Sidebar
          brand={<SidebarBrand icon={ScanLine} title="SEAR Lab" subtitle={story.sidebar} />}
          footer={
            <div className="px-3 py-3 shrink-0" style={{ borderTop: "1px solid var(--border-subtle)" }}>
              <div
                className="flex items-center gap-3 px-3 py-2.5 rounded-xl"
                style={{ background: "rgba(128,128,128,0.04)", border: "1px solid var(--border-card)" }}
              >
                <UserAvatar name={user} />
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-semibold truncate" style={{ color: "var(--text-primary)" }}>{user}</p>
                  <p className="text-[11px] truncate font-mono" style={{ color: "var(--text-muted)" }}>
                    {storeMeta?.deviceId ?? "—"}
                  </p>
                </div>
                <TopBarIconButton
                  className="touch-target"
                  aria-label="Change user"
                  title="Change user"
                  onClick={() => setUser("")}
                >
                  <LogOut size={14} aria-hidden="true" />
                </TopBarIconButton>
              </div>
            </div>
          }
        >
          {NAV.map((n) => (
            // The count sits beside the button, not inside it: the button's
            // name stays "health" rather than "health 2", and axe's
            // label-in-name rule sees no visible text missing from the name.
            <div key={n.id} className="relative">
              <SidebarButton
                icon={n.icon}
                label={n.label}
                aria-label={n.name}
                active={tab === n.id}
                onClick={() => { setTab(n.id); if (n.id === "items") { setItemsView("master"); setItemDetail(null); } }}
              />
              {n.id === "health" && (
                <span className="absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none">
                  <CountBadge count={healthCount} label={healthHint} />
                </span>
              )}
            </div>
          ))}
        </Sidebar>
      }
      topbar={
        <TopBar title={current.title} titleAs="p">
          <span className="hidden sm:inline-flex" data-testid="runtime-pill">
            <Badge variant={story.pillTone} dot>{story.pill}</Badge>
          </span>
          {cloud && <CloudBadge status={cloud} />}
          <ThemeToggle theme={theme} onToggle={toggleTheme} className="touch-target" />
          <div className="hidden lg:flex items-center gap-3">
            <div className="text-right leading-tight">
              <p className="text-[11px]" style={{ color: "var(--text-muted)" }}>Scanning as</p>
              <p className="text-sm font-semibold max-w-[180px] truncate" style={{ color: "var(--text-primary)" }}>
                {user}
              </p>
            </div>
            <UserAvatar name={user} />
          </div>
        </TopBar>
      }
      banner={<>
        {updateBanner}
        {booted.hostMeta?.demoMode ? (
          <ShellBanner tone="warning" icon={<FlaskConical size={13} aria-hidden="true" />}>
            DEMO MODE — everything you do here is written to <code>data-demo/</code>. The real
            ledgers are untouched. Close and reopen without <code>--demo</code> for the real thing.
          </ShellBanner>
        ) : booted.pwa && !installHidden && (install.canPrompt || install.iosInstructions) ? (
          <InstallBanner
            canPrompt={install.canPrompt}
            onInstall={() => void install.prompt()}
            onDismiss={() => setInstallHidden(true)}
          />
        ) : null}
      </>}
      mobileNav={
        <MobileNav>
          {MOBILE_ORDER.map((id) => {
            const n = NAV.find((x) => x.id === id)!;
            return (
              <MobileNavButton
                key={id}
                icon={n.icon}
                label={n.label}
                aria-label={n.name}
                active={tab === id}
                primary={id === "scan"}
                onClick={() => { setTab(id); if (id === "items") { setItemsView("master"); setItemDetail(null); } }}
                badge={id === "health" && healthCount > 0 ? (
                  // Drawn by CSS from an attribute, so it adds no text to the
                  // button and its name stays "health".
                  <span
                    aria-hidden="true"
                    data-count={healthCount > 9 ? "9+" : String(healthCount)}
                    className="absolute -top-1 -right-1 flex items-center justify-center font-bold text-white after:content-[attr(data-count)]"
                    style={{ width: 16, height: 16, fontSize: 9, borderRadius: 999, background: "#dc2626" }}
                  />
                ) : null}
              />
            );
          })}
        </MobileNav>
      }
      overlay={<><Toaster {...toasterProps} />{printOverlay}</>}
    >
      {tab === "scan" && (
        <ScanPanel
          service={booted.service}
          user={user}
          onChanged={refresh}
          ledgerEmpty={items.length === 0 && events.length === 0}
          cloudLoad={cloudLoad}
          onOpenCodes={openCodes}
          onPrint={openPrint}
        />
      )}
      {tab === "status" && statusView === "status" && (
        <StatusTable status={status} events={events} onGoToItems={() => setTab("items")} onOpenItem={openItem}
                     switcher={<ViewSwitch value={statusView} onChange={setStatusView} />}
                     firstRun={firstRun(() => setTab("items"))} />
      )}
      {tab === "status" && statusView === "movement" && (
        <MovementPanel service={booted.service} version={version} onChanged={refresh}
                       switcher={<ViewSwitch value={statusView} onChange={setStatusView} />} />
      )}
      {tab === "items" && itemDetail && (
        <ItemDetail
          service={booted.service}
          itemId={itemDetail}
          row={status?.rows.find((r) => r.item_id === itemDetail) ?? null}
          version={version}
          onBack={() => setItemDetail(null)}
          onChanged={refresh}
        />
      )}
      {tab === "items" && !itemDetail && (
        <ItemsPanel
          service={booted.service}
          items={items}
          rows={status?.rows ?? []}
          onChanged={refresh}
          view={itemsView}
          onView={setItemsView}
          labelItems={labelItems}
          onPrint={openPrint}
          onOpenItem={openItem}
          firstRun={firstRun()}
          stock={status?.stock}
        />
      )}
      {tab === "log" && <LogPanel events={events} marks={marks} />}
      {tab === "sync" && <SyncPanel service={booted.service} status={status} onChanged={refresh} />}
      {tab === "health" && (
        <HealthPanel
          status={status}
          hostMeta={booted.hostMeta}
          storeMeta={storeMeta}
          report={booted.report}
          degraded={booted.degraded}
          phone={booted.pwa ? { persistence: booted.persistence, cloud: booted.service.cloudStatus() } : null}
          desktopCloud={booted.service.cloudSelfScheduled() ? cloudNow : null}
        />
      )}
    </AppShell>
  );
}

/** The Status tab's view switch: item status, or RFID movement. */
function ViewSwitch({ value, onChange }: { value: StatusTabView; onChange: (v: StatusTabView) => void }) {
  return (
    <div className="flex flex-wrap gap-1" role="group" aria-label="status view">
      {STATUS_VIEWS.map((v) => (
        <button
          key={v.id}
          type="button"
          aria-pressed={value === v.id}
          onClick={() => onChange(v.id)}
          className="ui-focus shrink-0 px-4 rounded-xl text-sm font-semibold transition-colors"
          style={{
            minHeight: 44,
            background: value === v.id ? "rgba(var(--accent-rgb), 0.12)" : "var(--bg-card)",
            border: value === v.id ? "1px solid var(--accent)" : "1px solid var(--border-card)",
            color: value === v.id ? "var(--accent-text)" : "var(--text-secondary)",
          }}
        >
          {v.label}
        </button>
      ))}
    </div>
  );
}

/**
 * A new version of the phone build is installed and waiting (pwa/sw.js). It is
 * never applied by itself: reloading under a scan in progress would cut it
 * off, so the person chooses the moment.
 */
function UpdateBanner({ onReload }: { onReload: () => void }) {
  return (
    <ShellBanner icon={<RefreshCw size={13} aria-hidden="true" />} action={
      <Button size="touch" onClick={onReload} data-testid="update-reload" className="shrink-0">
        Reload
      </Button>
    }>
      <span data-testid="update-available">New version available.</span>
    </ShellBanner>
  );
}

/**
 * Install the phone build. Chrome and Edge (Android, desktop) offer a real
 * prompt; iOS has none, so it gets the two taps that do the same thing.
 */
function InstallBanner({ canPrompt, onInstall, onDismiss }: {
  canPrompt: boolean;
  onInstall: () => void;
  onDismiss: () => void;
}) {
  const dismiss = (
    <button type="button" onClick={onDismiss} aria-label="dismiss install hint"
            className="ui-focus inline-flex items-center justify-center rounded-lg shrink-0"
            style={{ minWidth: 44, minHeight: 44 }}>
      <X size={16} aria-hidden="true" />
    </button>
  );
  if (canPrompt) {
    return (
      <ShellBanner icon={<Download size={13} aria-hidden="true" />} action={
        <span className="flex items-center gap-1">
          <button type="button" onClick={onInstall} data-testid="install-app"
                  className="ui-focus rounded-lg px-3 font-semibold"
                  style={{ minHeight: 44, background: "var(--accent)", color: "#fff" }}>
            Install
          </button>
          {dismiss}
        </span>
      }>
        Install the ledger on this device: it opens and records scans with no network.
      </ShellBanner>
    );
  }
  return (
    <ShellBanner icon={<Share size={13} aria-hidden="true" />} action={dismiss}>
      <span data-testid="ios-install">
        To install on iPhone or iPad: tap <strong>Share</strong>, then <strong>Add to Home Screen</strong>.
        It then opens and records scans with no network.
      </span>
    </ShellBanner>
  );
}
