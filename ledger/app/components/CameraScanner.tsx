import { Camera, CameraOff, Loader2 } from "lucide-react";
import { Button } from "@sear/ui";
import { useCameraScanner } from "../camera.ts";

/**
 * The phone's camera as a scanner. A decoded code is handed to `onScan`, the
 * same path a typed or wedge scan takes. Phone build only (__LEDGER_PWA__).
 */
export function CameraScanner({ onScan }: { onScan: (value: string) => void }) {
  const { videoRef, state, error, start, stop } = useCameraScanner(onScan);
  const live = state === "scanning" || state === "starting";
  return (
    <div className="space-y-3">
      <div
        className="relative overflow-hidden rounded-2xl"
        style={{
          aspectRatio: "4 / 3",
          maxHeight: "50dvh",
          background: "#020617",
          border: "1px solid var(--border-card)",
          display: live ? "block" : "none",
        }}
      >
        <video ref={videoRef} muted playsInline aria-label="camera viewfinder"
               className="absolute inset-0 w-full h-full object-cover" />
        <div aria-hidden="true" className="absolute inset-x-8 top-1/2 -translate-y-1/2 h-24 rounded-xl"
             style={{ border: "2px solid rgba(255,255,255,0.8)", boxShadow: "0 0 0 9999px rgba(2,6,23,0.35)" }} />
        {state === "starting" && (
          <p className="absolute inset-0 flex items-center justify-center gap-2 text-sm text-white">
            <Loader2 size={16} className="animate-spin" aria-hidden="true" /> Opening the camera…
          </p>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {live ? (
          <Button type="button" size="touch" variant="secondary" onClick={stop}
                  leftIcon={<CameraOff size={16} aria-hidden="true" />}>
            Stop camera
          </Button>
        ) : (
          <Button type="button" size="touch" variant="secondary" onClick={() => void start()}
                  leftIcon={<Camera size={16} aria-hidden="true" />}>
            Scan with camera
          </Button>
        )}
        {state === "scanning" && (
          <span className="text-xs" style={{ color: "var(--text-secondary)" }}>
            Hold a label inside the box. Each code is logged once.
          </span>
        )}
      </div>
      {error && (
        <p role="alert" className="text-sm" style={{ color: "var(--accent-danger-text)" }}>{error}</p>
      )}
    </div>
  );
}
