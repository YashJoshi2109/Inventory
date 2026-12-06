/**
 * /download: the one page that gets a lab member the right program.
 *
 * Public (no sign-in), linked from the login page, the sidebar, the phone
 * "More" sheet and Settings. It reads the desktop release's latest.json from
 * the downloads bucket (lib/downloads/manifest.ts), opens on the tab for the
 * visitor's device (lib/downloads/detect.ts) and gives the exact install
 * steps. When latest.json cannot be read it says the desktop downloads are
 * unavailable; it never shows a version it did not read.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Link } from "react-router-dom";
import {
  AlertTriangle, ArrowLeft, Beaker, Check, Copy, Download as DownloadIcon, Info, Laptop, LogIn, RefreshCw, Smartphone,
} from "lucide-react";
import { Button, ThemeToggle, cn } from "@sear/ui";
import { useAuthStore } from "@/store/auth";
import { useThemeStore } from "@/store/theme";
import {
  detectPlatform, initialChoice, readPlatformHints, type DetectedPlatform, type PlatformChoice,
} from "@/lib/downloads/detect";
import {
  fetchLatest, findFile, formatBytes, formatReleaseDate, latestJsonUrl, type LatestResult, type ReleaseFile,
} from "@/lib/downloads/manifest";

type Latest = { state: "loading" } | LatestResult;

const TABS: { id: PlatformChoice; label: string; icon: typeof Laptop }[] = [
  { id: "windows", label: "Windows", icon: Laptop },
  { id: "mac", label: "Mac", icon: Laptop },
  { id: "android", label: "Android", icon: Smartphone },
  { id: "ios", label: "iPhone and iPad", icon: Smartphone },
];

function detectedSentence(d: DetectedPlatform): string {
  switch (d.os) {
    case "windows": return "This looks like a Windows computer, so the Windows download is first.";
    case "macos":
      if (d.arch === "arm") return "This looks like a Mac with Apple silicon, so the Mac download is first.";
      if (d.arch === "x86") return "This looks like a Mac with an Intel processor.";
      return "This looks like a Mac.";
    case "android": return "This looks like an Android phone or tablet, so the phone app is first.";
    case "ios": return "This looks like an iPhone or iPad, so the phone app is first.";
    case "linux": return "This looks like a Linux computer. There is no desktop program for Linux yet; the phone app and the web dashboard work.";
    case "chromeos": return "This looks like a Chromebook. There is no desktop program for ChromeOS yet; the phone app and the web dashboard work.";
    default: return "Choose your device below.";
  }
}

// -- page ----------------------------------------------------------------------

export function Download() {
  const [detected, setDetected] = useState<DetectedPlatform | null>(null);
  const [choice, setChoice] = useState<PlatformChoice>("windows");
  const [latest, setLatest] = useState<Latest>({ state: "loading" });
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated);
  const theme = useThemeStore((s) => s.theme);
  const toggleTheme = useThemeStore((s) => s.toggle);

  const load = useCallback(() => {
    setLatest({ state: "loading" });
    void fetchLatest().then(setLatest);
  }, []);

  useEffect(() => {
    document.title = "Get the app | SEAR Lab Inventory";
    load();
    let cancelled = false;
    void readPlatformHints().then((h) => {
      if (cancelled) return;
      const d = detectPlatform(h);
      setDetected(d);
      setChoice(initialChoice(d));
    });
    return () => { cancelled = true; };
  }, [load]);

  const ledgerUrl = `${window.location.origin}/ledger/`;

  return (
    <div className="min-h-screen" style={{ color: "var(--text-primary)" }}>
      <header className="mx-auto flex max-w-[1120px] items-center justify-between gap-3 px-4 py-4 sm:px-6">
        <Link
          to={isAuthenticated ? "/dashboard" : "/login"}
          className="flex min-h-[44px] items-center gap-2.5 rounded-xl font-semibold focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]"
        >
          <span
            className="flex h-9 w-9 items-center justify-center rounded-xl text-white"
            style={{ background: "linear-gradient(135deg, var(--accent), #1d4ed8)" }}
            aria-hidden="true"
          >
            <Beaker size={18} />
          </span>
          <span>SEAR Lab Inventory</span>
        </Link>
        <div className="flex items-center gap-2">
          <ThemeToggle theme={theme} onToggle={toggleTheme} />
          <Link
            to={isAuthenticated ? "/dashboard" : "/login"}
            className="inline-flex min-h-[44px] items-center gap-2 rounded-xl px-3 text-sm font-semibold focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]"
            style={{ background: "var(--bg-card-solid)", border: "1px solid var(--border-card)", color: "var(--text-primary)" }}
          >
            {isAuthenticated ? <ArrowLeft size={16} aria-hidden="true" /> : <LogIn size={16} aria-hidden="true" />}
            {isAuthenticated ? "Back to the app" : "Sign in"}
          </Link>
        </div>
      </header>

      <main className="mx-auto max-w-[1120px] px-4 pb-20 sm:px-6">
        <section aria-labelledby="dl-title" className="pt-6 sm:pt-10">
          <h1
            id="dl-title"
            className="font-display text-[2.1rem] font-bold leading-[1.08] tracking-[-0.01em] sm:text-5xl lg:text-[3.6rem]"
          >
            Get the Inventory Ledger
          </h1>
          <p className="mt-4 max-w-[60ch] text-base leading-relaxed sm:text-lg" style={{ color: "var(--text-secondary)" }}>
            A desktop program for lab computers, and a phone app for scanning on the move.
            Both record to the same ledger.
          </p>
          <p className="mt-3 min-h-[1.5em] text-sm" style={{ color: "var(--text-muted)" }} data-testid="detected">
            {detected ? detectedSentence(detected) : " "}
          </p>
        </section>

        <PlatformTabs choice={choice} onChoose={setChoice} detected={detected} />

        <div className="mt-6">
          {choice === "windows" && <WindowsPanel latest={latest} onRetry={load} />}
          {choice === "mac" && <MacPanel latest={latest} onRetry={load} detected={detected} />}
          {choice === "android" && <PhonePanel kind="android" ledgerUrl={ledgerUrl} />}
          {choice === "ios" && <PhonePanel kind="ios" ledgerUrl={ledgerUrl} />}
        </div>

        <Comparison />

        <PhoneSection ledgerUrl={ledgerUrl} />

        {latest.state === "ok" && <AllFiles files={latest.manifest.files} version={latest.manifest.version} />}
      </main>
    </div>
  );
}

// -- tabs ----------------------------------------------------------------------

function PlatformTabs({ choice, onChoose, detected }: {
  choice: PlatformChoice; onChoose: (c: PlatformChoice) => void; detected: DetectedPlatform | null;
}) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const detectedChoice = detected && ["windows", "macos", "android", "ios"].includes(detected.os) ? initialChoice(detected) : null;

  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const i = TABS.findIndex((t) => t.id === choice);
    let next = -1;
    if (e.key === "ArrowRight") next = (i + 1) % TABS.length;
    else if (e.key === "ArrowLeft") next = (i - 1 + TABS.length) % TABS.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = TABS.length - 1;
    if (next < 0) return;
    e.preventDefault();
    onChoose(TABS[next].id);
    refs.current[next]?.focus();
  };

  return (
    <div
      role="tablist"
      aria-label="Your device"
      onKeyDown={onKey}
      className="mt-8 grid grid-cols-2 gap-2 sm:inline-grid sm:grid-cols-4 sm:gap-1 sm:rounded-2xl sm:p-1"
      style={{ background: "transparent" }}
    >
      {TABS.map((t, i) => {
        const selected = t.id === choice;
        const Icon = t.icon;
        return (
          <button
            key={t.id}
            ref={(el) => { refs.current[i] = el; }}
            role="tab"
            id={`tab-${t.id}`}
            aria-selected={selected}
            aria-controls={`panel-${t.id}`}
            tabIndex={selected ? 0 : -1}
            onClick={() => onChoose(t.id)}
            className={cn(
              "relative flex min-h-[48px] items-center justify-center gap-2 rounded-xl px-4 text-sm font-semibold transition-colors",
              "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]",
            )}
            style={selected
              ? { background: "#1D4ED8", color: "#fff", border: "1px solid #1D4ED8" }
              : { background: "var(--bg-card-solid)", color: "var(--text-primary)", border: "1px solid var(--border-card)" }}
          >
            <Icon size={16} aria-hidden="true" />
            {t.label}
            {detectedChoice === t.id && (
              <span className="sr-only"> (this device)</span>
            )}
            {detectedChoice === t.id && (
              <span
                aria-hidden="true"
                className="absolute right-2 top-2 h-2 w-2 rounded-full"
                style={{ background: selected ? "#fff" : "var(--accent-success)" }}
              />
            )}
          </button>
        );
      })}
    </div>
  );
}

function Panel({ id, children }: { id: PlatformChoice; children: ReactNode }) {
  return (
    <div
      role="tabpanel"
      id={`panel-${id}`}
      aria-labelledby={`tab-${id}`}
      tabIndex={0}
      className="grid gap-5 rounded-[22px] p-4 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--accent)] sm:p-6 lg:grid-cols-[minmax(0,7fr)_minmax(0,5fr)] lg:gap-8 lg:p-8"
      style={{ background: "var(--bg-card-solid)", border: "1px solid var(--border-card)", boxShadow: "var(--shadow-card)" }}
    >
      {children}
    </div>
  );
}

// -- desktop panels ------------------------------------------------------------

function WindowsPanel({ latest, onRetry }: { latest: Latest; onRetry: () => void }) {
  const zip = latest.state === "ok" ? findFile(latest.manifest, "windows", "zip") : undefined;
  const exe = latest.state === "ok" ? findFile(latest.manifest, "windows", "portable-exe") : undefined;
  return (
    <Panel id="windows">
      <div className="order-2 lg:order-1">
        <h2 className="font-display text-2xl font-bold">Install on Windows</h2>
        <p className="mt-1 text-sm" style={{ color: "var(--text-muted)" }}>Windows 10 or 11, 64-bit. No administrator rights needed.</p>
        <Steps>
          <li>Download <FileName>InventoryLedger-win-x64.zip</FileName>.</li>
          <li>Unzip it anywhere you can save files, such as Documents or the desktop.</li>
          <li>Open the <FileName>InventoryLedger</FileName> folder and double-click <FileName>InventoryLedger.exe</FileName>.</li>
          <li>
            If Windows says &ldquo;Windows protected your PC&rdquo;, click <strong>More info</strong>, then <strong>Run anyway</strong>.
            It asks once, because the program is not code-signed yet.
          </li>
          <li>
            Your ledgers are saved in the <FileName>data</FileName> folder beside <FileName>InventoryLedger.exe</FileName>.
            Keep the folder together when you move or back it up.
          </li>
        </Steps>
      </div>
      <div className="order-1 lg:order-2">
        <Ticket
          latest={latest}
          onRetry={onRetry}
          file={zip}
          label="Download for Windows"
          primary
          extra={exe && (
            <p className="mt-3 text-sm" style={{ color: "var(--text-muted)" }}>
              Updating an existing folder?{" "}
              <a className="font-semibold underline underline-offset-2" style={{ color: "var(--accent-text)" }} href={exe.url} download>
                Download just the .exe ({formatBytes(exe.size)})
              </a>{" "}
              and replace the old one. The data folder stays as it is.
            </p>
          )}
          verify={`Get-FileHash .\\${zip?.name ?? "InventoryLedger-win-x64.zip"} -Algorithm SHA256`}
          verifyWhere="In PowerShell, in your Downloads folder"
        />
      </div>
    </Panel>
  );
}

function MacPanel({ latest, onRetry, detected }: { latest: Latest; onRetry: () => void; detected: DetectedPlatform | null }) {
  const dmg = latest.state === "ok" ? findFile(latest.manifest, "macos", "dmg") : undefined;
  const intel = detected?.os === "macos" && detected.arch === "x86";
  const unsure = !(detected?.os === "macos" && detected.arch === "arm") && !intel;
  return (
    <Panel id="mac">
      <div className="order-2 lg:order-1">
        <h2 className="font-display text-2xl font-bold">Install on a Mac</h2>
        <p className="mt-1 text-sm" style={{ color: "var(--text-muted)" }}>Macs with Apple silicon (M1 or later). Intel Macs are not supported yet.</p>
        {intel && (
          <Notice tone="warning" testId="intel-notice" title="This Mac has an Intel processor">
            The desktop program runs only on Macs with Apple silicon for now, so this download will not open here.
            Use the phone app, or the web dashboard in this browser.
          </Notice>
        )}
        {unsure && (
          <Notice tone="info" testId="mac-check" title="Check your Mac first">
            Open the Apple menu and choose <strong>About This Mac</strong>. If it shows a <strong>Chip</strong> named Apple M1 or later,
            this download is for you. If it shows an Intel <strong>Processor</strong>, it is not supported yet.
          </Notice>
        )}
        <Steps>
          <li>Download <FileName>InventoryLedger-mac-arm64.dmg</FileName>.</li>
          <li>Open it and drag <strong>Inventory Ledger</strong> into <strong>Applications</strong>.</li>
          <li>
            The first time, right-click (or Control-click) Inventory Ledger in Applications, choose <strong>Open</strong>,
            then <strong>Open</strong> again. It asks once, because the program is not notarized by Apple yet.
          </li>
          <li>
            On macOS 15 or later, if there is no Open button: open <strong>System Settings</strong>, then
            <strong> Privacy &amp; Security</strong>, scroll down and click <strong>Open Anyway</strong>.
          </li>
          <li>Your ledgers are saved in <FileName>~/Library/Application Support/Inventory Ledger/</FileName>.</li>
        </Steps>
      </div>
      <div className="order-1 lg:order-2">
        <Ticket
          latest={latest}
          onRetry={onRetry}
          file={dmg}
          label={intel ? "Download for Apple silicon Macs" : "Download for Mac"}
          primary={!intel}
          verify={`shasum -a 256 ~/Downloads/${dmg?.name ?? "InventoryLedger-mac-arm64.dmg"}`}
          verifyWhere="In Terminal"
        />
      </div>
    </Panel>
  );
}

/**
 * The memorable piece: the release as a tag tied to the file. The button on
 * top, a perforation, then what you are getting: the file, its version, date,
 * size and SHA-256.
 */
function Ticket({ latest, onRetry, file, label, primary, extra, verify, verifyWhere }: {
  latest: Latest; onRetry: () => void; file?: ReleaseFile; label: string; primary: boolean;
  extra?: ReactNode; verify: string; verifyWhere: string;
}) {
  if (latest.state === "loading") {
    return (
      <TicketShell>
        <div role="status" className="flex min-h-[180px] items-center justify-center gap-3 text-sm" style={{ color: "var(--text-secondary)" }}>
          <RefreshCw size={16} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
          Looking up the latest version…
        </div>
      </TicketShell>
    );
  }
  if (latest.state === "unavailable" || !file) {
    const reason = latest.state === "unavailable" ? latest.reason : "this release has no file for this platform";
    return (
      <TicketShell>
        <div role="status" data-testid="downloads-unavailable">
          <div className="flex items-start gap-3">
            <AlertTriangle size={20} className="mt-0.5 shrink-0" style={{ color: "var(--accent-warning-text)" }} aria-hidden="true" />
            <div>
              <p className="font-semibold">Desktop downloads are unavailable right now.</p>
              <p className="mt-1 text-sm" style={{ color: "var(--text-secondary)" }}>
                The download list at {new URL(latestJsonUrl()).host} could not be used: {reason}.
                Try again in a few minutes, or ask the lab manager for the files. The phone app and the web dashboard still work.
              </p>
            </div>
          </div>
          <Button variant="secondary" size="touch" className="mt-4" onClick={onRetry} leftIcon={<RefreshCw size={16} aria-hidden="true" />}>
            Try again
          </Button>
        </div>
      </TicketShell>
    );
  }
  const m = latest.manifest;
  return (
    <TicketShell>
      <a
        href={file.url}
        download
        data-testid={primary ? "primary-download" : "secondary-download"}
        className={cn(
          "flex min-h-[56px] w-full items-center justify-center gap-2.5 rounded-2xl px-5 text-base font-semibold transition-transform",
          "hover:-translate-y-px motion-reduce:hover:translate-y-0",
          "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]",
        )}
        style={primary
          ? { background: "#1D4ED8", color: "#fff", boxShadow: "0 6px 18px rgba(29,78,216,0.35)" }
          : { background: "transparent", color: "var(--text-primary)", border: "1px solid var(--border-card)" }}
      >
        <DownloadIcon size={18} aria-hidden="true" />
        {label}
      </a>
      {extra}

      <div className="relative -mx-5 my-5 sm:-mx-6" aria-hidden="true">
        <div className="border-t-2 border-dashed" style={{ borderColor: "var(--border-card)" }} />
        <span className="absolute -left-3 -top-3 h-6 w-6 rounded-full" style={{ background: "var(--bg-card-solid)", border: "1px solid var(--border-card)" }} />
        <span className="absolute -right-3 -top-3 h-6 w-6 rounded-full" style={{ background: "var(--bg-card-solid)", border: "1px solid var(--border-card)" }} />
      </div>

      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm">
        <dt style={{ color: "var(--text-muted)" }}>File</dt>
        <dd className="break-all font-mono text-[13px]" data-testid="file-name">{file.name}</dd>
        <dt style={{ color: "var(--text-muted)" }}>Version</dt>
        <dd className="font-semibold" data-testid="release-version">{m.version}</dd>
        <dt style={{ color: "var(--text-muted)" }}>Released</dt>
        <dd><time dateTime={m.released_at}>{formatReleaseDate(m.released_at)}</time></dd>
        <dt style={{ color: "var(--text-muted)" }}>Size</dt>
        <dd data-testid="file-size">{formatBytes(file.size)}</dd>
      </dl>
      <Sha256 value={file.sha256} name={file.name} />
      <details className="mt-3 text-sm">
        <summary className="cursor-pointer rounded font-semibold focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--accent)]" style={{ color: "var(--accent-text)" }}>
          How to check the download
        </summary>
        <p className="mt-2" style={{ color: "var(--text-secondary)" }}>{verifyWhere}, run this and compare the result with the SHA-256 above:</p>
        <pre className="mt-2 overflow-x-auto rounded-lg px-3 py-2 font-mono text-[12px]" style={{ background: "var(--bg-hover)", color: "var(--text-primary)" }}>
          <code>{verify}</code>
        </pre>
      </details>
    </TicketShell>
  );
}

function TicketShell({ children }: { children: ReactNode }) {
  return (
    <div
      className="rounded-[20px] p-5 sm:p-6"
      style={{ background: "var(--bg-card-solid)", border: "1px solid var(--border-card)", boxShadow: "var(--shadow-elevation)" }}
    >
      {children}
    </div>
  );
}

function Sha256({ value, name }: { value: string; name: string }) {
  const [copied, setCopied] = useState(false);
  const labelId = useId();
  const grouped = useMemo(() => value.match(/.{1,8}/g)?.join(" ") ?? value, [value]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  };
  return (
    <div className="mt-4">
      <div className="flex items-center justify-between gap-2">
        <span id={labelId} className="text-sm" style={{ color: "var(--text-muted)" }}>SHA-256</span>
        <Button
          variant="ghost"
          size="sm"
          onClick={copy}
          aria-label={copied ? `SHA-256 of ${name} copied` : `Copy the SHA-256 of ${name}`}
          leftIcon={copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
          style={{ color: "var(--text-secondary)", minHeight: 36 }}
        >
          {copied ? "Copied" : "Copy"}
        </Button>
      </div>
      <p
        aria-labelledby={labelId}
        data-testid="file-sha256"
        data-sha256={value}
        className="mt-1 break-all font-mono text-[12.5px] leading-relaxed"
        style={{ color: "var(--text-primary)" }}
      >
        {grouped}
      </p>
      <span className="sr-only" aria-live="polite">{copied ? "Copied" : ""}</span>
    </div>
  );
}

// -- phone ---------------------------------------------------------------------

function PhonePanel({ kind, ledgerUrl }: { kind: "android" | "ios"; ledgerUrl: string }) {
  return (
    <Panel id={kind}>
      <div className="order-2 lg:order-1">
        <h2 className="font-display text-2xl font-bold">{kind === "android" ? "Install on Android" : "Install on iPhone or iPad"}</h2>
        <p className="mt-1 text-sm" style={{ color: "var(--text-muted)" }}>
          The phone app installs from the browser. No app store, nothing to download first.
        </p>
        <PhoneSteps kind={kind} ledgerUrl={ledgerUrl} />
      </div>
      <div className="order-1 lg:order-2">
        <TicketShell>
          <a
            href={ledgerUrl}
            data-testid="primary-download"
            className="flex min-h-[56px] w-full items-center justify-center gap-2.5 rounded-2xl px-5 text-base font-semibold focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]"
            style={{ background: "#1D4ED8", color: "#fff", boxShadow: "0 6px 18px rgba(29,78,216,0.35)" }}
          >
            <Smartphone size={18} aria-hidden="true" />
            Open the phone app
          </a>
          <p className="mt-4 text-sm" style={{ color: "var(--text-secondary)" }}>
            {kind === "android" ? "Open it in Chrome to install it." : "Open it in Safari to add it to your Home Screen."}
          </p>
          <p className="mt-1 break-all font-mono text-[13px]" style={{ color: "var(--text-primary)" }}>{ledgerUrl}</p>
        </TicketShell>
      </div>
    </Panel>
  );
}

function PhoneSteps({ kind, ledgerUrl }: { kind: "android" | "ios"; ledgerUrl: string }) {
  const host = ledgerUrl.replace(/^https?:\/\//, "");
  return kind === "android" ? (
    <Steps>
      <li>Open <strong>Chrome</strong> and go to <FileName>{host}</FileName>.</li>
      <li>Tap <strong>Install</strong> when Chrome offers it, or open the <strong>⋮</strong> menu and tap <strong>Install app</strong>.</li>
      <li>Open <strong>Inventory Ledger</strong> from your home screen. It works offline once installed.</li>
    </Steps>
  ) : (
    <Steps>
      <li>Open <strong>Safari</strong> and go to <FileName>{host}</FileName>. Other browsers on iPhone cannot install it.</li>
      <li>Tap the <strong>Share</strong> button.</li>
      <li>Tap <strong>Add to Home Screen</strong>, then <strong>Add</strong>.</li>
      <li>Open <strong>Inventory Ledger</strong> from your Home Screen. It works offline once added.</li>
    </Steps>
  );
}

/** The phone app for someone on a computer: point a phone camera at the code. */
function PhoneSection({ ledgerUrl }: { ledgerUrl: string }) {
  return (
    <section aria-labelledby="phone-title" className="mt-16">
      <h2 id="phone-title" className="font-display text-2xl font-bold sm:text-3xl">On your phone</h2>
      <p className="mt-2 max-w-[60ch]" style={{ color: "var(--text-secondary)" }}>
        Point your phone&apos;s camera at the code, or open <a className="font-semibold underline underline-offset-2" style={{ color: "var(--accent-text)" }} href={ledgerUrl}>{ledgerUrl}</a> on the phone.
      </p>
      <div className="mt-6 grid gap-6 md:grid-cols-[auto_minmax(0,1fr)_minmax(0,1fr)] md:items-start">
        <div className="mx-auto w-[184px] rounded-2xl bg-white p-3 md:mx-0" style={{ border: "1px solid var(--border-card)" }}>
          <QrCode value={ledgerUrl} />
        </div>
        <div>
          <h3 className="font-semibold">Android</h3>
          <PhoneSteps kind="android" ledgerUrl={ledgerUrl} />
        </div>
        <div>
          <h3 className="font-semibold">iPhone and iPad</h3>
          <PhoneSteps kind="ios" ledgerUrl={ledgerUrl} />
        </div>
      </div>
    </section>
  );
}

function QrCode({ value }: { value: string }) {
  const [path, setPath] = useState<{ d: string; size: number } | null>(null);
  useEffect(() => {
    let cancelled = false;
    // Loaded only when the page is shown; about 20 KB, no dependencies.
    void import("qrcode-generator").then(({ default: qrcode }) => {
      const qr = qrcode(0, "M");
      qr.addData(value);
      qr.make();
      const n = qr.getModuleCount();
      let d = "";
      for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c} ${r}h1v1h-1z`;
      if (!cancelled) setPath({ d, size: n });
    });
    return () => { cancelled = true; };
  }, [value]);
  return (
    <svg
      role="img"
      aria-label={`QR code that opens ${value}`}
      viewBox={path ? `-2 -2 ${path.size + 4} ${path.size + 4}` : "0 0 1 1"}
      className="block h-auto w-full"
      shapeRendering="crispEdges"
      data-testid="ledger-qr"
    >
      <rect x="-2" y="-2" width="100%" height="100%" fill="#fff" />
      {path && <path d={path.d} fill="#000" />}
    </svg>
  );
}

// -- comparison ----------------------------------------------------------------

const COMPARE: { label: string; desktop: string; phone: string; web: string }[] = [
  { label: "Best for", desktop: "A lab computer or scan station", phone: "Scanning on the move", web: "Reviewing and managing inventory" },
  { label: "Where your records live", desktop: "CSV files on the computer, readable in Excel", phone: "On the phone, copied to the cloud when you connect it", web: "The lab's cloud database" },
  { label: "Scanning", desktop: "USB barcode scanners", phone: "The phone's camera", web: "Camera in the browser" },
  { label: "Without internet", desktop: "Works fully", phone: "Works once installed", web: "Needs internet" },
  { label: "Sharing with the lab", desktop: "A shared OneDrive folder, or cloud sync", phone: "Cloud sync", web: "Everyone signed in sees the same data" },
  { label: "Getting it", desktop: "Download above, no administrator rights", phone: "Install from the browser", web: "Sign in, nothing to install" },
];

function Comparison() {
  return (
    <section aria-labelledby="compare-title" className="mt-16">
      <h2 id="compare-title" className="font-display text-2xl font-bold sm:text-3xl">Which one should I use?</h2>
      <p className="mt-2 max-w-[60ch]" style={{ color: "var(--text-secondary)" }}>
        Most people use more than one. All three record to the same ledger.
      </p>
      <div
        className="mt-6 overflow-hidden rounded-[22px]"
        style={{ background: "var(--bg-card-solid)", border: "1px solid var(--border-card)" }}
      >
        <table className="w-full border-collapse text-left text-sm">
          <caption className="sr-only">Desktop program, phone app and web dashboard compared</caption>
          <thead className="hidden md:table-header-group">
            <tr style={{ borderBottom: "1px solid var(--border-card)" }}>
              <td className="w-[22%] px-5 py-4" />
              <th scope="col" className="px-5 py-4 text-base font-semibold">Desktop program</th>
              <th scope="col" className="px-5 py-4 text-base font-semibold">Phone app</th>
              <th scope="col" className="px-5 py-4 text-base font-semibold">Web dashboard</th>
            </tr>
          </thead>
          <tbody>
            {COMPARE.map((row, i) => (
              <tr
                key={row.label}
                className="block md:table-row"
                style={{ borderTop: i === 0 ? undefined : "1px solid var(--border-subtle)" }}
              >
                <th scope="row" className="block px-5 pb-1 pt-4 font-semibold md:table-cell md:py-4 md:align-top" style={{ color: "var(--text-secondary)" }}>
                  {row.label}
                </th>
                <CompareCell head="Desktop program" text={row.desktop} />
                <CompareCell head="Phone app" text={row.phone} />
                <CompareCell head="Web dashboard" text={row.web} last />
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function CompareCell({ head, text, last }: { head: string; text: string; last?: boolean }) {
  return (
    <td className={cn("block px-5 py-1 md:table-cell md:py-4 md:align-top", last && "pb-4")}>
      <span className="font-semibold md:hidden" style={{ color: "var(--text-muted)" }}>{head}: </span>
      {text}
    </td>
  );
}

// -- all files -----------------------------------------------------------------

function AllFiles({ files, version }: { files: ReleaseFile[]; version: string }) {
  const label: Record<string, string> = {
    "windows/zip": "Windows, folder with the program (zip)",
    "windows/portable-exe": "Windows, the program alone (exe)",
    "macos/dmg": "Mac with Apple silicon, disk image",
    "macos/zip": "Mac with Apple silicon, zipped app",
  };
  return (
    <section aria-labelledby="files-title" className="mt-16">
      <h2 id="files-title" className="font-display text-2xl font-bold sm:text-3xl">Every file in version {version}</h2>
      <ul className="mt-6 grid gap-3">
        {files.map((f) => (
          <li
            key={f.name}
            className="grid gap-2 rounded-2xl p-4 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center"
            style={{ background: "var(--bg-card-solid)", border: "1px solid var(--border-card)" }}
          >
            <div className="min-w-0">
              <p className="font-semibold">{label[`${f.platform}/${f.kind}`] ?? f.name}</p>
              <p className="break-all font-mono text-[12px]" style={{ color: "var(--text-secondary)" }}>
                {f.name}, {formatBytes(f.size)}
              </p>
              <p className="break-all font-mono text-[12px]" style={{ color: "var(--text-muted)" }}>SHA-256 {f.sha256}</p>
            </div>
            <a
              href={f.url}
              download
              aria-label={`Download ${f.name}`}
              className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-xl px-4 text-sm font-semibold focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]"
              style={{ border: "1px solid var(--border-card)", color: "var(--accent-text)" }}
            >
              <DownloadIcon size={16} aria-hidden="true" />
              Download
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}

// -- small pieces --------------------------------------------------------------

function Steps({ children }: { children: ReactNode }) {
  return (
    <ol className="dl-steps mt-5 grid gap-4 text-[15px] leading-relaxed" style={{ color: "var(--text-primary)" }}>
      {children}
    </ol>
  );
}

function FileName({ children }: { children: ReactNode }) {
  return (
    <code className="break-all rounded-md px-1.5 py-0.5 font-mono text-[0.86em]" style={{ background: "var(--bg-hover)", color: "var(--text-primary)" }}>
      {children}
    </code>
  );
}

function Notice({ tone, title, children, testId }: { tone: "info" | "warning"; title: string; children: ReactNode; testId?: string }) {
  const color = tone === "warning" ? "var(--accent-warning-text)" : "var(--accent-text)";
  const rgb = tone === "warning" ? "var(--accent-warning-rgb)" : "var(--accent-rgb)";
  const Icon = tone === "warning" ? AlertTriangle : Info;
  return (
    <div
      data-testid={testId}
      className="mt-5 flex gap-3 rounded-2xl p-4 text-sm"
      style={{ background: `rgba(${rgb}, 0.08)`, border: `1px solid rgba(${rgb}, 0.30)` }}
    >
      <Icon size={18} className="mt-0.5 shrink-0" style={{ color }} aria-hidden="true" />
      <div>
        <p className="font-semibold" style={{ color: "var(--text-primary)" }}>{title}</p>
        <p className="mt-1" style={{ color: "var(--text-secondary)" }}>{children}</p>
      </div>
    </div>
  );
}
