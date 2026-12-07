import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import toast from "react-hot-toast";
import { FileUp, Radio, RadioTower, Save, Unplug, Plus, Trash2, KeyRound } from "lucide-react";
import { Badge, Button, Card, Input, Page, PageHeader, SectionTitle, TBody, TD, TH, THead, TR, Table } from "@sear/ui";
import type { LedgerService, RfidImportPreview } from "../../service/ledgerService.ts";
import type { MovementSummary, ReaderStatus, RfidSettings, RfidTuning } from "../../service/types.ts";
import { AdminPinField, FormError, errorText } from "./AdminPin.tsx";

/** How often the live picture is re-read while this view is open (desktop only; no request leaves the computer). */
const LIVE_POLL_MS = 1000;
/** Tags named on a zone tile before "and N more". */
const TILE_TAGS = 4;

/** The tuning fields, in the order the RFID instructions give them, with what each means. */
const TUNING_FIELDS: { key: keyof RfidTuning; label: string; hint: string; step: string }[] = [
  { key: "w1", label: "w1 (read count weight)", hint: "C = w1·RC + w2·(RSSI + 90)", step: "0.01" },
  { key: "w2", label: "w2 (RSSI weight)", hint: "Book default 1.5", step: "0.01" },
  { key: "windowSeconds", label: "Window (s)", hint: "Reads are grouped per tag and antenna", step: "0.5" },
  { key: "hysteresisWindows", label: "Windows to confirm a move (N)", hint: "Consecutive windows a new zone must win", step: "1" },
  { key: "hysteresisMargin", label: "Margin", hint: "0.15 = must beat the current zone by 15%", step: "0.01" },
  { key: "lostAfterSeconds", label: "Lost after (s)", hint: "Silence before a tag is reported lost", step: "1" },
  { key: "minConfidencePoints", label: "Noise floor (points)", hint: "Weaker windows make no claim", step: "1" },
];

/**
 * Where the RFID tags are and how they have moved: the reader's state first
 * (READER OFFLINE whenever nothing is delivering — never a view that looks
 * alive when it is not), then the zones as the ledger's observations place
 * the tags, recent moves and lost tags, the live window on the desktop, the
 * handheld import, and the admin settings.
 *
 * The zone picture is read from the ledger, not from the reader's memory, so
 * every device shows the same thing once it has synced.
 */
export function MovementPanel({ service, version, switcher, onChanged }: {
  service: LedgerService;
  version: number;
  switcher: ReactNode;
  onChanged: () => void;
}) {
  const [movement, setMovement] = useState<MovementSummary | null>(null);
  const [reader, setReader] = useState<ReaderStatus | null>(null);
  const [settings, setSettings] = useState<RfidSettings | null>(null);
  const live = service.hasLiveReader();

  useEffect(() => { void service.getMovement().then(setMovement); }, [service, version]);
  useEffect(() => { void service.rfidSettings().then(setSettings); }, [service, version]);
  useEffect(() => {
    if (!live) return;
    let stopped = false;
    const read = async () => {
      const s = await service.readerStatus().catch(() => null);
      if (!stopped) setReader(s);
    };
    void read();
    const t = setInterval(() => void read(), LIVE_POLL_MS);
    return () => { stopped = true; clearInterval(t); };
  }, [service, live]);

  const zones = useMemo(() => {
    const codes = new Set<string>(Object.values(settings?.antennaMap ?? {}).map((z) => z.toUpperCase()));
    for (const z of Object.keys(movement?.byZone ?? {})) codes.add(z);
    return [...codes].sort();
  }, [settings, movement]);
  const describe = useMemo(() => new Map((movement?.tags ?? []).map((t) => [t.epc, t])), [movement]);

  return (
    <Page>
      <PageHeader
        eyebrow="RFID"
        title="Movement"
        subtitle="Where each tag was last observed, from the observation rows in the ledger. A move is written only after the new zone holds."
      />
      {switcher}

      <ReaderBanner live={live} reader={reader} />

      <section aria-labelledby="zones-title" className="space-y-3">
        <h2 id="zones-title" className="font-display text-lg font-bold" style={{ color: "var(--text-primary)" }}>Zones</h2>
        {zones.length === 0 ? (
          <p className="text-sm" style={{ color: "var(--text-secondary)" }}>No antenna is mapped to a zone yet. Map them under RFID settings below.</p>
        ) : (
          <ul className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-4 gap-3" aria-label="tags present per zone">
            {zones.map((z) => {
              const here = (movement?.tags ?? []).filter((t) => t.zone.toUpperCase() === z);
              const mapped = !z.startsWith("ANTENNA-");
              return (
                <li key={z} className="glass rounded-2xl p-4 flex flex-col gap-2 min-h-[132px]" data-zone={z}>
                  <div className="flex items-baseline justify-between gap-2">
                    <p className="text-sm font-semibold leading-tight" style={{ color: "var(--text-primary)" }}>
                      {service.labelFor(z)}
                    </p>
                    <p className="font-display text-3xl font-bold tabular-nums" style={{ color: here.length ? "var(--accent-text)" : "var(--text-muted)" }}
                       aria-label={`${here.length} tag${here.length === 1 ? "" : "s"}`}>
                      {here.length}
                    </p>
                  </div>
                  <p className="text-[11px] font-mono" style={{ color: mapped ? "var(--text-muted)" : "var(--accent-warning-text)" }}>
                    {mapped ? z : `${z}: an antenna no one mapped`}
                  </p>
                  <ul className="text-xs space-y-0.5" style={{ color: "var(--text-secondary)" }}>
                    {here.slice(0, TILE_TAGS).map((t) => (
                      <li key={t.epc} className="truncate">{t.description || <span className="font-mono">{t.epc}</span>}</li>
                    ))}
                    {here.length > TILE_TAGS && <li>and {here.length - TILE_TAGS} more</li>}
                  </ul>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <div className="grid grid-cols-1 xl:grid-cols-2 gap-4 items-start">
        <Card className="p-4 sm:p-5 space-y-3">
          <SectionTitle>Recent moves</SectionTitle>
          {!movement?.recentMoves.length ? (
            <p className="text-sm" style={{ color: "var(--text-secondary)" }}>No move recorded yet.</p>
          ) : (
            <ol className="space-y-2" data-testid="recent-moves">
              {movement.recentMoves.map((m) => (
                <li key={m.event_id} className="text-sm flex flex-wrap items-baseline justify-between gap-2">
                  <span style={{ color: "var(--text-primary)" }}>
                    {describe.get(m.value)?.description || <span className="font-mono">{m.value}</span>} moved to <strong>{service.labelFor(m.location_context)}</strong>
                  </span>
                  <span className="font-mono text-xs" style={{ color: "var(--text-muted)" }}>
                    {m.datetime_utc.replace("T", " ").replace("Z", "")}{m.user ? `, ${m.user}` : ""}
                  </span>
                </li>
              ))}
            </ol>
          )}
        </Card>
        <Card className="p-4 sm:p-5 space-y-3">
          <SectionTitle>Lost tags</SectionTitle>
          {!movement?.lost.length ? (
            <p className="text-sm" style={{ color: "var(--text-secondary)" }}>No tag has gone silent.</p>
          ) : (
            <ul className="space-y-2">
              {movement.lost.map((t) => (
                <li key={t.epc} className="text-sm flex flex-wrap items-baseline justify-between gap-2">
                  <span style={{ color: "var(--text-primary)" }}>{t.description || <span className="font-mono">{t.epc}</span>}</span>
                  <span className="font-mono text-xs" style={{ color: "var(--text-muted)" }}>
                    last heard on antenna {t.antenna || "?"} of {t.readerId || "?"}
                  </span>
                </li>
              ))}
            </ul>
          )}
          <p className="text-xs" style={{ color: "var(--text-muted)" }}>
            {movement ? `${movement.observations} observation row${movement.observations === 1 ? "" : "s"} in the ledger.` : ""}
          </p>
        </Card>
      </div>

      {live && reader && <LiveTags reader={reader} labelFor={(z) => service.labelFor(z)} describe={(epc) => describe.get(epc)?.description ?? ""} />}

      <ImportCard service={service} zones={Object.keys(service.config.locations)} onChanged={onChanged} />

      {settings && service.adminPossibleHere() && <SettingsCard service={service} settings={settings} reader={reader} onSaved={(s) => { setSettings(s); onChanged(); }} />}
    </Page>
  );
}

function ReaderBanner({ live, reader }: { live: boolean; reader: ReaderStatus | null }) {
  const on = Boolean(reader?.live);
  return (
    <div role="status" aria-live="polite" data-testid="reader-banner" data-live={on ? "true" : "false"}
         className="rounded-2xl p-4 flex flex-wrap items-start gap-3"
         style={{
           background: on ? "rgba(var(--accent-success-rgb), 0.10)" : "rgba(var(--accent-danger-rgb), 0.10)",
           border: `1px solid ${on ? "rgba(var(--accent-success-rgb), 0.4)" : "rgba(var(--accent-danger-rgb), 0.45)"}`,
         }}>
      {on ? <RadioTower size={22} aria-hidden="true" style={{ color: "var(--accent-success-text)" }} />
        : <Unplug size={22} aria-hidden="true" style={{ color: "var(--accent-danger-text)" }} />}
      <div className="min-w-0 flex-1 space-y-1">
        <p className="font-display text-lg font-bold" style={{ color: on ? "var(--accent-success-text)" : "var(--accent-danger-text)" }}>
          {on ? "Reader live" : "READER OFFLINE"}
        </p>
        {!live ? (
          <p className="text-sm" style={{ color: "var(--text-primary)" }}>
            This device has no live reader input. Import a handheld export below; the desktop program takes live reads.
          </p>
        ) : !reader ? (
          <p className="text-sm" style={{ color: "var(--text-primary)" }}>The desktop program is not answering, so nothing here is live.</p>
        ) : (
          <>
            <ul className="text-sm space-y-0.5" style={{ color: "var(--text-primary)" }}>
              {reader.sources.map((s) => (
                <li key={s.kind}>
                  <strong>{s.kind === "push" ? "Handheld push" : "Fixed reader (LLRP)"}</strong>{s.id ? ` ${s.id}` : ""}: {s.state === "off" ? "off" : s.state}
                  {s.reason ? ` (${s.reason})` : ""}{s.lastReadUtc ? `, last input ${s.lastReadUtc.replace("T", " ").replace("Z", " UTC")}` : ""}
                </li>
              ))}
            </ul>
            <p className="text-xs" style={{ color: "var(--text-secondary)" }}>
              {reader.readsLastMinute} reads in the last minute, {reader.tagsPresent} tag{reader.tagsPresent === 1 ? "" : "s"} present, {reader.windowsClosed} windows closed
              {reader.pending ? `, ${reader.pending} rows waiting to be written` : ""}
              {reader.refused ? `, ${reader.refused} refused at the endpoint` : ""}.
              {reader.unmappedAntennas.length ? ` Unmapped antennas: ${reader.unmappedAntennas.join(", ")}.` : ""}
            </p>
          </>
        )}
      </div>
    </div>
  );
}

function LiveTags({ reader, labelFor, describe }: { reader: ReaderStatus; labelFor: (z: string) => string; describe: (epc: string) => string }) {
  return (
    <section aria-labelledby="live-title" className="space-y-3">
      <h2 id="live-title" className="font-display text-lg font-bold" style={{ color: "var(--text-primary)" }}>
        The reader's current window
      </h2>
      <p className="text-sm" style={{ color: "var(--text-secondary)" }}>
        Held in memory only, never written: what the engine would decide next. A tag between zones shows its challenger and how many windows it has held.
      </p>
      {reader.tags.length === 0 ? (
        <p className="text-sm" style={{ color: "var(--text-secondary)" }}>No tag heard since the program started.</p>
      ) : (
        <Table stack caption="Tags in the reader's window">
          <THead><TH>Tag</TH><TH>Zone</TH><TH>Challenger</TH><TH>Best antenna</TH><TH>Reads</TH><TH>RSSI</TH><TH>C</TH></THead>
          <TBody>
            {reader.tags.map((t) => {
              const best = t.antennas[0];
              return (
                <TR key={t.epc}>
                  <TD label="Tag"><span className="font-mono text-xs">{t.epc}</span>{describe(t.epc) ? <span className="block text-xs" style={{ color: "var(--text-secondary)" }}>{describe(t.epc)}</span> : null}</TD>
                  <TD label="Zone">{t.zone ? labelFor(t.zone) : <Badge variant="warning">not present</Badge>}</TD>
                  <TD label="Challenger">{t.candidate ? `${labelFor(t.candidate)} (${t.candidateWindows})` : "—"}</TD>
                  <TD label="Best antenna" mono>{best?.label ?? t.lastLabel}</TD>
                  <TD label="Reads" mono>{best?.readCount ?? 0}</TD>
                  <TD label="RSSI" mono>{best ? `${best.avgRssiDbm.toFixed(1)} dBm` : "—"}</TD>
                  <TD label="C" mono>{best ? best.points.toFixed(1) : "—"}</TD>
                </TR>
              );
            })}
          </TBody>
        </Table>
      )}
    </section>
  );
}

function ImportCard({ service, zones, onChanged }: { service: LedgerService; zones: string[]; onChanged: () => void }) {
  const [text, setText] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [zone, setZone] = useState("");
  const [readerId, setReaderId] = useState("");
  const [preview, setPreview] = useState<RfidImportPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (text === null) { setPreview(null); return; }
    let stale = false;
    void service.previewRfidImport(text, { zone, readerId }).then((p) => { if (!stale) setPreview(p); });
    return () => { stale = true; };
  }, [service, text, zone, readerId]);

  async function pick(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    setError(null);
    if (!file) return;
    setName(file.name);
    setText(await file.text());
  }

  async function commit() {
    if (text === null) return;
    setBusy(true); setError(null);
    try {
      const r = await service.importRfidBatch(text, { zone, readerId });
      toast.success(`Imported ${r.written} observation${r.written === 1 ? "" : "s"} from ${name}.`);
      setText(null); setName("");
      if (fileRef.current) fileRef.current.value = "";
      onChanged();
    } catch (err) { setError(errorText(err)); } finally { setBusy(false); }
  }

  const plan = preview?.plan;
  return (
    <Card className="p-4 sm:p-5 space-y-4">
      <SectionTitle>Import a handheld export</SectionTitle>
      <p className="text-sm" style={{ color: "var(--text-secondary)" }}>
        A Zebra MC3300R summary or an Impinj ItemTest CSV. The rows are attributed to you; every raw read is kept on this device and never synced.
      </p>
      <div className="flex flex-wrap items-end gap-3">
        <input id="rfid-file" ref={fileRef} type="file" accept=".csv,text/csv,text/plain" onChange={pick} className="sr-only" aria-label="handheld export file" />
        <label htmlFor="rfid-file" className="ui-focus inline-flex items-center gap-2 px-5 rounded-xl text-sm font-semibold cursor-pointer"
               style={{ minHeight: 44, background: "var(--bg-card)", border: "1px solid var(--border-card)", color: "var(--text-secondary)" }}>
          <FileUp size={16} aria-hidden="true" /> {name ? `Chosen: ${name}` : "Choose a file"}
        </label>
        <div className="flex flex-col gap-1.5 min-w-[220px]">
          <label htmlFor="rfid-zone" className="text-[13px] font-semibold" style={{ color: "var(--text-secondary)" }}>Where you scanned</label>
          <select id="rfid-zone" value={zone} onChange={(e) => setZone(e.target.value)} className="ui-focus rounded-xl px-3 text-sm"
                  style={{ minHeight: 44, background: "var(--bg-input)", border: "1px solid var(--border-subtle)", color: "var(--text-primary)" }}>
            <option value="">By antenna (ItemTest only)</option>
            {zones.map((z) => <option key={z} value={z}>{service.labelFor(z)}</option>)}
          </select>
        </div>
        <div className="min-w-[200px]">
          <Input id="rfid-reader" label="Handheld id (optional)" value={readerId} onChange={(e) => setReaderId(e.target.value)} placeholder="zebra-mc3300r-02" />
        </div>
      </div>
      {preview && (
        <div className="space-y-2 text-sm" data-testid="rfid-import-preview">
          {plan ? (
            <p style={{ color: "var(--text-primary)" }}>
              {preview.format === "zebra" ? "Zebra summary" : "ItemTest export"}: {plan.rawReads} reads of {plan.tags} tag{plan.tags === 1 ? "" : "s"} become{" "}
              <strong>{plan.observations.length} observation{plan.observations.length === 1 ? "" : "s"}</strong>
              {plan.moves ? `, including ${plan.moves} move${plan.moves === 1 ? "" : "s"}` : ""}.
              {plan.unmappedAntennas.length ? ` Antennas ${plan.unmappedAntennas.join(", ")} are not mapped to a zone.` : ""}
            </p>
          ) : <FormError message={preview.error} />}
          {preview.problems.length > 0 && (
            <details open={preview.problems.length <= 5}>
              <summary className="ui-focus cursor-pointer font-semibold" style={{ color: "var(--accent-warning-text)", minHeight: 44 }}>
                {preview.problems.length} line{preview.problems.length === 1 ? "" : "s"} skipped
              </summary>
              <ul className="mt-1 space-y-0.5 font-mono text-xs" style={{ color: "var(--text-secondary)" }}>
                {preview.problems.slice(0, 50).map((p, i) => <li key={i}>{p.line ? `line ${p.line}: ` : ""}{p.message}</li>)}
              </ul>
            </details>
          )}
        </div>
      )}
      <FormError message={error} />
      <Button size="touch" onClick={() => void commit()} disabled={!plan || busy} loading={busy} leftIcon={<Radio size={16} aria-hidden="true" />}>
        {plan ? `Import ${plan.observations.length} observation${plan.observations.length === 1 ? "" : "s"}` : "Import observations"}
      </Button>
    </Card>
  );
}

function SettingsCard({ service, settings, reader, onSaved }: {
  service: LedgerService;
  settings: RfidSettings;
  reader: ReaderStatus | null;
  onSaved: (s: RfidSettings) => void;
}) {
  const [rows, setRows] = useState<[string, string][]>(() => Object.entries(settings.antennaMap));
  const [tuning, setTuning] = useState<Record<keyof RfidTuning, string>>(
    () => Object.fromEntries(Object.entries(settings.tuning).map(([k, v]) => [k, String(v)])) as Record<keyof RfidTuning, string>,
  );
  const [pin, setPin] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [llrpHost, setLlrpHost] = useState(reader?.llrp.host ?? "");
  const [key, setKey] = useState<string | null>(null);
  const places = Object.keys(service.config.locations);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null);
    try {
      const next: RfidSettings = {
        antennaMap: Object.fromEntries(rows.filter(([k, z]) => k.trim() && z)),
        tuning: Object.fromEntries(Object.entries(tuning).map(([k, v]) => [k, Number(v)])) as unknown as RfidTuning,
      };
      onSaved(await service.saveRfidSettings(next, pin));
      toast.success("RFID settings saved and recorded in the ledger.");
    } catch (err) { setError(errorText(err)); } finally { setBusy(false); }
  }

  async function source(change: { pushEnabled?: boolean; llrpHost?: string }) {
    setError(null);
    try {
      await service.configureReader(change, pin);
      toast.success("Reader input changed.");
    } catch (err) { setError(errorText(err)); }
  }

  async function reveal() {
    setError(null);
    try { setKey(await service.readerPushKey(pin)); } catch (err) { setError(errorText(err)); }
  }

  return (
    // Admin-only and rarely changed, so it stays folded until asked for.
    <details className="glass rounded-2xl" data-testid="rfid-settings">
      <summary className="ui-focus cursor-pointer rounded-2xl px-4 sm:px-5 py-3 font-display font-bold"
               style={{ minHeight: 44, color: "var(--text-primary)" }}>
        RFID settings: antennas, movement detection and live input
      </summary>
      <div className="px-4 sm:px-5 pb-5 space-y-4">
      <p className="text-sm" style={{ color: "var(--text-secondary)" }}>
        Which zone each antenna watches, and how movement is decided. Admin only; every change is written to the ledger.
      </p>
      <form onSubmit={save} className="space-y-4">
        <fieldset className="space-y-2">
          <legend className="text-[13px] font-semibold" style={{ color: "var(--text-secondary)" }}>Antennas</legend>
          {rows.map(([k, z], i) => (
            <div key={i} className="flex flex-wrap items-end gap-2">
              <div className="w-40">
                <Input id={`antenna-key-${i}`} label={`Antenna ${i + 1}`} value={k} placeholder="3 or reader/3"
                       onChange={(e) => setRows(rows.map((r, j) => (j === i ? [e.target.value, r[1]] : r)))} />
              </div>
              <div className="flex flex-col gap-1.5 flex-1 min-w-[180px] max-w-sm">
                <label htmlFor={`antenna-zone-${i}`} className="text-[13px] font-semibold" style={{ color: "var(--text-secondary)" }}>Zone for antenna {i + 1}</label>
                <select id={`antenna-zone-${i}`} value={z} onChange={(e) => setRows(rows.map((r, j) => (j === i ? [r[0], e.target.value] : r)))}
                        className="ui-focus rounded-xl px-3 text-sm"
                        style={{ minHeight: 44, background: "var(--bg-input)", border: "1px solid var(--border-subtle)", color: "var(--text-primary)" }}>
                  <option value="">pick a place…</option>
                  {places.map((p) => <option key={p} value={p}>{service.labelFor(p)}</option>)}
                </select>
              </div>
              <Button type="button" size="touch" variant="ghost" aria-label={`Remove antenna ${i + 1}`}
                      onClick={() => setRows(rows.filter((_, j) => j !== i))}>
                <Trash2 size={16} aria-hidden="true" />
              </Button>
            </div>
          ))}
          <Button type="button" size="touch" variant="secondary" leftIcon={<Plus size={16} aria-hidden="true" />}
                  onClick={() => setRows([...rows, ["", ""]])}>
            Add an antenna
          </Button>
        </fieldset>
        <fieldset className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3">
          <legend className="text-[13px] font-semibold mb-2" style={{ color: "var(--text-secondary)" }}>Movement detection</legend>
          {TUNING_FIELDS.map((f) => (
            <Input key={f.key} id={`tuning-${f.key}`} label={f.label} hint={f.hint} type="number" step={f.step} inputMode="decimal"
                   value={tuning[f.key]} onChange={(e) => setTuning({ ...tuning, [f.key]: e.target.value })} />
          ))}
        </fieldset>
        <FormError message={error} />
        <div className="max-w-xs"><AdminPinField id="rfid-pin" value={pin} onChange={setPin} /></div>
        <Button type="submit" size="touch" disabled={!pin || busy} loading={busy} leftIcon={<Save size={16} aria-hidden="true" />}>
          Save RFID settings
        </Button>
      </form>

      {reader && (
        <div className="space-y-3 pt-3" style={{ borderTop: "1px solid var(--border-subtle)" }}>
          <p className="text-sm font-semibold" style={{ color: "var(--text-primary)" }}>Live input on this computer</p>
          <div className="flex flex-wrap items-end gap-2">
            <Button type="button" size="touch" variant="secondary" disabled={!pin}
                    onClick={() => void source({ pushEnabled: !reader.push.enabled })}>
              {reader.push.enabled ? "Turn off the handheld endpoint" : "Turn on the handheld endpoint"}
            </Button>
            <Button type="button" size="touch" variant="secondary" disabled={!pin} onClick={() => void reveal()}
                    leftIcon={<KeyRound size={16} aria-hidden="true" />}>
              Show the bridge key
            </Button>
          </div>
          <p className="text-xs" style={{ color: "var(--text-muted)" }}>
            Bridges post to <span className="font-mono">{reader.push.url}</span> with the header <span className="font-mono">X-Scanner-Key</span>. Only programs on this computer can reach it.
          </p>
          {key && <p className="text-xs font-mono break-all" data-testid="push-key" style={{ color: "var(--text-primary)" }}>{key}</p>}
          <div className="flex flex-wrap items-end gap-2">
            <div className="min-w-[220px]">
              <Input id="llrp-host" label="Fixed reader address (LLRP)" placeholder="192.168.1.40, blank for none"
                     value={llrpHost} onChange={(e) => setLlrpHost(e.target.value)} />
            </div>
            <Button type="button" size="touch" variant="secondary" disabled={!pin} onClick={() => void source({ llrpHost })}>
              Connect to this reader
            </Button>
          </div>
        </div>
      )}
      </div>
    </details>
  );
}
