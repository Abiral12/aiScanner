import { NextRequest, NextResponse } from "next/server";
import sharp from "sharp";
import { supabaseAdmin } from "@/lib/supabaseServer";

export const runtime = "nodejs";

// ================== ENV ==================
const VISION_API_KEY = process.env.GOOGLE_CLOUD_VISION_API_KEY;
const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY;
const OPENROUTER_SITE_URL =
  process.env.OPENROUTER_SITE_URL ?? "https://localhost:3000";
const OPENROUTER_APP_NAME =
  process.env.OPENROUTER_APP_NAME ?? "ParadoxCity-MedScan";

if (!VISION_API_KEY) {
  console.warn("⚠️ GOOGLE_CLOUD_VISION_API_KEY is not set");
}
if (!OPENROUTER_API_KEY) {
  console.warn("⚠️ OPENROUTER_API_KEY is not set");
}

// ================== TYPES ==================
type MedicineJson = {
  name: string | null;
  strength: string | null;
  quantity: string | null;
  batch_number: string | null;
  manufacturing_date: string | null;
  expiry_date: string | null;
  mrp_amount: number | null;
  mrp_currency: string | null;
  mrp_text: string | null;
  // ✅ NEW:
  lot_number: string | null;
  registration_number: string | null;

  // ✅ NEW CLINICAL SUMMARY FIELDS (AI-INFERRED)
  inferred_uses: string | null;          // e.g. "Pregnancy test kit to detect hCG in urine"
  side_effects_common: string | null;    // human-friendly sentence(s)
  care_notes: string | null;            // human-friendly how to use / care
  avoid_if: string | null;              // simple contraindications
  precautions: string | null;           // simple warnings
  interactions_key: string | null;      // simple interaction notes
};

type ImageResult = {
  filename: string;
  image_path: string;
  image_url: string;
  ocrText: string;
};

// ================== STRING HELPERS ==================

function compactDotMatrixArtifacts(text: string): string {
  if (!text) return text;

  let t = text;

  // collapse spaces between alphanumerics: "0 8 2 0" -> "0820", "B 7" -> "B7"
  t = t.replace(/([A-Za-z0-9])\s+(?=[A-Za-z0-9])/g, "$1");

  // normalize common broken tokens
  const replacements: Array<[RegExp, string]> = [
    [/M\s*F\s*G/gi, "MFG"],
    [/E\s*X\s*P/gi, "EXP"],
    [/B\s*A\s*T\s*C\s*H/gi, "BATCH"],
    [/M\s*R\s*P/gi, "MRP"],
    [/B\s*\.?\s*No/gi, "BATCH NO"],
    [/B\s*\.?\s*NO/gi, "BATCH NO"],
    // ✅ NEW: LOT / REG normalization
    [/L\s*O\s*T/gi, "LOT"],
    [/L\s*O\s*T\s*\.?\s*NO/gi, "LOT NO"],
    [/R\s*E\s*G/gi, "REG"],
    [/R\s*E\s*G\s*\.?\s*NO/gi, "REG NO"],
    [/R\s*E\s*G\s*I\s*S\s*T\s*R\s*A\s*T\s*I\s*O\s*N/gi, "REGISTRATION"],
  ];
  for (const [re, repl] of replacements) {
    t = t.replace(re, repl);
  }

  t = t
    .replace(/\s*\/\s*/g, "/")
    .replace(/\s*-\s*/g, "-")
    .replace(/\s*:\s*/g, ": ");

  return t;
}

function normalizeOcrText(text: string): string {
  if (!text) return text;
  let t = text.replace(/\r\n/g, "\n");
  t = t.replace(/[ \t]+\n/g, "\n");
  t = t.replace(/\n{3,}/g, "\n\n");
  t = t.trim();
  t = compactDotMatrixArtifacts(t);
  return t;
}

// ================== IMAGE FORMAT / PRE-PROCESS HELPERS ==================

/**
 * Ensure the buffer is JPEG. If original is another format supported by sharp,
 * re-encode it as JPEG. If sharp cannot decode the image at all, throw.
 */
async function ensureJpegBuffer(buf: Buffer): Promise<Buffer> {
  try {
    const img = sharp(buf);
    const meta = await img.metadata();

    // If it's already jpeg, no need to re-encode
    if (meta.format === "jpeg" || meta.format === "jpg") {
      return buf;
    }

    // Re-encode to jpeg
    return await img.jpeg({ quality: 90 }).toBuffer();
  } catch (err) {
    console.error("ensureJpegBuffer: unsupported/invalid image format", err);
    throw new Error(
      "Unsupported or corrupted image format. Please upload JPG or PNG images."
    );
  }
}

async function preprocessForOCR(
  buf: Buffer,
  mode: "base" | "hires" | "binary"
): Promise<Buffer> {
  let img = sharp(buf).rotate(); // auto-orientation

  const meta = await img.metadata();
  const width = meta.width ?? 0;

  if (mode === "base") {
    img = img.grayscale().normalize().sharpen();
  } else if (mode === "hires") {
    let targetWidth = width || 1400;
    if (targetWidth < 1400) targetWidth = 1600;
    if (targetWidth > 2500) targetWidth = 2500;

    img = img
      .resize({ width: targetWidth, withoutEnlargement: false })
      .grayscale()
      .normalize()
      .sharpen();
  } else if (mode === "binary") {
    img = img
      .grayscale()
      .normalize()
      .sharpen()
      .threshold(150);
  }

  return img.toBuffer();
}

// ================== GOOGLE VISION HELPERS ==================

async function callGoogleVisionOnce(buf: Buffer): Promise<string> {
  if (!VISION_API_KEY) {
    throw new Error("GOOGLE_CLOUD_VISION_API_KEY is not configured");
  }

  const base64 = buf.toString("base64");

  const body = {
    requests: [
      {
        image: { content: base64 },
        features: [{ type: "DOCUMENT_TEXT_DETECTION" }],
        imageContext: {
          languageHints: ["en", "hi", "ne"],
        },
      },
    ],
  };

  const res = await fetch(
    `https://vision.googleapis.com/v1/images:annotate?key=${VISION_API_KEY}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }
  );

  const json = await res.json();
  if (!res.ok) {
    console.error("Vision API error:", json);
    throw new Error(`Vision API error: ${res.status}`);
  }

  const fullText =
    json?.responses?.[0]?.fullTextAnnotation?.text ??
    json?.responses?.[0]?.textAnnotations?.[0]?.description ??
    "";

  return fullText || "";
}

/**
 * Strong OCR for dot-matrix / tiny / blurry text:
 *  - base enhanced
 *  - high-res enhanced
 *  - binary (threshold)
 *
 * If sharp/preprocess fails, we gracefully fall back to a single direct Vision call.
 */
async function callGoogleVisionFromBuffer(buf: Buffer): Promise<string> {
  try {
    const variants: Buffer[] = [];

    variants.push(await preprocessForOCR(buf, "base"));
    variants.push(await preprocessForOCR(buf, "hires"));
    variants.push(await preprocessForOCR(buf, "binary"));

    const seenRaw = new Set<string>();
    const pieces: string[] = [];

    for (const v of variants) {
      try {
        const raw = await callGoogleVisionOnce(v);
        const normalized = normalizeOcrText(raw);
        if (normalized && !seenRaw.has(normalized)) {
          seenRaw.add(normalized);
          pieces.push(normalized);
        }
      } catch (e) {
        console.error("Vision pass failed:", e);
      }
    }

    const combined = pieces.join("\n\n----- OCR PASS SEPARATOR -----\n\n");
    return combined || "";
  } catch (err) {
    console.error(
      "callGoogleVisionFromBuffer: preprocessing failed, falling back to direct Vision:",
      err
    );
    return callGoogleVisionOnce(buf);
  }
}

// ================== QWEN / OPENROUTER ==================

async function callQwenForJson(ocrText: string): Promise<MedicineJson> {
  if (!OPENROUTER_API_KEY) {
    throw new Error("OPENROUTER_API_KEY is not configured");
  }

  const prompt = `
You are an expert in extracting structured data from very messy OCR text of medicine packaging and blisters, including dot-matrix, tiny, or slightly blurry text.

TASK PART 1 – STRUCTURED LABEL DATA:
- From the OCR text below, extract a single best guess for this medicine.
- The text may contain OCR from multiple photos merged together and weird artifacts.
- If a value is not clearly present, set it to null.
- Do NOT invent batch/lot/registration numbers or dates.

TASK PART 2 – CLINICAL SUMMARY (AI-INFERRED, HUMAN STYLE):
- Using the extracted medicine name and strength, plus your medical knowledge,
  infer the following ONLY if the medicine is clearly identified (brand or generic).
- If the medicine is uncertain or unknown, set all clinical summary fields to null.
- Write in simple, friendly, everyday English, as if explaining to a normal person.
- Avoid heavy medical jargon. If you must use a medical term, briefly explain it.
- Each field should be 1–3 short, natural-sounding sentences (no bullet syntax, no lists).
- DO NOT give dosage schedules, exact mg/kg dosing, or emergency advice.
- This information is only for general education, NOT for diagnosis or treatment.

FIELDS TO PAY SPECIAL ATTENTION TO:
- Batch number: "BATCH", "BATCH NO", "BATCH NO." etc.
- Lot number: "LOT", "LOT NO", "LOT NO." etc.
- Registration number: "REG", "REG NO", "REG. NO", "REGN NO", "REGISTRATION NO", etc.
- Manufacturing date: "MFG", "MFD", "MFG DATE", "MFD DATE" etc., formats like DD/MM/YY, MM/YYYY, YYYY-MM, etc.
- Expiry date: "EXP", "EXPIRY", "USE BEFORE", etc.
- MRP: "MRP", "MRP RS", "MAX RETAIL PRICE", "PRICE", etc.

Return ONLY valid JSON. No explanation, no markdown.

Output JSON schema (all fields required but values can be null):

{
  "name": string | null,
  "strength": string | null,
  "quantity": string | null,
  "batch_number": string | null,
  "manufacturing_date": string | null,
  "expiry_date": string | null,
  "mrp_amount": number | null,
  "mrp_currency": string | null,
  "mrp_text": string | null,
  "lot_number": string | null,
  "registration_number": string | null,
  "inferred_uses": string | null,
  "side_effects_common": string | null,
  "care_notes": string | null,
  "avoid_if": string | null,
  "precautions": string | null,
  "interactions_key": string | null
}

OCR TEXT:
"""${ocrText}"""
`.trim();

  const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${OPENROUTER_API_KEY}`,
      "Content-Type": "application/json",
      "HTTP-Referer": OPENROUTER_SITE_URL,
      "X-Title": OPENROUTER_APP_NAME,
    },
    body: JSON.stringify({
      model: "qwen/qwen-2.5-72b-instruct",
      messages: [
        {
          role: "system",
          content:
            "You extract structured medicine data from OCR text and return strict JSON only. If you are not sure about medical information, you must respond with null for those fields. Clinical summaries must sound friendly and natural, like normal spoken English.",
        },
        { role: "user", content: prompt },
      ],
      temperature: 0.2,
    }),
  });

  const data = await res.json();
  if (!res.ok) {
    console.error("OpenRouter error:", data);
    throw new Error(`OpenRouter error: ${res.status}`);
  }

  const content: string = data?.choices?.[0]?.message?.content ?? "";
  if (!content) {
    throw new Error("OpenRouter returned empty content");
  }

  let parsed: any;
  try {
    const cleaned = content
      .trim()
      .replace(/^```json/i, "")
      .replace(/^```/, "")
      .replace(/```$/, "")
      .trim();
    parsed = JSON.parse(cleaned);
  } catch (err) {
    console.error("Failed to parse JSON from Qwen:", content);
    throw new Error("Failed to parse JSON returned by Qwen");
  }

  const result: MedicineJson = {
    name: parsed.name ?? null,
    strength: parsed.strength ?? null,
    quantity: parsed.quantity ?? null,
    batch_number: parsed.batch_number ?? null,
    manufacturing_date: parsed.manufacturing_date ?? null,
    expiry_date: parsed.expiry_date ?? null,
    mrp_amount:
      typeof parsed.mrp_amount === "number"
        ? parsed.mrp_amount
        : parsed.mrp_amount
        ? Number(parsed.mrp_amount)
        : null,
    mrp_currency: parsed.mrp_currency ?? null,
    mrp_text: parsed.mrp_text ?? null,
    lot_number: parsed.lot_number ?? null,
    registration_number: parsed.registration_number ?? null,

    inferred_uses: parsed.inferred_uses ?? null,
    side_effects_common: parsed.side_effects_common ?? null,
    care_notes: parsed.care_notes ?? null,
    avoid_if: parsed.avoid_if ?? null,
    precautions: parsed.precautions ?? null,
    interactions_key: parsed.interactions_key ?? null,
  };

  return result;
}

// ================== MAIN HANDLER ==================

export async function POST(req: NextRequest) {
  try {
    const formData = await req.formData();
    const rawFiles = formData.getAll("images");
    const files: File[] = rawFiles.filter(
      (f): f is File => f instanceof File
    );

    // Enforce 2–4 images per scan session
    if (!files.length || files.length < 2) {
      return NextResponse.json(
        { success: false, message: "Provide at least 2 images (min 2, max 4)" },
        { status: 400 }
      );
    }

    if (files.length > 4) {
      return NextResponse.json(
        { success: false, message: "Maximum 4 images allowed per request" },
        { status: 400 }
      );
    }

    const imageResults: ImageResult[] = [];
    const ocrPieces: string[] = [];

    // 1) Upload all images + run OCR per image
    for (const file of files) {
      const arrayBuf = await file.arrayBuffer();
      const originalBuf = Buffer.from(arrayBuf);

      // 🔁 Force-convert to JPEG (or error)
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

      // We always store as .jpg
      const path = `raw/${Date.now()}-${Math.random()
        .toString(36)
        .slice(2)}.jpg`;

      const { error: uploadError } = await supabaseAdmin.storage
        .from("medscan-images")
        .upload(path, jpegBuf, {
          contentType: "image/jpeg",
          upsert: false,
        });

      if (uploadError) {
        console.error("Supabase upload error:", uploadError);
        throw new Error("Failed to upload image to Supabase Storage");
      }

      const {
        data: { publicUrl },
      } = supabaseAdmin.storage.from("medscan-images").getPublicUrl(path);

      // OCR for this (now guaranteed JPEG) image
      const ocrTextSingle = await callGoogleVisionFromBuffer(jpegBuf);
      const normalizedSingle = normalizeOcrText(ocrTextSingle);

      if (normalizedSingle) {
        ocrPieces.push(
          `----- IMAGE: ${file.name} -----\n\n${normalizedSingle}`
        );
      }

      imageResults.push({
        filename: file.name,
        image_path: path,
        image_url: publicUrl,
        ocrText: normalizedSingle,
      });
    }

    // 2) Combine OCR text from all images
    const combinedOcrText = normalizeOcrText(
      ocrPieces.join("\n\n==============================\n\n")
    );

    // 3) Send combined raw text to Qwen for single structured JSON + clinical summary
    const structured = await callQwenForJson(combinedOcrText);

    // 4) Insert one row per image (all share same combined OCR + structured JSON)
    const insertPayload = imageResults.map((img) => ({
      filename: img.filename,
      image_path: img.image_path,
      image_url: img.image_url,
      ocr_text: combinedOcrText,
      structured_json: structured,
    }));

    const { error: insertError } = await supabaseAdmin
      .from("medscan_scans")
      .insert(insertPayload);

    if (insertError) {
      console.error("Supabase insert error:", insertError);
      throw new Error("Failed to insert scan records into database");
    }

    // 5) Response: combined text + structured + per-image details
    return NextResponse.json({
      success: true,
      imageCount: imageResults.length,
      combinedOcrText,
      structured,
      images: imageResults,
    });
  } catch (err: any) {
    console.error("medscan error:", err);
    return NextResponse.json(
      {
        success: false,
        message: err?.message ?? "Unknown error",
      },
      { status: 500 }
    );
  }
}
