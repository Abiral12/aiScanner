import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabaseServer";
import {
  normalizeOcrText,
  callQwenForJson,
  callGoogleVisionFromBuffer,
} from "@/utils/medscanCore";
import type { MedicineJson } from "@/utils/medscanCore";

export const runtime = "nodejs";

export async function POST(_req: NextRequest) {
  try {
    // 1) Pick the oldest queued job (simple – no locking tricks)
    const { data: job, error: jobError } = await supabaseAdmin
      .from("medscan_jobs")
      .select("id, status, pharmacy_id, combined_ocr_text, structured_json")
      .eq("status", "queued")
      .order("created_at", { ascending: true })
      .limit(1)
      .maybeSingle();

    if (jobError) {
      console.error("process-next: failed to fetch job:", jobError);
      return NextResponse.json(
        { success: false, processed: false, message: "Failed to fetch queued job." },
        { status: 500 }
      );
    }

    if (!job) {
      return NextResponse.json({
        success: true,
        processed: false,
        message: "No queued jobs.",
        job: null,
      });
    }

    const jobId = job.id as string;

    // 2) Mark job as processing
    const { error: markProcessingErr } = await supabaseAdmin
      .from("medscan_jobs")
      .update({
        status: "processing",
        updated_at: new Date().toISOString(),
        error_text: null,
      })
      .eq("id", jobId);

    if (markProcessingErr) {
      console.error("process-next: failed to mark job processing:", markProcessingErr);
      return NextResponse.json(
        { success: false, processed: false, message: "Failed to lock job for processing." },
        { status: 500 }
      );
    }

    // 3) Load images for this job
    const { data: images, error: imgError } = await supabaseAdmin
      .from("medscan_job_images")
      .select("id, filename, image_url")
      .eq("job_id", jobId);

    if (imgError) {
      console.error("process-next: failed to fetch job images:", imgError);

      await supabaseAdmin
        .from("medscan_jobs")
        .update({
          status: "error",
          error_text: "Failed to load job images.",
          updated_at: new Date().toISOString(),
        })
        .eq("id", jobId);

      return NextResponse.json(
        {
          success: false,
          processed: false,
          message: "Failed to load job images.",
        },
        { status: 500 }
      );
    }

    if (!images || images.length === 0) {
      await supabaseAdmin
        .from("medscan_jobs")
        .update({
          status: "error",
          error_text: "No images found for this job.",
          updated_at: new Date().toISOString(),
        })
        .eq("id", jobId);

      return NextResponse.json({
        success: false,
        processed: false,
        message: "No images for this job.",
      });
    }

    // 4) Run OCR on each image (using the public URL)
    const ocrPieces: string[] = [];

    for (const img of images) {
      try {
        const resp = await fetch(img.image_url);
        if (!resp.ok) {
          throw new Error(`Failed to download image: ${img.image_url}`);
        }

        const arr = await resp.arrayBuffer();
        const buf = Buffer.from(arr);

        // we already stored as JPG in enqueue, so going direct is fine:
        const rawText = await callGoogleVisionFromBuffer(buf);
        const normalized = normalizeOcrText(rawText);

        if (normalized) {
          ocrPieces.push(`----- IMAGE: ${img.filename} -----\n\n${normalized}`);
        }

        // Update this image row with its OCR text
        await supabaseAdmin
          .from("medscan_job_images")
          .update({ ocr_text: normalized || null })
          .eq("id", img.id);
      } catch (err) {
        console.error("process-next: OCR failed for image", img.image_url, err);
        // keep going; this image will just have null ocr_text
      }
    }

    const combinedOcrText = normalizeOcrText(
      ocrPieces.join("\n\n==============================\n\n")
    );

    // 5) Call Qwen to get structured + clinical summary (if OCR yielded anything)
    let structured: MedicineJson | null = null;

    if (combinedOcrText && combinedOcrText.trim().length > 0) {
      structured = await callQwenForJson(combinedOcrText);
    }

    // 6) Update the job row as done (or error if no OCR at all)
    const finalStatus = structured ? "done" : "error";
    const finalErrorText = structured
      ? null
      : "OCR did not return useful text for this job.";

    const { error: updateJobErr } = await supabaseAdmin
      .from("medscan_jobs")
      .update({
        status: finalStatus,
        combined_ocr_text: combinedOcrText,
        structured_json: structured,
        error_text: finalErrorText,
        updated_at: new Date().toISOString(),
      })
      .eq("id", jobId);

    if (updateJobErr) {
      console.error("process-next: failed to update job:", updateJobErr);
      return NextResponse.json(
        { success: false, processed: false, message: "Failed to update job after OCR." },
        { status: 500 }
      );
    }

    return NextResponse.json({
      success: true,
      processed: true,
      jobId,
      status: finalStatus,
      combinedOcrText,
      structured,
    });
  } catch (err: any) {
    console.error("process-next: unexpected error:", err);
    return NextResponse.json(
      { 
        success: false,
        processed: false,
        message: err?.message ?? "Unknown error in process-next.",
      },
      { status: 500 }
    );
  }
}
