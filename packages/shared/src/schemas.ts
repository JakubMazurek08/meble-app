import { z } from "zod";

/**
 * Progress / SSE event envelope.
 * Published by the web API (and optionally forwarded from CAD service) and
 * consumed by the browser over Server-Sent Events.
 */
export const ProgressStageSchema = z.enum([
  "upload",
  "triangulate",
  "parts_extract",
  "parts_2d",
  "preview_svg",
  "ai_plan",
  "steps_svg",
  "done",
  "error",
]);
export type ProgressStage = z.infer<typeof ProgressStageSchema>;

export const ProgressEventSchema = z.object({
  jobId: z.string().min(1),
  stage: ProgressStageSchema,
  percent: z.number().min(0).max(100),
  message: z.string(),
  error: z
    .object({
      code: z.string(),
      details: z.string().optional(),
    })
    .optional(),
});
export type ProgressEvent = z.infer<typeof ProgressEventSchema>;

/**
 * Triangulated geometry for browser rendering.
 * Flat arrays so transfer over JSON is compact and direct to
 * THREE.BufferGeometry attributes.
 */
export const TriMeshSchema = z.object({
  vertices: z.array(z.number()),
  indices: z.array(z.number()),
});
export type TriMesh = z.infer<typeof TriMeshSchema>;

/**
 * Part classification kinds.
 * The CAD service may emit "unknown" when heuristics cannot decide.
 */
export const PartKindSchema = z.enum(["panel", "connector", "other", "unknown"]);
export type PartKind = z.infer<typeof PartKindSchema>;

/**
 * A group of identical small parts (e.g. 12× screw) returned by the CAD service.
 * `id` is a stable group identifier used across endpoints.
 *
 * The 3D viewer prefers `instanceMeshes` so every physical copy is rendered
 * at its real world position; `mesh` is kept as the representative (equal to
 * `instanceMeshes[0]`) for the single-part inspect view.
 */
export const Part2DSchema = z.object({
  id: z.string().min(1),
  kind: PartKindSchema,
  quantity: z.number().int().min(1),
  dims: z.array(z.number()).length(3),
  volume: z.number().min(0),
  svg: z.string(),
  mesh: TriMeshSchema.nullable().optional(),
  instanceMeshes: z.array(TriMeshSchema).optional(),
});
export type Part2D = z.infer<typeof Part2DSchema>;

/**
 * Result of POST /api/step/upload.
 * Returned once CAD has triangulated and extracted parts.
 */
export const UploadResultSchema = z.object({
  jobId: z.string().min(1),
  fileName: z.string(),
  fileSize: z.number().int().min(0),
  mesh: TriMeshSchema,
  parts: z.array(Part2DSchema),
});
export type UploadResult = z.infer<typeof UploadResultSchema>;

/**
 * A single assembly step.
 *
 * Shape matches requirements.md:
 *   - 1–2 new parts introduced per step (partIndices)
 *   - previously-assembled parts stay as context (contextPartIndices)
 *   - indices reference positions in the UploadResult.parts array
 */
export const AssemblyStepSchema = z.object({
  stepNumber: z.number().int().min(1),
  title: z.string(),
  description: z.string(),
  partIndices: z.array(z.number().int().min(0)).min(1).max(2),
  partRoles: z.record(z.string(), z.string()).optional(),
  contextPartIndices: z.array(z.number().int().min(0)),
});
export type AssemblyStep = z.infer<typeof AssemblyStepSchema>;

/**
 * Subset of step data the LLM is asked to produce.
 * We keep this narrow so validation is strict — indices/order are
 * re-numbered on the server to guarantee a sane sequence.
 */
export const AiAssemblyStepSchema = z.object({
  title: z.string().min(1).max(80),
  description: z.string().min(1).max(400),
  partIndices: z.array(z.number().int().min(0)).min(1).max(2),
  partRoles: z.record(z.string(), z.string()).optional(),
});
export type AiAssemblyStep = z.infer<typeof AiAssemblyStepSchema>;

export const AiAssemblyPlanSchema = z.object({
  steps: z.array(AiAssemblyStepSchema).min(1).max(30),
});
export type AiAssemblyPlan = z.infer<typeof AiAssemblyPlanSchema>;

/**
 * Rendered SVG for a single assembly step (from CAD service).
 */
export const StepSvgSchema = z.object({
  stepNumber: z.number().int().min(1),
  svg: z.string(),
});
export type StepSvg = z.infer<typeof StepSvgSchema>;

/**
 * Request body for POST /api/step/assembly-analysis.
 *
 *   - previewOnly=true → fast "whole furniture" SVG only
 *   - previewOnly=false → parts list required; server runs AI + renders step SVGs
 */
export const AssemblyAnalysisRequestSchema = z.object({
  jobId: z.string().min(1),
  previewOnly: z.boolean().default(false),
  parts: z.array(Part2DSchema).optional(),
});
export type AssemblyAnalysisRequest = z.infer<typeof AssemblyAnalysisRequestSchema>;

/**
 * Response for the preview flow.
 */
export const PreviewAnalysisResultSchema = z.object({
  jobId: z.string().min(1),
  previewOnly: z.literal(true),
  previewSvg: z.string(),
});
export type PreviewAnalysisResult = z.infer<typeof PreviewAnalysisResultSchema>;

/**
 * Response for the full assembly flow (AI-generated steps + per-step SVGs).
 */
export const FullAnalysisResultSchema = z.object({
  jobId: z.string().min(1),
  previewOnly: z.literal(false),
  steps: z.array(AssemblyStepSchema),
  stepSvgs: z.array(StepSvgSchema),
});
export type FullAnalysisResult = z.infer<typeof FullAnalysisResultSchema>;

export const AssemblyAnalysisResultSchema = z.union([
  PreviewAnalysisResultSchema,
  FullAnalysisResultSchema,
]);
export type AssemblyAnalysisResult = z.infer<typeof AssemblyAnalysisResultSchema>;

/**
 * GET /api/job/[jobId] — hydrate a job after a page refresh or from a share link.
 */
export const JobSummarySchema = z.object({
  jobId: z.string().min(1),
  fileName: z.string(),
  fileSize: z.number().int().min(0),
  createdAt: z.string(), // ISO
  parts: z.array(Part2DSchema),
  steps: z.array(AssemblyStepSchema).optional(),
  stepSvgs: z.array(StepSvgSchema).optional(),
});
export type JobSummary = z.infer<typeof JobSummarySchema>;

/**
 * CAD-service DTOs (Python side owns these; web validates responses with them).
 */
export const CadStepSvgRequestSchema = z.object({
  jobId: z.string().min(1),
  previewOnly: z.boolean(),
  steps: z
    .array(
      z.object({
        stepNumber: z.number().int().min(1),
        partIndices: z.array(z.number().int().min(0)).min(1).max(2),
        contextPartIndices: z.array(z.number().int().min(0)),
      }),
    )
    .optional(),
});
export type CadStepSvgRequest = z.infer<typeof CadStepSvgRequestSchema>;

export const CadAssemblyAnalysisResponseSchema = z.object({
  jobId: z.string().min(1),
  previewSvg: z.string().optional(),
  stepSvgs: z.array(StepSvgSchema).optional(),
});
export type CadAssemblyAnalysisResponse = z.infer<typeof CadAssemblyAnalysisResponseSchema>;
