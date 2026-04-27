"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useState, Suspense } from "react";

import type {
  AssemblyStep,
  JobSummary,
  Part2D,
  ProgressEvent,
  StepSvg,
} from "@meble/shared";

type Phase =
  | { kind: "loading-job" }
  | { kind: "idle" }
  | { kind: "preview-loading" }
  | { kind: "analyzing" }
  | { kind: "ready" }
  | { kind: "error"; message: string };

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  return `${mb.toFixed(1)} MB`;
}

function roleFor(step: AssemblyStep, idx: number): string | undefined {
  if (!step.partRoles) return undefined;
  return step.partRoles[String(idx)] ?? step.partRoles[String(idx) as keyof typeof step.partRoles];
}

function AssemblyView() {
  const searchParams = useSearchParams();
  const jobId = searchParams.get("jobId") ?? "";

  const [phase, setPhase] = useState<Phase>(
    jobId ? { kind: "loading-job" } : { kind: "error", message: "No jobId in URL." },
  );
  const [job, setJob] = useState<JobSummary | null>(null);
  const [progress, setProgress] = useState<ProgressEvent | null>(null);
  const [previewSvg, setPreviewSvg] = useState<string | null>(null);
  const [steps, setSteps] = useState<AssemblyStep[] | null>(null);
  const [stepSvgs, setStepSvgs] = useState<StepSvg[] | null>(null);
  const [activeStep, setActiveStep] = useState(0);

  // Load job summary from server cache.
  useEffect(() => {
    if (!jobId) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`/api/job/${encodeURIComponent(jobId)}`);
        if (!res.ok) {
          throw new Error(`Job not found (${res.status}).`);
        }
        const data = (await res.json()) as JobSummary;
        if (cancelled) return;
        setJob(data);
        if (data.steps && data.stepSvgs) {
          setSteps(data.steps);
          setStepSvgs(data.stepSvgs);
          setPhase({ kind: "ready" });
        } else {
          setPhase({ kind: "idle" });
        }
      } catch (e) {
        if (cancelled) return;
        setPhase({
          kind: "error",
          message: e instanceof Error ? e.message : "Failed to load job.",
        });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [jobId]);

  // Subscribe to progress while any server work is in flight.
  useEffect(() => {
    const inFlight = phase.kind === "analyzing" || phase.kind === "preview-loading";
    if (!inFlight || !jobId) return;
    const es = new EventSource(`/api/progress/${encodeURIComponent(jobId)}/stream`);
    const onMessage = (ev: MessageEvent) => {
      try {
        setProgress(JSON.parse(ev.data as string) as ProgressEvent);
      } catch {
        /* ignore */
      }
    };
    es.addEventListener("message", onMessage as EventListener);
    return () => {
      es.removeEventListener("message", onMessage as EventListener);
      es.close();
    };
  }, [jobId, phase.kind]);

  const generatePreview = useCallback(async () => {
    if (!jobId) return;
    setPhase({ kind: "preview-loading" });
    setProgress(null);
    try {
      const res = await fetch("/api/step/assembly-analysis", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jobId, previewOnly: true }),
      });
      if (!res.ok) {
        const text = await res.text();
        throw new Error(text || `Preview failed (${res.status})`);
      }
      const data = (await res.json()) as { previewSvg?: string };
      if (!data.previewSvg) throw new Error("Preview SVG missing in response.");
      setPreviewSvg(data.previewSvg);
      setPhase({ kind: job && job.steps && job.steps.length > 0 ? "ready" : "idle" });
    } catch (e) {
      setPhase({
        kind: "error",
        message: e instanceof Error ? e.message : "Preview failed.",
      });
    }
  }, [jobId, job]);

  const generateFullAssembly = useCallback(async () => {
    if (!jobId || !job) return;
    setPhase({ kind: "analyzing" });
    setProgress(null);
    try {
      const res = await fetch("/api/step/assembly-analysis", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jobId, previewOnly: false, parts: job.parts }),
      });
      if (!res.ok) {
        const text = await res.text();
        throw new Error(text || `Assembly analysis failed (${res.status})`);
      }
      const data = (await res.json()) as {
        steps: AssemblyStep[];
        stepSvgs: StepSvg[];
      };
      setSteps(data.steps);
      setStepSvgs(data.stepSvgs);
      setActiveStep(0);
      setPhase({ kind: "ready" });
    } catch (e) {
      setPhase({
        kind: "error",
        message: e instanceof Error ? e.message : "Assembly analysis failed.",
      });
    }
  }, [jobId, job]);

  const currentStep = steps?.[activeStep] ?? null;
  const currentSvg = useMemo(() => {
    if (!stepSvgs || !currentStep) return null;
    return stepSvgs.find((s) => s.stepNumber === currentStep.stepNumber) ?? null;
  }, [stepSvgs, currentStep]);

  const partsByIndex = useCallback(
    (indices: number[]): Part2D[] => {
      if (!job) return [];
      return indices
        .map((i) => job.parts[i])
        .filter((p): p is Part2D => Boolean(p));
    },
    [job],
  );

  return (
    <div className="min-h-dvh bg-zinc-50 text-zinc-950">
      <main className="flex min-h-dvh flex-col">
        <header className="flex items-start justify-between gap-4 border-b border-zinc-200 bg-white/80 px-6 py-5 backdrop-blur">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight">Assembly instructions</h1>
            <p className="text-sm text-zinc-600">
              Job <span className="font-mono">{jobId || "(none)"}</span>
              {job ? (
                <span className="ml-2 text-zinc-500">
                  · {job.fileName} ({formatBytes(job.fileSize)}) · {job.parts.length} part group(s)
                </span>
              ) : null}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Link
              href={{ pathname: "/" }}
              className="inline-flex h-9 items-center rounded-lg border border-zinc-200 bg-white px-3 text-sm font-medium text-zinc-800 hover:bg-zinc-100"
            >
              ← Back
            </Link>
            {steps && steps.length ? (
              <Link
                href={{ pathname: "/assembly/print", query: { jobId } }}
                target="_blank"
                className="inline-flex h-9 items-center rounded-lg bg-zinc-900 px-3 text-sm font-medium text-white hover:bg-zinc-800"
              >
                Export PDF
              </Link>
            ) : null}
          </div>
        </header>

        <section className="flex flex-1 flex-col lg:flex-row">
          <div className="flex-1 p-4 lg:p-6">
            <div className="grid h-full gap-4">
              <div className="flex min-h-[520px] flex-1 items-center justify-center overflow-hidden rounded-xl border border-zinc-200 bg-white p-6">
                {phase.kind === "loading-job" ? (
                  <div className="text-sm text-zinc-600">Loading job…</div>
                ) : phase.kind === "error" ? (
                  <div className="max-w-md rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-900">
                    {phase.message}
                  </div>
                ) : currentSvg ? (
                  <div
                    className="h-full w-full"
                    dangerouslySetInnerHTML={{ __html: currentSvg.svg }}
                  />
                ) : previewSvg ? (
                  <div
                    className="h-full w-full"
                    dangerouslySetInnerHTML={{ __html: previewSvg }}
                  />
                ) : (
                  <div className="max-w-md text-center text-sm text-zinc-600">
                    <p className="font-medium">Generate to see step SVGs here.</p>
                    <p className="mt-1 text-zinc-500">
                      Start with a quick preview or run the full assembly plan.
                    </p>
                  </div>
                )}
              </div>
            </div>
          </div>

          <aside className="w-full border-t border-zinc-200 bg-white lg:w-[440px] lg:border-l lg:border-t-0">
            <div className="flex h-full flex-col gap-4 p-4 lg:p-6">
              <div className="grid gap-3">
                <button
                  type="button"
                  onClick={generatePreview}
                  disabled={phase.kind === "analyzing" || phase.kind === "preview-loading" || !jobId}
                  className="inline-flex h-10 items-center justify-center rounded-lg border border-zinc-200 bg-white px-3 text-sm font-medium text-zinc-900 hover:bg-zinc-50 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {phase.kind === "preview-loading" ? "Rendering preview…" : "Quick preview SVG"}
                </button>
                <button
                  type="button"
                  onClick={generateFullAssembly}
                  disabled={phase.kind === "analyzing" || phase.kind === "preview-loading" || !job}
                  className="inline-flex h-10 items-center justify-center rounded-lg bg-zinc-900 px-3 text-sm font-medium text-white hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {phase.kind === "analyzing"
                    ? "Planning with AI…"
                    : steps
                      ? "Re-run full assembly"
                      : "Generate full assembly (AI)"}
                </button>
              </div>

              {phase.kind === "analyzing" || phase.kind === "preview-loading" ? (
                <div className="rounded-xl border border-zinc-200 bg-zinc-50 p-4">
                  <div className="text-sm font-semibold">Progress</div>
                  <div className="mt-2 flex items-center justify-between gap-4 text-xs text-zinc-700">
                    <span className="font-mono">{progress?.stage ?? "—"}</span>
                    <span>{progress ? `${progress.percent}%` : "—"}</span>
                  </div>
                  <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-zinc-200">
                    <div
                      className="h-full rounded-full bg-zinc-900 transition-all"
                      style={{ width: `${Math.max(0, Math.min(100, progress?.percent ?? 0))}%` }}
                    />
                  </div>
                  <p className="mt-2 text-xs text-zinc-600">{progress?.message ?? "Starting…"}</p>
                </div>
              ) : null}

              {steps && steps.length ? (
                <>
                  <div className="rounded-xl border border-zinc-200 bg-white">
                    <div className="flex items-center justify-between border-b border-zinc-200 px-4 py-3">
                      <div className="text-sm font-semibold">
                        Step {activeStep + 1} of {steps.length}
                      </div>
                      <div className="flex gap-1">
                        <button
                          type="button"
                          onClick={() => setActiveStep((i) => Math.max(0, i - 1))}
                          disabled={activeStep === 0}
                          className="h-8 rounded-md border border-zinc-200 bg-white px-2 text-xs font-medium hover:bg-zinc-50 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          Prev
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setActiveStep((i) => Math.min(steps.length - 1, i + 1))
                          }
                          disabled={activeStep >= steps.length - 1}
                          className="h-8 rounded-md border border-zinc-200 bg-white px-2 text-xs font-medium hover:bg-zinc-50 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          Next
                        </button>
                      </div>
                    </div>
                    {currentStep ? (
                      <div className="px-4 py-3 text-sm">
                        <div className="font-semibold">{currentStep.title}</div>
                        <p className="mt-1 text-zinc-700">{currentStep.description}</p>
                        <div className="mt-3 grid gap-2">
                          <div className="text-xs font-semibold uppercase tracking-wide text-zinc-500">
                            New parts
                          </div>
                          <div className="grid gap-2">
                            {partsByIndex(currentStep.partIndices).map((p, i) => {
                              const idx = currentStep.partIndices[i];
                              const role =
                                idx !== undefined ? roleFor(currentStep, idx) : undefined;
                              return (
                                <div
                                  key={p.id}
                                  className="flex items-center justify-between rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2"
                                >
                                  <div>
                                    <div className="text-sm font-medium">
                                      [{idx}] {p.kind} ×{p.quantity}
                                    </div>
                                    {role ? (
                                      <div className="text-xs text-zinc-600">{role}</div>
                                    ) : null}
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                          {currentStep.contextPartIndices.length ? (
                            <>
                              <div className="mt-2 text-xs font-semibold uppercase tracking-wide text-zinc-500">
                                Already assembled (context)
                              </div>
                              <div className="text-xs text-zinc-700">
                                {currentStep.contextPartIndices.map((idx) => `[${idx}]`).join(" ")}
                              </div>
                            </>
                          ) : null}
                        </div>
                      </div>
                    ) : null}
                  </div>

                  <div className="rounded-xl border border-zinc-200 bg-white">
                    <div className="border-b border-zinc-200 px-4 py-3 text-sm font-semibold">
                      All steps
                    </div>
                    <div className="max-h-[30dvh] overflow-auto p-2">
                      <ol className="grid gap-1">
                        {steps.map((s, i) => (
                          <li key={s.stepNumber}>
                            <button
                              type="button"
                              onClick={() => setActiveStep(i)}
                              className={[
                                "w-full rounded-md px-2 py-1.5 text-left text-sm hover:bg-zinc-100",
                                i === activeStep ? "bg-zinc-100 font-medium" : "",
                              ].join(" ")}
                            >
                              <span className="mr-2 font-mono text-xs text-zinc-500">
                                {s.stepNumber.toString().padStart(2, "0")}
                              </span>
                              {s.title}
                            </button>
                          </li>
                        ))}
                      </ol>
                    </div>
                  </div>
                </>
              ) : null}
            </div>
          </aside>
        </section>
      </main>
    </div>
  );
}

export default function AssemblyPage() {
  return (
    <Suspense fallback={<div className="p-6 text-sm text-zinc-600">Loading…</div>}>
      <AssemblyView />
    </Suspense>
  );
}
