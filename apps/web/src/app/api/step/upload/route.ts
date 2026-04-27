import type { UploadResult } from "@meble/shared";
import { UploadResultSchema } from "@meble/shared";
import { z } from "zod";

import { saveJobUpload } from "@/lib/jobs-cache";
import { publishProgress } from "@/lib/progress-store";

export const runtime = "nodejs";

function newJobId(): string {
  return `job_${Date.now()}_${Math.random().toString(16).slice(2, 10)}`;
}

/** Shape returned by the CAD service (minus jobId, which we inject). */
const CadUploadResponseSchema = UploadResultSchema.omit({ jobId: true });

export async function POST(req: Request): Promise<Response> {
  const jobId = newJobId();
  const cadBaseUrl = process.env.CAD_SERVICE_URL ?? "http://localhost:8000";

  publishProgress({
    jobId,
    stage: "upload",
    percent: 2,
    message: "Upload received. Starting processing…",
  });

  let file: File;
  try {
    const form = await req.formData();
    const field = form.get("file");
    if (!(field instanceof File)) {
      throw new Error("Expected multipart field: file");
    }
    file = field;
  } catch (e) {
    const details = e instanceof Error ? e.message : String(e);
    publishProgress({
      jobId,
      stage: "error",
      percent: 100,
      message: "Missing file field.",
      error: { code: "BAD_REQUEST", details },
    });
    return Response.json({ error: "Missing file field", jobId }, { status: 400 });
  }

  publishProgress({
    jobId,
    stage: "triangulate",
    percent: 10,
    message: `Forwarding ${file.name} to CAD service…`,
  });

  try {
    const cadForm = new FormData();
    cadForm.set("file", file, file.name);
    cadForm.set("jobId", jobId);

    const cadRes = await fetch(`${cadBaseUrl}/step/upload`, {
      method: "POST",
      body: cadForm,
    });

    if (!cadRes.ok) {
      const details = await cadRes.text();
      publishProgress({
        jobId,
        stage: "error",
        percent: 100,
        message: "CAD service failed.",
        error: { code: `CAD_${cadRes.status}`, details },
      });
      return Response.json({ error: "CAD service failed", jobId, details }, { status: 502 });
    }

    publishProgress({
      jobId,
      stage: "parts_2d",
      percent: 80,
      message: "CAD service returned results.",
    });

    const cadJsonUnknown: unknown = await cadRes.json();
    const parseResult = CadUploadResponseSchema.safeParse(cadJsonUnknown);
    if (!parseResult.success) {
      const details = z.prettifyError(parseResult.error);
      publishProgress({
        jobId,
        stage: "error",
        percent: 100,
        message: "CAD service returned unexpected payload.",
        error: { code: "CAD_SCHEMA_MISMATCH", details },
      });
      return Response.json(
        { error: "CAD service returned unexpected payload", jobId, details },
        { status: 502 },
      );
    }

    publishProgress({ jobId, stage: "done", percent: 100, message: "Done." });

    const result: UploadResult = { jobId, ...parseResult.data };

    // Cache the parts (but not the heavy mesh) so /assembly can hydrate by jobId.
    await saveJobUpload({
      jobId,
      fileName: result.fileName,
      fileSize: result.fileSize,
      parts: result.parts,
    });

    return Response.json(result);
  } catch (e) {
    const details = e instanceof Error ? e.message : String(e);
    publishProgress({
      jobId,
      stage: "error",
      percent: 100,
      message: "Failed to reach CAD service.",
      error: { code: "CAD_UNREACHABLE", details },
    });
    return Response.json({ error: "Failed to reach CAD service", jobId, details }, { status: 502 });
  }
}
