// Camera barcode scanner. Loaded lazily from App.jsx so the decoder (ZXing
// compiled to WebAssembly, about 1 MB) only downloads when someone scans.
// iOS Safari has no built-in barcode API, so the decoder ships with the app
// and runs on-device; no image ever leaves the phone.
import { useEffect, useRef, useState } from "react";
import { BarcodeDetector, prepareZXingModule } from "barcode-detector/ponyfill";
import wasmUrl from "zxing-wasm/reader/zxing_reader.wasm?url";
import { cleanBarcode, readScan } from "./lib/barcode.js";

// Serve the decoder from our own build instead of the library's default CDN.
prepareZXingModule({
  overrides: { locateFile: (path, prefix) => (path.endsWith(".wasm") ? wasmUrl : prefix + path) },
});

const SCAN_EVERY_MS = 200;

export default function BarcodeScanner({ onDetected, onClose }) {
  const videoRef = useRef(null);
  const [cameraError, setCameraError] = useState("");
  const [manual, setManual] = useState("");
  // True after the camera reads a QR code that has no product number in it.
  const [noProduct, setNoProduct] = useState(false);

  useEffect(() => {
    let stream = null;
    let timer = null;
    let stopped = false;
    let busy = false;

    const stop = () => {
      stopped = true;
      if (timer) clearInterval(timer);
      if (stream) stream.getTracks().forEach((t) => t.stop());
    };

    (async () => {
      try {
        if (!navigator.mediaDevices?.getUserMedia) throw new Error("This browser can't open the camera here.");
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } },
          audio: false,
        });
        if (stopped) return stop();
        const video = videoRef.current;
        if (!video) return stop();
        video.srcObject = stream;
        await video.play().catch(() => {});

        const detector = new BarcodeDetector({ formats: ["ean_13", "ean_8", "upc_a", "upc_e", "qr_code", "data_matrix"] });
        timer = setInterval(async () => {
          if (busy || stopped || video.readyState < 2) return;
          busy = true;
          try {
            const found = await detector.detect(video);
            const reads = found.map((f) => readScan(f.rawValue, f.format));
            const code = reads.map((r) => r.code).find(Boolean);
            if (code && !stopped) {
              stop();
              onDetected(code);
            } else if (!stopped) {
              // A QR code with no product number: say so and keep scanning.
              setNoProduct(reads.some((r) => r.noProduct));
            }
          } catch {
            // A failed frame is normal (blur, glare). Keep scanning.
          }
          busy = false;
        }, SCAN_EVERY_MS);
      } catch (e) {
        const denied = e?.name === "NotAllowedError" || e?.name === "SecurityError";
        setCameraError(denied ? "Camera access is blocked. Allow it in your browser settings, or type the number below." : (e?.message || "Couldn't open the camera."));
      }
    })();

    return stop;
    // onDetected is intentionally left out: the camera should start once per open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const manualCode = cleanBarcode(manual);
  const overlay = { position: "fixed", inset: 0, background: "rgba(0,0,0,0.9)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 210, padding: 20 };
  const card = { background: "#1d1f16", border: "1px solid #343729", borderRadius: 16, padding: 18, width: "100%", maxWidth: 400 };
  const btn = (primary, disabled) => ({ flex: 1, background: primary ? (disabled ? "#343729" : "#b4cd85") : "#1d1f16", color: primary ? (disabled ? "#8b8c7f" : "#14150f") : "#a3a396", border: primary ? "none" : "1px solid #343729", borderRadius: 8, padding: "10px", fontFamily: "inherit", fontSize: 12, cursor: disabled ? "default" : "pointer", letterSpacing: 1, textTransform: "uppercase" });

  return (
    <div style={overlay} onClick={onClose}>
      <div style={card} onClick={(e) => e.stopPropagation()}>
        <div style={{ fontSize: 10, color: "#b4cd85", letterSpacing: 3, marginBottom: 10 }}>SCAN BARCODE</div>
        {cameraError ? (
          <div style={{ fontSize: 12, color: "#d98b8b", marginBottom: 12, lineHeight: 1.5 }}>{cameraError}</div>
        ) : (
          <div style={{ position: "relative", borderRadius: 10, overflow: "hidden", background: "#000", aspectRatio: "4 / 3", marginBottom: 8 }}>
            <video ref={videoRef} playsInline muted autoPlay style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }} />
            <div style={{ position: "absolute", left: "8%", right: "8%", top: "50%", height: 2, background: "rgba(180,205,133,0.85)" }} />
          </div>
        )}
        {!cameraError && (noProduct
          ? <div style={{ fontSize: 11, color: "#e0b46a", marginBottom: 14, lineHeight: 1.5 }}>That QR code is a web link with no product number in it. Scan the striped barcode instead.</div>
          : <div style={{ fontSize: 11, color: "#8b8c7f", marginBottom: 14 }}>Hold the barcode or QR code on the line. It reads on its own.</div>)}

        <div style={{ fontSize: 10, color: "#8b8c7f", letterSpacing: 2, marginBottom: 4 }}>OR TYPE THE NUMBER</div>
        <input
          type="text" inputMode="numeric" value={manual} placeholder="e.g. 012345678905"
          onChange={(e) => setManual(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && manualCode && onDetected(manualCode)}
          style={{ width: "100%", boxSizing: "border-box", background: "#14150f", border: "1px solid #343729", borderRadius: 6, padding: "10px 12px", fontFamily: "inherit", fontSize: 16, color: "#ecebe2", marginBottom: 14 }}
        />
        <div style={{ display: "flex", gap: 8 }}>
          <button onClick={onClose} style={btn(false)}>Cancel</button>
          <button onClick={() => manualCode && onDetected(manualCode)} disabled={!manualCode} style={btn(true, !manualCode)}>Look up</button>
        </div>
      </div>
    </div>
  );
}
