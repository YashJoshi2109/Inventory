/**
 * Camera barcode decoding for phones: the cloud app's ZXing path
 * (frontend/src/hooks/useScanner.ts), trimmed to what a scan station needs.
 *
 * Pixels in, a string out. The string goes to LedgerService.scan exactly as a
 * typed or wedge scan does, so the camera decides nothing about what a code
 * means. ZXing is loaded on first use, and only in the phone build
 * (__LEDGER_PWA__): the host's offline bundle never contains it.
 *
 * Kept from the cloud hook, each for a reason found there: a 250 ms decode
 * interval (100 ms pinned phone CPUs), a cooldown so one label is one scan, a
 * generation counter so a stop during start-up cannot leak a camera stream,
 * the rear camera by facingMode, and releasing the camera when the tab hides.
 */
import { useCallback, useEffect, useRef, useState } from "react";

export type CameraState = "idle" | "starting" | "scanning" | "error";

interface Controls { stop(): void }

const COOLDOWN_MS = 1500;

export function useCameraScanner(onScan: (value: string) => void) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const controlsRef = useRef<Controls | null>(null);
  const generationRef = useRef(0);
  const lastRef = useRef({ value: "", at: 0 });
  const onScanRef = useRef(onScan);
  onScanRef.current = onScan;
  const [state, setState] = useState<CameraState>("idle");
  const [error, setError] = useState<string | null>(null);

  const stop = useCallback(() => {
    generationRef.current++;
    controlsRef.current?.stop();
    controlsRef.current = null;
    setState("idle");
  }, []);

  const start = useCallback(async () => {
    if (!__LEDGER_PWA__) return;
    if (!videoRef.current || controlsRef.current) return;
    const generation = ++generationRef.current;
    setState("starting");
    setError(null);
    try {
      const [{ BrowserMultiFormatReader }, { BarcodeFormat, DecodeHintType }] = await Promise.all([
        import("@zxing/browser"), import("@zxing/library"),
      ]);
      const hints = new Map();
      hints.set(DecodeHintType.POSSIBLE_FORMATS, [
        BarcodeFormat.QR_CODE, BarcodeFormat.CODE_128, BarcodeFormat.DATA_MATRIX,
        BarcodeFormat.EAN_13, BarcodeFormat.EAN_8, BarcodeFormat.UPC_A, BarcodeFormat.UPC_E,
      ]);
      const reader = new BrowserMultiFormatReader(hints, {
        delayBetweenScanAttempts: 250, delayBetweenScanSuccess: COOLDOWN_MS,
      });
      const controls = await reader.decodeFromConstraints(
        { video: { facingMode: "environment", width: { ideal: 1280 }, height: { ideal: 720 } } },
        videoRef.current,
        (result) => {
          if (!result) return;          // no code in this frame: normal
          const value = result.getText();
          const now = Date.now();
          if (value === lastRef.current.value && now - lastRef.current.at < COOLDOWN_MS) return;
          lastRef.current = { value, at: now };
          onScanRef.current(value);
        },
      );
      if (generation !== generationRef.current) { controls.stop(); return; }
      controlsRef.current = controls;
      setState("scanning");
    } catch (e) {
      if (generation !== generationRef.current) return;
      setError(e instanceof Error ? `${e.name === "NotAllowedError" ? "Camera permission was refused. " : ""}${e.message}` : "camera unavailable");
      setState("error");
    }
  }, []);

  useEffect(() => {
    const onVisibility = () => { if (document.visibilityState === "hidden") stop(); };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      generationRef.current++;
      controlsRef.current?.stop();
      controlsRef.current = null;
    };
  }, [stop]);

  return { videoRef, state, error, start, stop };
}
