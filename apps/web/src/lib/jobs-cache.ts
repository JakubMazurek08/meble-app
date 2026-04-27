import type {
  AssemblyStep,
  JobSummary,
  Part2D,
  StepSvg,
} from "@meble/shared";

import { prisma } from "./db";

/**
 * Job persistence layer.
 *
 * Writes go to Postgres (via Prisma) with an in-memory mirror so reads stay
 * fast and the app keeps working if the DB is briefly unavailable. This
 * module hides that detail from the routes — they just `await` these helpers.
 */

type JobRecord = {
  jobId: string;
  fileName: string;
  fileSize: number;
  createdAt: string;
  parts: Part2D[];
  steps?: AssemblyStep[];
  stepSvgs?: StepSvg[];
  previewSvg?: string;
};

const memory = new Map<string, JobRecord>();

function errMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

export async function saveJobUpload(args: {
  jobId: string;
  fileName: string;
  fileSize: number;
  parts: Part2D[];
}): Promise<void> {
  const { jobId, fileName, fileSize, parts } = args;

  // 1) Update in-memory mirror first so subsequent reads don't depend on DB.
  const existing = memory.get(jobId);
  memory.set(jobId, {
    jobId,
    fileName,
    fileSize,
    createdAt: existing?.createdAt ?? new Date().toISOString(),
    parts,
    ...(existing?.steps ? { steps: existing.steps } : {}),
    ...(existing?.stepSvgs ? { stepSvgs: existing.stepSvgs } : {}),
    ...(existing?.previewSvg ? { previewSvg: existing.previewSvg } : {}),
  });

  // 2) Persist to DB; log & swallow errors so the request still succeeds.
  try {
    await prisma.$transaction(async (tx) => {
      await tx.job.upsert({
        where: { id: jobId },
        create: { id: jobId, fileName, fileSize },
        update: { fileName, fileSize },
      });
      await tx.part.deleteMany({ where: { jobId } });
      if (parts.length > 0) {
        await tx.part.createMany({
          data: parts.map((p, idx) => ({
            jobId,
            groupIndex: idx,
            groupId: p.id,
            kind: p.kind,
            quantity: p.quantity,
            dims: p.dims,
            volume: p.volume,
            svg: p.svg,
          })),
        });
      }
    });
  } catch (e) {
    console.warn("[jobs-cache] saveJobUpload DB write failed:", errMessage(e));
  }
}

export async function saveJobAssembly(args: {
  jobId: string;
  steps?: AssemblyStep[];
  stepSvgs?: StepSvg[];
  previewSvg?: string;
}): Promise<void> {
  const { jobId, steps, stepSvgs, previewSvg } = args;

  const existing = memory.get(jobId);
  if (existing) {
    memory.set(jobId, {
      ...existing,
      ...(steps ? { steps } : {}),
      ...(stepSvgs ? { stepSvgs } : {}),
      ...(previewSvg ? { previewSvg } : {}),
    });
  }

  if (!steps && !stepSvgs) return;

  try {
    await prisma.$transaction(async (tx) => {
      // Ensure the job row exists (previewSvg alone may beat upload in races).
      await tx.job.upsert({
        where: { id: jobId },
        create: {
          id: jobId,
          fileName: existing?.fileName ?? "unknown",
          fileSize: existing?.fileSize ?? 0,
        },
        update: {},
      });

      if (steps) {
        await tx.assemblyStep.deleteMany({ where: { jobId } });
        if (steps.length > 0) {
          const svgByStep = new Map((stepSvgs ?? []).map((s) => [s.stepNumber, s.svg]));
          await tx.assemblyStep.createMany({
            data: steps.map((s) => ({
              jobId,
              stepNumber: s.stepNumber,
              title: s.title,
              description: s.description,
              partIndices: s.partIndices,
              contextPartIndices: s.contextPartIndices,
              partRoles: s.partRoles ?? undefined,
              svg: svgByStep.get(s.stepNumber) ?? null,
            })),
          });
        }
      } else if (stepSvgs) {
        for (const s of stepSvgs) {
          await tx.assemblyStep.updateMany({
            where: { jobId, stepNumber: s.stepNumber },
            data: { svg: s.svg },
          });
        }
      }
    });
  } catch (e) {
    console.warn("[jobs-cache] saveJobAssembly DB write failed:", errMessage(e));
  }
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

async function hydrateFromDb(jobId: string): Promise<JobRecord | undefined> {
  try {
    const row = await prisma.job.findUnique({
      where: { id: jobId },
      include: {
        parts: { orderBy: { groupIndex: "asc" } },
        steps: { orderBy: { stepNumber: "asc" } },
      },
    });
    if (!row) return undefined;

    const parts: Part2D[] = row.parts.map((p) => ({
      id: p.groupId,
      kind: p.kind as Part2D["kind"],
      quantity: p.quantity,
      dims: p.dims as number[],
      volume: p.volume,
      svg: p.svg,
    }));

    const steps: AssemblyStep[] | undefined = row.steps.length
      ? row.steps.map((s) => ({
          stepNumber: s.stepNumber,
          title: s.title,
          description: s.description,
          partIndices: s.partIndices as number[],
          contextPartIndices: s.contextPartIndices as number[],
          ...(s.partRoles
            ? { partRoles: s.partRoles as Record<string, string> }
            : {}),
        }))
      : undefined;

    const stepSvgs: StepSvg[] | undefined = row.steps.some((s) => s.svg)
      ? row.steps
          .filter((s) => s.svg)
          .map((s) => ({ stepNumber: s.stepNumber, svg: s.svg ?? "" }))
      : undefined;

    return {
      jobId: row.id,
      fileName: row.fileName,
      fileSize: row.fileSize,
      createdAt: row.createdAt.toISOString(),
      parts,
      ...(steps ? { steps } : {}),
      ...(stepSvgs ? { stepSvgs } : {}),
    };
  } catch (e) {
    console.warn("[jobs-cache] hydrateFromDb failed:", errMessage(e));
    return undefined;
  }
}

export async function getJob(jobId: string): Promise<JobRecord | undefined> {
  const cached = memory.get(jobId);
  if (cached) return cached;
  const db = await hydrateFromDb(jobId);
  if (db) memory.set(jobId, db);
  return db;
}

export async function getJobSummary(jobId: string): Promise<JobSummary | undefined> {
  const j = await getJob(jobId);
  if (!j) return undefined;
  return {
    jobId: j.jobId,
    fileName: j.fileName,
    fileSize: j.fileSize,
    createdAt: j.createdAt,
    parts: j.parts,
    ...(j.steps ? { steps: j.steps } : {}),
    ...(j.stepSvgs ? { stepSvgs: j.stepSvgs } : {}),
  };
}
