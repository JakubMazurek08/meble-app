"use client";

import { useSearchParams } from "next/navigation";
import { Suspense, useEffect, useMemo, useState } from "react";

import type { JobSummary, Part2D, StepSvg } from "@meble/shared";

import "./print.css";

type LoadState =
  | { kind: "loading" }
  | { kind: "ready"; job: JobSummary }
  | { kind: "error"; message: string };

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  return `${mb.toFixed(1)} MB`;
}

function PrintView() {
  const searchParams = useSearchParams();
  const jobId = searchParams.get("jobId") ?? "";
  const autoPrint = searchParams.get("autoPrint") !== "0";

  const [state, setState] = useState<LoadState>(
    jobId ? { kind: "loading" } : { kind: "error", message: "No jobId in URL." },
  );

  useEffect(() => {
    if (!jobId) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`/api/job/${encodeURIComponent(jobId)}`);
        if (!res.ok) throw new Error(`Job not found (${res.status}).`);
        const job = (await res.json()) as JobSummary;
        if (cancelled) return;
        setState({ kind: "ready", job });
      } catch (e) {
        if (cancelled) return;
        setState({
          kind: "error",
          message: e instanceof Error ? e.message : "Failed to load job.",
        });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [jobId]);

  const stepSvgByNumber = useMemo(() => {
    if (state.kind !== "ready") return new Map<number, StepSvg>();
    const map = new Map<number, StepSvg>();
    for (const s of state.job.stepSvgs ?? []) map.set(s.stepNumber, s);
    return map;
  }, [state]);

  // Optionally trigger the browser's print dialog once everything has rendered.
  useEffect(() => {
    if (!autoPrint || state.kind !== "ready") return;
    // Wait a tick so SVGs are painted.
    const id = setTimeout(() => {
      try {
        window.print();
      } catch {
        /* ignore */
      }
    }, 400);
    return () => clearTimeout(id);
  }, [autoPrint, state]);

  if (state.kind === "loading") {
    return <div className="status">Loading job…</div>;
  }
  if (state.kind === "error") {
    return <div className="status error">{state.message}</div>;
  }

  const { job } = state;
  const partsById = new Map(job.parts.map((p) => [p.id, p] as const));
  const findPart = (index: number): Part2D | undefined => job.parts[index];

  return (
    <div className="sheet-root">
      <div className="no-print controls">
        <button type="button" onClick={() => window.print()} className="print-btn">
          Print / Save as PDF
        </button>
        <a href={`/assembly?jobId=${encodeURIComponent(job.jobId)}`} className="back-link">
          ← Back to assembly
        </a>
      </div>

      {/* --------------------- Cover page --------------------- */}
      <section className="page cover">
        <div className="cover-inner">
          <div className="cover-kicker">Assembly instructions</div>
          <h1 className="cover-title">{job.fileName}</h1>
          <div className="cover-meta">
            <div>
              <span className="label">Job</span>
              <span className="mono">{job.jobId}</span>
            </div>
            <div>
              <span className="label">File size</span>
              <span>{formatBytes(job.fileSize)}</span>
            </div>
            <div>
              <span className="label">Part groups</span>
              <span>{job.parts.length}</span>
            </div>
            <div>
              <span className="label">Steps</span>
              <span>{job.steps?.length ?? 0}</span>
            </div>
            <div>
              <span className="label">Generated</span>
              <span>{new Date(job.createdAt).toLocaleString()}</span>
            </div>
          </div>
        </div>
      </section>

      {/* -------------------- Parts inventory -------------------- */}
      <section className="page parts">
        <header className="page-header">
          <div className="kicker">Parts inventory</div>
          <h2>{job.parts.length} group{job.parts.length === 1 ? "" : "s"}</h2>
        </header>
        <div className="parts-grid">
          {job.parts.map((p, idx) => (
            <div key={p.id} className="part-card">
              <div className="part-svg" dangerouslySetInnerHTML={{ __html: p.svg }} />
              <div className="part-meta">
                <div className="part-title">
                  <span className="part-idx">[{idx}]</span>
                  <span className="part-kind">{p.kind}</span>
                  <span className="part-qty">×{p.quantity}</span>
                </div>
                <div className="part-dims">
                  {p.dims.map((d) => d.toFixed(1)).join(" × ")} mm
                </div>
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* -------------------- Step pages -------------------- */}
      {(job.steps ?? []).map((step) => {
        const svg = stepSvgByNumber.get(step.stepNumber);
        const newParts = step.partIndices
          .map((i) => ({ i, p: findPart(i) }))
          .filter((x): x is { i: number; p: Part2D } => Boolean(x.p));
        return (
          <section key={step.stepNumber} className="page step">
            <header className="page-header">
              <div className="kicker">Step {step.stepNumber}</div>
              <h2>{step.title}</h2>
            </header>
            <div className="step-svg">
              {svg ? (
                <div dangerouslySetInnerHTML={{ __html: svg.svg }} />
              ) : (
                <div className="status">No SVG for this step.</div>
              )}
            </div>
            <p className="step-description">{step.description}</p>
            <div className="step-parts">
              <div className="section-title">New parts</div>
              <ul>
                {newParts.map(({ i, p }) => {
                  const role = step.partRoles?.[String(i)];
                  return (
                    <li key={p.id}>
                      <span className="part-idx">[{i}]</span>{" "}
                      <span className="part-kind">{p.kind}</span>{" "}
                      <span className="part-qty">×{p.quantity}</span>
                      {role ? <span className="part-role"> — {role}</span> : null}
                    </li>
                  );
                })}
              </ul>
            </div>
            {step.contextPartIndices.length ? (
              <div className="step-context">
                <div className="section-title">Already assembled</div>
                <div className="context-list">
                  {step.contextPartIndices.map((i) => (
                    <span key={i} className="chip">
                      [{i}] {partsById.get(`group_${i}`)?.kind ?? findPart(i)?.kind ?? "?"}
                    </span>
                  ))}
                </div>
              </div>
            ) : null}
          </section>
        );
      })}
    </div>
  );
}

export default function PrintPage() {
  return (
    <Suspense fallback={<div className="status">Loading…</div>}>
      <PrintView />
    </Suspense>
  );
}
