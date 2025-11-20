"use client";

import React, { useEffect, useRef, useState } from "react";

type EnqueueResponse = {
  success: boolean;
  jobId?: string;
  imageCount?: number;
  message?: string;
};

type ProcessResponse = {
  success: boolean;
  processed?: boolean;
  jobId?: string;
  status?: string;
  combinedOcrText?: string;
  structured?: any;
  message?: string;
};

type CapturedImage = {
  id: string;
  url: string;
  blob: Blob;
};

type InventoryItem = {
  id: string;
  name: string | null;
  strength: string | null;
  quantity: string | null;
  batch_number: string | null;
  manufacturing_date: string | null;
  expiry_date: string | null;
  mrp_amount: number | null;
  mrp_currency: string | null;
};

export default function MedscanTestPage() {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);

  const [cameraError, setCameraError] = useState<string | null>(null);
  const [capturedImages, setCapturedImages] = useState<CapturedImage[]>([]);
  const [isCapturing, setIsCapturing] = useState(false);
  const [enqueueLoading, setEnqueueLoading] = useState(false);
  const [enqueueResult, setEnqueueResult] = useState<EnqueueResponse | null>(
    null
  );
  const [processResult, setProcessResult] = useState<ProcessResponse | null>(
    null
  );
  const [pharmacyId, setPharmacyId] = useState<string>("");

  const [inventory, setInventory] = useState<InventoryItem[]>([]);

  // background worker flag so we don't start multiple loops
  const processingLoopRef = useRef<boolean>(false);

  // Higher-quality camera constraints
  const cameraConstraints: MediaStreamConstraints = {
    video: {
      facingMode: { ideal: "environment" },
      width: { ideal: 1920, min: 1280 },
      height: { ideal: 1080, min: 720 },
    },
    audio: false,
  };

  async function openCamera(preferBack: boolean): Promise<MediaStream> {
  
  if (
    typeof navigator === "undefined" ||
    !navigator.mediaDevices ||
    !navigator.mediaDevices.getUserMedia
  ) {
    throw new Error(
      "Camera is not available. Please open this page over HTTPS (or localhost) and allow camera permission."
    );
  }

  // Try back camera first
  if (preferBack) {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { exact: "environment" },
          width: { ideal: 1920, min: 1280 },
          height: { ideal: 1080, min: 720 },
        },
        audio: false,
      });
      return stream;
    } catch (err) {
      console.warn("Back camera (exact) not available, fallback...", err);
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: "environment" },
          width: { ideal: 1920, min: 1280 },
          height: { ideal: 1080, min: 720 },
        },
        audio: false,
      });
      return stream;
    } catch (err) {
      console.warn("Back camera (ideal) failed, fallback to any camera...", err);
    }
  }

  // Final fallback
  const fallbackStream = await navigator.mediaDevices.getUserMedia({
    video: true,
    audio: false,
  });
  return fallbackStream;
}



  // ================== CAMERA SETUP ==================

 useEffect(() => {
  async function startCamera() {
    try {
      setCameraError(null);
      const stream = await openCamera(true);
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        videoRef.current.setAttribute("playsinline", "true");
        await videoRef.current.play();
      }
      streamRef.current = stream;
    } catch (err: any) {
      console.error("Camera error:", err);
      setCameraError(
        err?.message ??
          "Could not access camera. Use HTTPS / localhost and allow camera permission."
      );
    }
  }

  startCamera();

  return () => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
    }
  };
}, []);


  async function recaptureCamera() {
  if (streamRef.current) {
    streamRef.current.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
  }
  if (videoRef.current) {
    videoRef.current.srcObject = null;
  }

  capturedImages.forEach((img) => URL.revokeObjectURL(img.url));
  setCapturedImages([]);
  setEnqueueResult(null);
  setProcessResult(null);
  setCameraError(null);

  try {
    const stream = await openCamera(true); // again prefer back camera
    if (videoRef.current) {
      videoRef.current.srcObject = stream;
      videoRef.current.setAttribute("playsinline", "true");
      await videoRef.current.play();
    }
    streamRef.current = stream;
  } catch (err: any) {
    console.error("Camera error (reopen):", err);
    setCameraError(
      err?.message ??
        "Could not access camera. Check permissions or use HTTPS / localhost."
    );
  }
}


  // ================== CAPTURE FRAME ==================

  async function handleCapture() {
    if (!videoRef.current) return;
    if (capturedImages.length >= 4) {
      alert("Maximum 4 images allowed per medicine.");
      return;
    }

    setIsCapturing(true);
    try {
      const video = videoRef.current;
      const canvas = document.createElement("canvas");

      const width = video.videoWidth || 1920;
      const height = video.videoHeight || 1080;
      canvas.width = width;
      canvas.height = height;

      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("Could not get canvas context");

      ctx.drawImage(video, 0, 0, width, height);

      const blob: Blob = await new Promise((resolve, reject) => {
        canvas.toBlob(
          (b) => {
            if (b) resolve(b);
            else reject(new Error("Failed to capture image blob"));
          },
          "image/jpeg",
          1.0
        );
      });

      const url = URL.createObjectURL(blob);
      const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;

      setCapturedImages((prev) => [...prev, { id, url, blob }]);
    } catch (err) {
      console.error("Capture error:", err);
      alert("Failed to capture image. Please try again.");
    } finally {
      setIsCapturing(false);
    }
  }

  function handleClearImages() {
    capturedImages.forEach((img) => URL.revokeObjectURL(img.url));
    setCapturedImages([]);
    setEnqueueResult(null);
    setProcessResult(null);
  }

  // ================== BACKGROUND PROCESS LOOP ==================

  async function runBackgroundProcessLoop() {
    if (processingLoopRef.current) return;
    processingLoopRef.current = true;

    try {
      while (true) {
        const res = await fetch("/api/medscan/process-next", {
          method: "POST",
        });

        const data = (await res.json()) as ProcessResponse;
        setProcessResult(data);

        if (!data.success || !data.processed) {
          break;
        }

        // ✅ If this job produced a structured medicine, push to "live inventory"
        if (data.structured) {
          const s = data.structured as any;
          const newItem: InventoryItem = {
            id:
              data.jobId ??
              `${Date.now()}-${Math.random().toString(36).slice(2)}`,
            name: s.name ?? null,
            strength: s.strength ?? null,
            quantity: s.quantity ?? null,
            batch_number: s.batch_number ?? null,
            manufacturing_date: s.manufacturing_date ?? null,
            expiry_date: s.expiry_date ?? null,
            mrp_amount:
              typeof s.mrp_amount === "number"
                ? s.mrp_amount
                : s.mrp_amount
                ? Number(s.mrp_amount)
                : null,
            mrp_currency: s.mrp_currency ?? null,
          };

          // prepend newest
          setInventory((prev) => [newItem, ...prev].slice(0, 50));
        }

        await new Promise((resolve) => setTimeout(resolve, 400));
      }
    } catch (err) {
      console.error("background process-next error:", err);
    } finally {
      processingLoopRef.current = false;
    }
  }

  // ================== ENQUEUE + AUTO PROCESS (NEXT MEDICINE) ==================

  async function handleNextMedicine() {
    if (capturedImages.length < 2) {
      alert("Please capture at least 2 photos for this medicine.");
      return;
    }

    setEnqueueLoading(true);
    setEnqueueResult(null);

    try {
      const formData = new FormData();

      capturedImages.forEach((img, index) => {
        const file = new File([img.blob], `capture-${index + 1}.jpg`, {
          type: "image/jpeg",
        });
        formData.append("images", file);
      });

      if (pharmacyId.trim()) {
        formData.append("pharmacy_id", pharmacyId.trim());
      }

      const res = await fetch("/api/medscan/enqueue", {
        method: "POST",
        body: formData,
      });

      const data = (await res.json()) as EnqueueResponse;
      setEnqueueResult(data);

      if (!res.ok || !data.success) {
        alert(data.message || "Failed to enqueue scan job.");
      } else {
        alert(`Medicine queued. Job ID: ${data.jobId}`);
        // Clear photos so pharmacist can immediately move to the next medicine
        capturedImages.forEach((img) => URL.revokeObjectURL(img.url));
        setCapturedImages([]);

        // Start / continue processing queue in background
        runBackgroundProcessLoop();
      }
    } catch (err: any) {
      console.error("enqueue error:", err);
      alert(err?.message ?? "Unknown error while enqueuing job.");
    } finally {
      setEnqueueLoading(false);
    }
  }

  // ================== UI ==================

  const isProcessing = processingLoopRef.current;

  return (
    <div className="min-h-screen bg-slate-950 text-slate-50 flex flex-col items-center px-4 py-6 gap-6">
      <div className="w-full max-w-5xl flex items-center justify-between gap-2">
        <div>
          <h1 className="text-2xl font-semibold mb-1">
            Pharmacy MedScan – Capture & Live Inventory
          </h1>
          <p className="text-sm text-slate-300">
            Capture 2–4 photos for each medicine, click{" "}
            <span className="font-semibold text-emerald-300">Next</span>, and
            new items will appear in the inventory list automatically.
          </p>
        </div>
        <div className="text-xs px-3 py-1 rounded-full border border-slate-700 bg-slate-900">
          Queue:{" "}
          <span
            className={
              isProcessing ? "text-emerald-400 font-semibold" : "text-slate-400"
            }
          >
            {isProcessing ? "Processing…" : "Idle"}
          </span>
        </div>
      </div>

      <div className="w-full max-w-5xl grid gap-4 lg:grid-cols-[2.1fr,1.1fr,1.4fr] items-start">
        {/* CAMERA + CONTROLS */}
        <div className="bg-slate-900 rounded-xl p-3 border border-slate-800">
          <div className="flex items-center justify-between mb-2">
            <h2 className="font-medium">Camera</h2>
            <button
              onClick={recaptureCamera}
              className="text-xs px-2 py-1 rounded-md border border-slate-700 hover:bg-slate-800"
            >
              Reopen camera
            </button>
          </div>

          <div className="aspect-video bg-black rounded-lg overflow-hidden flex items-center justify-center mb-3">
            {cameraError ? (
              <div className="text-sm text-red-400 p-4 text-center">
                {cameraError}
              </div>
            ) : (
              <video ref={videoRef} className="w-full h-full object-contain" />
            )}
          </div>

          <div className="flex items-center justify-between gap-2">
            <button
              onClick={handleCapture}
              disabled={
                !!cameraError || isCapturing || capturedImages.length >= 4
              }
              className="flex-1 px-4 py-2 rounded-lg bg-emerald-500 hover:bg-emerald-600 disabled:opacity-50 disabled:cursor-not-allowed text-sm font-medium"
            >
              {isCapturing
                ? "Capturing..."
                : capturedImages.length >= 4
                ? "4 images reached"
                : "Capture photo"}
            </button>
            <button
              onClick={handleClearImages}
              className="px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs"
            >
              Clear photos
            </button>
          </div>

          <p className="text-[11px] text-slate-400 mt-2">
            Take 2–4 photos for the same medicine (front, back, box, strip),
            then press{" "}
            <span className="text-emerald-300 font-semibold">Next</span>. While
            the system processes, you can already start capturing the next
            medicine.
          </p>
        </div>

        {/* CURRENT MEDICINE PANEL */}
        <div className="bg-slate-900 rounded-xl p-3 border border-slate-800 flex flex-col gap-3">
          <div>
            <label className="block text-xs mb-1 text-slate-300">
              Pharmacy ID (optional)
            </label>
            <input
              value={pharmacyId}
              onChange={(e) => setPharmacyId(e.target.value)}
              placeholder="pharmacy_123"
              className="w-full px-2 py-1.5 text-sm rounded-md bg-slate-950 border border-slate-700 focus:outline-none focus:ring-1 focus:ring-emerald-500"
            />
          </div>

          <div>
            <div className="flex items-center justify-between mb-1">
              <span className="text-xs text-slate-300">
                Captured images (this medicine): {capturedImages.length} / 4
              </span>
            </div>
            <div className="flex gap-2 flex-wrap">
              {capturedImages.map((img) => (
                <div
                  key={img.id}
                  className="w-16 h-16 rounded-md overflow-hidden border border-slate-700"
                >
                  <img
                    src={img.url}
                    alt="capture"
                    className="w-full h-full object-cover"
                  />
                </div>
              ))}
              {!capturedImages.length && (
                <div className="text-[11px] text-slate-500">
                  No photos yet. Capture at least 2.
                </div>
              )}
            </div>
          </div>

          <button
            onClick={handleNextMedicine}
            disabled={enqueueLoading || capturedImages.length < 2}
            className="w-full px-4 py-2 rounded-lg bg-sky-500 hover:bg-sky-600 disabled:opacity-50 disabled:cursor-not-allowed text-sm font-medium"
          >
            {enqueueLoading
              ? "Queuing current medicine..."
              : "Next (enqueue & process in background)"}
          </button>

          {enqueueResult && (
            <div className="mt-2 text-[11px] bg-slate-950 border border-slate-800 rounded-md p-2 max-h-48 overflow-auto">
              <div className="font-semibold mb-1">Last enqueue response:</div>
              <pre className="whitespace-pre-wrap break-words">
                {JSON.stringify(enqueueResult, null, 2)}
              </pre>
            </div>
          )}

          {processResult && (
            <div className="mt-2 text-[11px] bg-slate-950 border border-slate-800 rounded-md p-2 max-h-48 overflow-auto">
              <div className="font-semibold mb-1">
                Last background /process-next:
              </div>
              <pre className="whitespace-pre-wrap break-words">
                {JSON.stringify(processResult, null, 2)}
              </pre>
            </div>
          )}
        </div>

        {/* LIVE INVENTORY PANEL */}
        <div className="bg-slate-900 rounded-xl p-3 border border-slate-800 flex flex-col gap-2 max-h-[520px]">
          <div className="flex items-center justify-between mb-1">
            <h2 className="font-medium text-sm">Live Inventory (this session)</h2>
            <span className="text-[11px] text-slate-400">
              {inventory.length} item{inventory.length === 1 ? "" : "s"}
            </span>
          </div>

          <div className="flex-1 overflow-auto space-y-2 pr-1">
            {inventory.length === 0 && (
              <div className="text-[11px] text-slate-500 border border-dashed border-slate-700 rounded-md p-3">
                As medicines are processed in the background, they will appear
                here with name, strength, batch and expiry.
              </div>
            )}

            {inventory.map((item) => (
              <div
                key={item.id}
                className="border border-slate-700 rounded-md p-2 text-[11px] bg-slate-950/60"
              >
                <div className="flex items-center justify-between mb-0.5">
                  <div className="font-semibold text-[12px]">
                    {item.name || "Unknown name"}
                  </div>
                  {item.mrp_amount != null && (
                    <span className="text-[11px] text-emerald-300">
                      {item.mrp_currency || "Rs"} {item.mrp_amount}
                    </span>
                  )}
                </div>
                <div className="text-slate-300">
                  {item.strength && <span>{item.strength}</span>}
                  {item.quantity && (
                    <span className="ml-1 text-slate-400">
                      · {item.quantity}
                    </span>
                  )}
                </div>
                <div className="mt-0.5 text-slate-400">
                  {item.batch_number && (
                    <span className="mr-2">Batch: {item.batch_number}</span>
                  )}
                  {item.expiry_date && (
                    <span>Exp: {item.expiry_date}</span>
                  )}
                </div>
                {item.manufacturing_date && (
                  <div className="mt-0.5 text-slate-500">
                    Mfg: {item.manufacturing_date}
                  </div>
                )}
              </div>
            ))}
          </div>

          <p className="text-[10px] text-slate-500 mt-1">
            Note: This is just a live preview. The real inventory is saved in
            your database by the backend worker.
          </p>
        </div>
      </div>
    </div>
  );
}
