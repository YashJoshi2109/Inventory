import { useState, type ReactNode } from "react";
import { ArrowRight, ScanLine } from "lucide-react";
import { Button, Card, Input, ThemeToggle } from "@sear/ui";
import type { RuntimeStory } from "../runtimeStory.ts";

/**
 * Name login, no password (manual section 4).
 *
 * This is accountability, not security: every ledger row carries the name so
 * you know who to ask during reconciliation. In a lab where everyone already
 * has file access, a password would be theatre.
 *
 * Laid out like the cloud app's sign-in: one frosted card over the sapphire
 * mesh, the brand mark on top, the theme toggle in the corner.
 */
export function NameGate({
  onPick, theme, onToggleTheme, story, notice,
}: {
  onPick: (name: string) => void; theme: "light" | "dark"; onToggleTheme: () => void; story: RuntimeStory;
  /** A strip above the card, e.g. a new version waiting to be loaded. */
  notice?: ReactNode;
}) {
  const [name, setName] = useState("");
  return (
    <div className="min-h-dvh flex flex-col">
    {notice}
    <main className="flex-1 flex items-center justify-center px-4 py-10 relative">
      <div className="absolute top-4 right-4">
        <ThemeToggle theme={theme} onToggle={onToggleTheme} className="touch-target" />
      </div>
      <Card elevated className="w-full max-w-md p-6 sm:p-8 space-y-6">
        <div className="flex items-center gap-3">
          <div
            className="w-12 h-12 rounded-2xl flex items-center justify-center shrink-0 animate-glow-pulse"
            style={{ background: "linear-gradient(135deg, var(--accent), #1d4ed8)" }}
            aria-hidden="true"
          >
            <ScanLine size={22} className="text-white" />
          </div>
          <div>
            <p className="text-xs font-medium uppercase tracking-widest" style={{ color: "var(--text-muted)" }}>
              {story.eyebrow}
            </p>
            <h1 className="font-display text-2xl font-extrabold leading-tight" style={{ color: "var(--text-primary)" }}>
              RAID Lab Inventory Ledger
            </h1>
          </div>
        </div>
        <p className="text-sm" style={{ color: "var(--text-secondary)" }}>
          Type your name to begin. Every scan you make is recorded against it.
        </p>
        <form
          className="space-y-4"
          onSubmit={(e) => { e.preventDefault(); if (name.trim()) onPick(name.trim()); }}
        >
          <Input
            id="gate-name"
            label="Your name"
            autoFocus
            autoComplete="name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. Maria"
            style={{ minHeight: 48, fontSize: 16 }}
          />
          <Button
            type="submit"
            size="touch"
            fullWidth
            disabled={!name.trim()}
            rightIcon={<ArrowRight size={16} aria-hidden="true" />}
          >
            Start
          </Button>
        </form>
        <p className="text-xs" data-testid="record-story" style={{ color: "var(--text-muted)" }}>
          {story.record}
        </p>
      </Card>
    </main>
    </div>
  );
}
