import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { generateObject } from "ai";
import { z } from "zod";

import type {
  AssemblyAnalysisResult,
  AssemblyStep,
  FullAnalysisResult,
  Part2D,
  PreviewAnalysisResult,
  StepSvg,
} from "@meble/shared";
import {
  AiAssemblyPlanSchema,
  AssemblyAnalysisRequestSchema,
  Part2DSchema,
} from "@meble/shared";
import { getJob, saveJobAssembly } from "@/lib/jobs-cache";
import { publishProgress } from "@/lib/progress-store";

export const runtime = "nodejs";
export const maxDuration = 120;

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing env: ${name}`);
  return v;
}

type StepSeed = { stepNumber: number; partIndices: number[]; contextPartIndices: number[] };

/**
 * Turn the LLM's (partial) plan into a full, validated, ordered step list.
 *
 * The server is the source of truth for step numbering and the context index
 * accumulation — we do not trust the model to compute those correctly.
 */
function buildSteps(
  plan: z.infer<typeof AiAssemblyPlanSchema>,
  parts: Part2D[],
): { steps: AssemblyStep[]; seeds: StepSeed[] } {
  const maxIndex = parts.length - 1;
  const assembled: number[] = [];
  const steps: AssemblyStep[] = [];
  const seeds: StepSeed[] = [];

  let stepNumber = 1;
  for (const aiStep of plan.steps) {
    // Clamp indices to the valid range and dedupe.
    const unique = Array.from(
      new Set(aiStep.partIndices.filter((i) => i >= 0 && i <= maxIndex)),
    );
    if (unique.length === 0) continue;
    const partIndices = unique.slice(0, 2);

    const contextPartIndices = [...assembled];

    steps.push({
      stepNumber,
      title: aiStep.title,
      description: aiStep.description,
      partIndices,
      ...(aiStep.partRoles ? { partRoles: aiStep.partRoles } : {}),
      contextPartIndices,
    });
    seeds.push({ stepNumber, partIndices, contextPartIndices });

    for (const i of partIndices) {
      if (!assembled.includes(i)) assembled.push(i);
    }
    stepNumber += 1;
  }

  return { steps, seeds };
}

const CadAssemblyResponseSchema = z.object({
  jobId: z.string(),
  // Pydantic on the CAD side serializes `None` as `null`; accept both null and
  // undefined so this schema is compatible with either preview or full-flow
  // responses.
  previewSvg: z.string().nullish(),
  stepSvgs: z
    .array(z.object({ stepNumber: z.number().int().min(1), svg: z.string() }))
    .nullish(),
});

async function callCadForStepSvgs(
  cadBaseUrl: string,
  jobId: string,
  seeds: StepSeed[],
): Promise<StepSvg[]> {
  const res = await fetch(`${cadBaseUrl}/step/assembly-analysis`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jobId, previewOnly: false, steps: seeds }),
  });
  if (!res.ok) {
    const details = await res.text();
    throw new Error(`CAD step SVGs failed (${res.status}): ${details}`);
  }
  const json: unknown = await res.json();
  const result = CadAssemblyResponseSchema.safeParse(json);
  if (!result.success) {
    throw new Error(`CAD step SVGs response invalid: ${z.prettifyError(result.error)}`);
  }
  return result.data.stepSvgs ?? [];
}

async function callCadForPreview(
  cadBaseUrl: string,
  jobId: string,
): Promise<string> {
  const res = await fetch(`${cadBaseUrl}/step/assembly-analysis`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jobId, previewOnly: true }),
  });
  if (!res.ok) {
    const details = await res.text();
    throw new Error(`CAD preview failed (${res.status}): ${details}`);
  }
  const json: unknown = await res.json();
  const result = CadAssemblyResponseSchema.safeParse(json);
  if (!result.success) {
    throw new Error(`CAD preview response invalid: ${z.prettifyError(result.error)}`);
  }
  if (!result.data.previewSvg) throw new Error("CAD service did not return previewSvg");
  return result.data.previewSvg;
}

function buildPlanPrompt(parts: Part2D[]): string {
  const rows = parts.map((p, idx) => {
    const [x = 0, y = 0, z = 0] = p.dims;
    return `  [${idx}] id=${p.id} kind=${p.kind} qty=${p.quantity} dims=[${x.toFixed(1)}, ${y.toFixed(1)}, ${z.toFixed(1)}] volume=${p.volume.toFixed(1)}`;
  });

  return [
    "Plan an IKEA-style assembly sequence for the furniture below.",
    "",
    "Rules:",
    "- Each step introduces 1 OR 2 new parts by their numeric index (0-based).",
    "- Work from structural panels (largest) to smaller parts, finishing with connectors.",
    "- Use indices from the list (0..N-1). Do NOT invent indices.",
    "- Every indexed part should appear in exactly one step (ideally; at minimum the big panels).",
    "- Keep title short (<= 80 chars) and description concise, mention what joins to what.",
    "- partRoles is optional: map an index (as string) to a role label, e.g. {\"0\":\"left panel\"}.",
    "",
    "Parts (index, id, kind, qty, dims [mm], volume):",
    ...rows,
  ].join("\n");
}

export async function POST(req: Request): Promise<Response> {
  const cadBaseUrl = process.env.CAD_SERVICE_URL ?? "http://localhost:8000";

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const parsed = AssemblyAnalysisRequestSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json(
      { error: "Invalid request", details: z.prettifyError(parsed.error) },
      { status: 400 },
    );
  }
  const { jobId, previewOnly } = parsed.data;

  // --------------------------- PREVIEW FLOW ---------------------------
  if (previewOnly) {
    publishProgress({
      jobId,
      stage: "preview_svg",
      percent: 10,
      message: "Rendering preview SVG…",
    });
    try {
      const previewSvg = await callCadForPreview(cadBaseUrl, jobId);
      publishProgress({
        jobId,
        stage: "done",
        percent: 100,
        message: "Preview ready.",
      });
      await saveJobAssembly({ jobId, previewSvg });
      const result: PreviewAnalysisResult = {
        jobId,
        previewOnly: true,
        previewSvg,
      };
      return Response.json(result satisfies AssemblyAnalysisResult);
    } catch (e) {
      const details = e instanceof Error ? e.message : String(e);
      publishProgress({
        jobId,
        stage: "error",
        percent: 100,
        message: "Preview failed.",
        error: { code: "CAD_PREVIEW_FAILED", details },
      });
      return Response.json({ error: "Preview failed", details }, { status: 502 });
    }
  }

  // ---------------------------- FULL FLOW -----------------------------
  // Prefer parts from the request body, fall back to the server-side cache
  // (so clients can invoke the full flow with just a jobId).
  const parts = parsed.data.parts ?? (await getJob(jobId))?.parts;
  if (!parts || parts.length === 0) {
    return Response.json(
      {
        error:
          "parts[] is required when previewOnly is false (none in request body or server cache)",
      },
      { status: 400 },
    );
  }
  // Defensive: re-validate each part too.
  for (const [i, p] of parts.entries()) {
    const r = Part2DSchema.safeParse(p);
    if (!r.success) {
      return Response.json(
        { error: `parts[${i}] invalid`, details: z.prettifyError(r.error) },
        { status: 400 },
      );
    }
  }

  try {
    const apiKey = requireEnv("OPENROUTER_API_KEY");
    // Treat the legacy `.env.example` value as "unset" — OpenRouter renamed it
    // away. Users who still have it in their env get silently upgraded.
    const rawModel = process.env.OPENROUTER_MODEL;
    const LEGACY_BROKEN = "google/gemini-2.0-flash";
    const modelId = rawModel && rawModel !== LEGACY_BROKEN ? rawModel : "google/gemini-2.5-flash";
    if (rawModel === LEGACY_BROKEN) {
      console.warn(
        `[assembly-analysis] OPENROUTER_MODEL="${LEGACY_BROKEN}" is no longer a valid OpenRouter ID; falling back to "${modelId}". Update your .env.`,
      );
    }

    publishProgress({
      jobId,
      stage: "ai_plan",
      percent: 15,
      message: "Asking model to plan the assembly sequence…",
    });

    const openrouter = createOpenRouter({ apiKey });
    const { object: plan } = await generateObject({
      model: openrouter.chat(modelId),
      schema: AiAssemblyPlanSchema,
      schemaName: "AssemblyPlan",
      schemaDescription:
        "IKEA-style assembly plan as a list of ordered steps; each step adds 1-2 new parts by index.",
      temperature: 0.2,
      prompt: buildPlanPrompt(parts),
    });

    publishProgress({
      jobId,
      stage: "ai_plan",
      percent: 55,
      message: `Model returned ${plan.steps.length} step(s).`,
    });

    const { steps, seeds } = buildSteps(plan, parts);

    publishProgress({
      jobId,
      stage: "steps_svg",
      percent: 70,
      message: "Rendering per-step SVGs…",
    });

    const stepSvgs = await callCadForStepSvgs(cadBaseUrl, jobId, seeds);

    publishProgress({
      jobId,
      stage: "done",
      percent: 100,
      message: "Assembly instructions ready.",
    });

    await saveJobAssembly({ jobId, steps, stepSvgs });

    const result: FullAnalysisResult = {
      jobId,
      previewOnly: false,
      steps,
      stepSvgs,
    };
    return Response.json(result satisfies AssemblyAnalysisResult);
  } catch (e) {
    const details = e instanceof Error ? e.message : String(e);
    publishProgress({
      jobId,
      stage: "error",
      percent: 100,
      message: "Assembly analysis failed.",
      error: { code: "ASSEMBLY_FAILED", details },
    });
    return Response.json({ error: "Assembly analysis failed", details }, { status: 502 });
  }
}
