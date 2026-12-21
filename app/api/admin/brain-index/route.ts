import { timingSafeEqual } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { indexFootballDocumentVectors } from "@/lib/ai/football-vector";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  const expected = process.env.PES_BRAIN_INDEX_TOKEN;
  const supplied = request.headers.get("x-pes-brain-index-token") ?? "";

  if (!expected || !supplied) {
    return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  }

  const suppliedBytes = Buffer.from(supplied);
  const expectedBytes = Buffer.from(expected);
  if (
    suppliedBytes.length !== expectedBytes.length ||
    !timingSafeEqual(suppliedBytes, expectedBytes)
  ) {
    return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  }

  const body = await request.json().catch(() => null);
  const documents = Array.isArray(body?.documents) ? body.documents : [];
  if (!documents.length || documents.length > 30) {
    return NextResponse.json(
      { ok: false, error: "Provide between 1 and 30 documents." },
      { status: 400 },
    );
  }

  const results: Array<Record<string, unknown>> = [];
  for (const document of documents) {
    if (
      document?.corpus !== "football_games" ||
      typeof document?.documentId !== "string" ||
      typeof document?.title !== "string" ||
      typeof document?.content !== "string" ||
      !document.content.trim()
    ) {
      results.push({
        documentId: document?.documentId ?? null,
        ok: false,
        error: "Invalid football_games document payload.",
      });
      continue;
    }

    try {
      const result = await indexFootballDocumentVectors(document as any);
      results.push({
        documentId: document.documentId,
        title: document.title,
        ok: true,
        result,
      });
    } catch (error) {
      results.push({
        documentId: document.documentId,
        title: document.title,
        ok: false,
        error: error instanceof Error ? error.message : "Indexing failed.",
      });
    }
  }

  return NextResponse.json({
    ok: results.every((item) => item.ok === true),
    processed: results.length,
    results,
  });
}
