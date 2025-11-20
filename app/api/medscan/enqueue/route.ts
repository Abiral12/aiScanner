// app/api/medscan/enqueue/route.ts
import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabaseServer";
import { ensureJpegBuffer } from "@/utils/medscanCore";

export const runtime = "nodejs";

export async function POST(req: NextRequest) {
  try {
    const formData = await req.formData();
    const rawFiles = formData.getAll("images");
    const files: File[] = rawFiles.filter(
      (f): f is File => f instanceof File
    );

    // Optional: pharmacy_id, user_id, etc. from formData
    const pharmacyId = (formData.get("pharmacy_id") as string) || null;

    if (!files.length || files.length < 2) {
      return NextResponse.json(
        {
          success: false,
          message: "Provide at least 2 images per medicine (min 2, max 4).",
        },
        { status: 400 }
      );
    }

    if (files.length > 4) {
      return NextResponse.json(
        {
          success: false,
          message: "Maximum 4 images allowed per medicine batch.",
        },
        { status: 400 }
      );
    }

    // 1) Create a job row in medscan_jobs
    const { data: jobRow, error: jobError } = await supabaseAdmin
      .from("medscan_jobs")
      .insert({
        status: "queued",
        pharmacy_id: pharmacyId,
        combined_ocr_text: null,
        structured_json: null,
        // 🔁 IMPORTANT: use error_text or just omit it (defaults to null)
        error_text: null,
      })
      .select("id")
      .single();

    if (jobError || !jobRow) {
      console.error("enqueue: failed to create job:", jobError);
      return NextResponse.json(
        { success: false, message: "Failed to create scan job." },
        { status: 500 }
      );
    }

    const jobId = jobRow.id as string;

    // 2) Upload all images for this job
    const imageRows: {
      job_id: string;
      filename: string;
      image_path: string;
      image_url: string;
      ocr_text: string | null;
    }[] = [];

    for (const file of files) {
      const arrayBuf = await file.arrayBuffer();
      const originalBuf = Buffer.from(arrayBuf);

      // convert to JPG (or error) using medscanCore helper
      let jpegBuf: Buffer;
      try {
        jpegBuf = await ensureJpegBuffer(originalBuf);
      } catch (err: any) {
        return NextResponse.json(
          {
            success: false,
            message:
              err?.message ??
              "Unsupported or corrupted image format. Please upload JPG or PNG images.",
          },
          { status: 400 }
        );
      }

      // path under job id, stored as .jpg
      const path = `raw/${jobId}/${Date.now()}-${Math.random()
        .toString(36)
        .slice(2)}.jpg`;

      const { error: uploadError } = await supabaseAdmin.storage
        .from("medscan-images")
        .upload(path, jpegBuf, {
          contentType: "image/jpeg",
          upsert: false,
        });

      if (uploadError) {
        console.error("enqueue: Supabase upload error:", uploadError);
        return NextResponse.json(
          {
            success: false,
            message: "Failed to upload image to storage.",
          },
          { status: 500 }
        );
      }

      const {
        data: { publicUrl },
      } = supabaseAdmin.storage.from("medscan-images").getPublicUrl(path);

      imageRows.push({
        job_id: jobId,
        filename: file.name,
        image_path: path,
        image_url: publicUrl,
        ocr_text: null,
      });
    }

    // 3) Insert image rows into medscan_job_images
    const { error: imgInsertError } = await supabaseAdmin
      .from("medscan_job_images")
      .insert(imageRows);

    if (imgInsertError) {
      console.error("enqueue: failed to insert job images:", imgInsertError);
      return NextResponse.json(
        { success: false, message: "Failed to save job images." },
        { status: 500 }
      );
    }

    // 4) Respond quickly – heavy work is in /process-next
    return NextResponse.json({
      success: true,
      jobId,
      imageCount: files.length,
      message:
        "Scan job created and queued. Processing will happen in the background.",
    });
  } catch (err: any) {
    console.error("enqueue: unexpected error:", err);
    return NextResponse.json(
      {
        success: false,
        message: err?.message ?? "Unknown error in enqueue route.",
      },
      { status: 500 }
    );
  }
}
