"use client";

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";

import type { Part2D, ProgressEvent, TriMesh, UploadResult } from "@meble/shared";
import { ModelViewer, type PartMesh } from "@/components/ModelViewer";

type UploadState =
  | { kind: "idle" }
  | { kind: "validating" }
  | { kind: "uploading"; fileName: string }
  | { kind: "done"; jobId: string }
  | { kind: "error"; message: string };

const MAX_FILE_BYTES = 50 * 1024 * 1024;
const ACCEPTED_EXTENSIONS = [".step", ".stp"] as const;

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  return `${mb.toFixed(1)} MB`;
}

function isAcceptedFileName(name: string): boolean {
  const lower = name.toLowerCase();
  return (ACCEPTED_EXTENSIONS as readonly string[]).some((ext) => lower.endsWith(ext));
}

async function uploadStepFile(file: File): Promise<UploadResult> {
  const form = new FormData();
  form.set("file", file);

  const res = await fetch("/api/step/upload", {
    method: "POST",
    body: form,
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(text || `Upload failed (${res.status})`);
  }

  return (await res.json()) as UploadResult;
}

export default function Home() {
  const [uploadState, setUploadState] = useState<UploadState>({ kind: "idle" });
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [progress, setProgress] = useState<ProgressEvent | null>(null);
  const [mesh, setMesh] = useState<TriMesh | null>(null);
  const [backendInfo, setBackendInfo] = useState<{ fileName?: string; fileSize?: number } | null>(null);
  const [parts, setParts] = useState<Part2D[] | null>(null);
  const [selectedPartId, setSelectedPartId] = useState<string | null>(null);
  const [explode, setExplode] = useState(0);

  const activeJobId = uploadState.kind === "done" ? uploadState.jobId : null;

  const fileSummary = useMemo(() => {
    if (!selectedFile) return null;
    return {
      name: selectedFile.name,
      size: selectedFile.size,
      sizeLabel: formatBytes(selectedFile.size),
      accepted: isAcceptedFileName(selectedFile.name),
      withinLimit: selectedFile.size <= MAX_FILE_BYTES,
    };
  }, [selectedFile]);

  useEffect(() => {
    if (!activeJobId) return;

    const es = new EventSource(`/api/progress/${encodeURIComponent(activeJobId)}/stream`);
    const onMessage = (ev: MessageEvent) => {
      try {
        const parsed = JSON.parse(ev.data as string) as ProgressEvent;
        setProgress(parsed);
      } catch {
        // ignore malformed events
      }
    };

    es.addEventListener("message", onMessage as EventListener);
    es.addEventListener("error", () => {
      // If the SSE connection drops, keep UI usable; user can retry by re-uploading.
    });

    return () => {
      es.removeEventListener("message", onMessage as EventListener);
      es.close();
    };
  }, [activeJobId]);

  async function onUpload() {
    setUploadState({ kind: "validating" });
    setMesh(null);
    setBackendInfo(null);
    setParts(null);
    setSelectedPartId(null);
    setExplode(0);

    if (!selectedFile) {
      setUploadState({ kind: "error", message: "Please choose a .step/.stp file first." });
      return;
    }

    if (!isAcceptedFileName(selectedFile.name)) {
      setUploadState({
        kind: "error",
        message: `Unsupported file type. Accepted: ${ACCEPTED_EXTENSIONS.join(", ")}`,
      });
      return;
    }

    if (selectedFile.size > MAX_FILE_BYTES) {
      setUploadState({
        kind: "error",
        message: `File is too large (${formatBytes(
          selectedFile.size,
        )}). Limit is ${formatBytes(MAX_FILE_BYTES)}.`,
      });
      return;
    }

    setUploadState({ kind: "uploading", fileName: selectedFile.name });
    try {
      const res = await uploadStepFile(selectedFile);
      setProgress(null);
      setMesh(res.mesh);
      setBackendInfo({ fileName: res.fileName, fileSize: res.fileSize });
      setParts(res.parts);
      setUploadState({ kind: "done", jobId: res.jobId });
    } catch (e) {
      setUploadState({
        kind: "error",
        message: e instanceof Error ? e.message : "Upload failed.",
      });
    }
  }

  const meshStats = useMemo(() => {
    if (!mesh) return null;
    const vertexCount = Math.floor(mesh.vertices.length / 3);
    const triangleCount = Math.floor(mesh.indices.length / 3);
    return { vertexCount, triangleCount };
  }, [mesh]);

  const selectedPart = useMemo(() => {
    if (!parts || !selectedPartId) return null;
    return parts.find((p) => p.id === selectedPartId) ?? null;
  }, [parts, selectedPartId]);

  // Per-part meshes for the exploded view (only when NOT inspecting a single part).
  // Every physical instance in the group is rendered, so a ×12 screw group
  // appears as 12 meshes at their real world positions.
  const partMeshes = useMemo<PartMesh[] | null>(() => {
    if (selectedPart || !parts) return null;
    const usable: PartMesh[] = [];
    for (const p of parts) {
      // Prefer the full instances array; fall back to the representative mesh
      // when the backend didn't include instanceMeshes (older responses).
      const meshes: TriMesh[] = (p.instanceMeshes ?? []).filter(
        (m): m is TriMesh => Boolean(m && m.vertices.length > 0),
      );
      if (meshes.length === 0 && p.mesh && p.mesh.vertices.length > 0) {
        meshes.push(p.mesh);
      }
      if (meshes.length > 0) usable.push({ id: p.id, kind: p.kind, meshes });
    }
    return usable.length > 0 ? usable : null;
  }, [parts, selectedPart]);

  const activeMesh = (selectedPart?.mesh ?? mesh) as TriMesh | null | undefined;
  const hasExplodeControls = partMeshes !== null && !selectedPart;

  return (
    <div className="min-h-dvh bg-zinc-50 text-zinc-950">
      <main className="flex min-h-dvh flex-col">
        <header className="flex items-start justify-between gap-4 border-b border-zinc-200 bg-white/80 px-6 py-5 backdrop-blur">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight">
              Meble — STEP to IKEA-style instructions
            </h1>
            <p className="text-sm text-zinc-600">
              Upload a <span className="font-medium">.step/.stp</span> file (max {formatBytes(MAX_FILE_BYTES)}). Next
              we’ll stream progress (SSE), render 3D, and generate parts + assembly steps.
            </p>
          </div>
          {activeJobId ? (
            <Link
              href={{ pathname: "/assembly", query: { jobId: activeJobId } }}
              className="mt-1 inline-flex h-9 items-center rounded-lg bg-zinc-900 px-4 text-sm font-medium text-white hover:bg-zinc-800"
            >
              Generate assembly →
            </Link>
          ) : null}
        </header>

        <section className="flex flex-1 flex-col lg:flex-row">
          <div className="flex-1 p-4 lg:p-6">
            <div className="h-[calc(100dvh-96px)] min-h-[520px]">
              {activeMesh || partMeshes ? (
                <div className="relative h-full">
                  {hasExplodeControls && partMeshes ? (
                    <ModelViewer
                      parts={partMeshes}
                      explode={explode}
                      onPartClick={(partId) => setSelectedPartId(partId)}
                    />
                  ) : activeMesh ? (
                    <ModelViewer mesh={activeMesh} />
                  ) : null}

                  {selectedPart ? (
                    <div className="pointer-events-none absolute left-3 top-3 flex items-center gap-2">
                      <div className="pointer-events-auto rounded-full border border-zinc-200 bg-white/90 px-3 py-1 text-xs text-zinc-800 backdrop-blur">
                        Inspecting: <span className="font-semibold">{selectedPart.kind}</span> ×{selectedPart.quantity}
                      </div>
                      <button
                        className="pointer-events-auto rounded-full border border-zinc-200 bg-white/90 px-3 py-1 text-xs font-medium text-zinc-800 backdrop-blur hover:bg-white"
                        onClick={() => setSelectedPartId(null)}
                      >
                        Back to full model
                      </button>
                    </div>
                  ) : null}

                  {hasExplodeControls ? (
                    <div className="pointer-events-none absolute right-3 top-3 flex flex-col items-end gap-2">
                      <div className="pointer-events-auto flex items-center gap-2 rounded-full border border-zinc-200 bg-white/90 px-3 py-1.5 text-xs font-medium text-zinc-800 shadow-sm backdrop-blur">
                        <button
                          type="button"
                          onClick={() => setExplode(explode > 0.5 ? 0 : 1)}
                          className="inline-flex h-6 items-center rounded-full bg-zinc-900 px-2.5 text-[11px] font-semibold text-white hover:bg-zinc-800"
                        >
                          {explode > 0.5 ? "Assemble" : "Explode"}
                        </button>
                        <label className="flex items-center gap-2 text-zinc-700">
                          <input
                            type="range"
                            min={0}
                            max={100}
                            value={Math.round(explode * 100)}
                            onChange={(e) => setExplode(Number(e.target.value) / 100)}
                            className="h-1 w-28 cursor-pointer accent-zinc-900"
                            aria-label="Explode amount"
                          />
                          <span className="tabular-nums text-[11px] text-zinc-500">
                            {Math.round(explode * 100)}%
                          </span>
                        </label>
                      </div>
                    </div>
                  ) : null}
                </div>
              ) : (
                <div className="flex h-full items-center justify-center rounded-xl border border-dashed border-zinc-300 bg-zinc-50 text-sm text-zinc-600">
                  Upload a file to see the 3D preview.
                </div>
              )}
            </div>
          </div>

          <aside className="w-full border-t border-zinc-200 bg-white lg:w-[420px] lg:border-l lg:border-t-0">
            <div className="flex h-full flex-col gap-4 p-4 lg:p-6">
              <div>
                <h2 className="text-lg font-semibold">Upload</h2>
                <p className="mt-1 text-sm text-zinc-600">Pick a STEP file to start a new processing job.</p>

                <div className="mt-4 grid gap-3">
                  <input
                    type="file"
                    accept={ACCEPTED_EXTENSIONS.join(",")}
                    onChange={(e) => {
                      const file = e.target.files?.[0] ?? null;
                      setSelectedFile(file);
                      setUploadState({ kind: "idle" });
                    }}
                    className="block w-full cursor-pointer rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm file:mr-3 file:rounded-md file:border-0 file:bg-zinc-900 file:px-3 file:py-2 file:text-sm file:font-medium file:text-white hover:file:bg-zinc-800"
                  />

                  {fileSummary ? (
                    <div className="rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-sm">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-medium">{fileSummary.name}</span>
                        <span className="text-zinc-600">{fileSummary.sizeLabel}</span>
                      </div>
                      <div className="mt-1 flex flex-wrap gap-2 text-xs">
                        <span
                          className={[
                            "rounded-full px-2 py-0.5",
                            fileSummary.accepted ? "bg-emerald-100 text-emerald-800" : "bg-rose-100 text-rose-800",
                          ].join(" ")}
                        >
                          {fileSummary.accepted ? "type ok" : "wrong type"}
                        </span>
                        <span
                          className={[
                            "rounded-full px-2 py-0.5",
                            fileSummary.withinLimit ? "bg-emerald-100 text-emerald-800" : "bg-rose-100 text-rose-800",
                          ].join(" ")}
                        >
                          {fileSummary.withinLimit ? "size ok" : "too large"}
                        </span>
                      </div>
                    </div>
                  ) : null}

                  <button
                    onClick={onUpload}
                    disabled={uploadState.kind === "validating" || uploadState.kind === "uploading"}
                    className="inline-flex h-11 items-center justify-center rounded-lg bg-zinc-900 px-4 text-sm font-medium text-white hover:bg-zinc-800 disabled:cursor-not-allowed disabled:bg-zinc-400"
                  >
                    {uploadState.kind === "uploading" ? "Uploading…" : "Start processing"}
                  </button>

                  {uploadState.kind === "error" ? (
                    <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-900">
                      {uploadState.message}
                    </div>
                  ) : null}

                  {uploadState.kind === "done" ? (
                    <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-900">
                      Job created: <span className="font-mono">{uploadState.jobId}</span>
                    </div>
                  ) : null}
                </div>
              </div>

              <div className="rounded-xl border border-zinc-200 bg-zinc-50 p-4">
                <div className="text-sm font-semibold">Processing status</div>
                <div className="mt-3 text-sm">
                  <div className="flex items-center justify-between">
                    <span className="font-medium">State</span>
                    <span className="font-mono text-xs text-zinc-700">{uploadState.kind}</span>
                  </div>
                  <div className="mt-2 flex items-center justify-between">
                    <span className="font-medium">Job</span>
                    <span className="font-mono text-xs text-zinc-700">
                      {uploadState.kind === "done" ? uploadState.jobId : "—"}
                    </span>
                  </div>
                  <div className="mt-2 flex items-center justify-between">
                    <span className="font-medium">Stage</span>
                    <span className="font-mono text-xs text-zinc-700">{progress?.stage ?? "—"}</span>
                  </div>
                  <div className="mt-2 flex items-center justify-between gap-4">
                    <span className="font-medium">Message</span>
                    <span className="text-xs text-zinc-700">{progress?.message ?? "—"}</span>
                  </div>
                </div>
                <div className="mt-4">
                  <div className="h-2 w-full overflow-hidden rounded-full bg-zinc-200">
                    <div
                      className={[
                        "h-full rounded-full bg-zinc-900 transition-all",
                        progress?.stage === "error" ? "bg-rose-600" : "",
                      ].join(" ")}
                      style={{ width: `${Math.max(0, Math.min(100, progress?.percent ?? 0))}%` }}
                    />
                  </div>
                  <p className="mt-2 text-xs text-zinc-600">{progress ? `${progress.percent}%` : "—"}</p>
                </div>
              </div>

              <div className="grid gap-3 md:grid-cols-2 lg:grid-cols-1">
                <div className="rounded-xl border border-zinc-200 bg-zinc-50 p-4">
                  <div className="text-sm font-semibold">Backend response</div>
                  <dl className="mt-2 grid gap-2 text-sm">
                    <div className="flex items-center justify-between gap-4">
                      <dt className="text-zinc-600">fileName</dt>
                      <dd className="font-mono text-xs text-zinc-800">{backendInfo?.fileName ?? "—"}</dd>
                    </div>
                    <div className="flex items-center justify-between gap-4">
                      <dt className="text-zinc-600">fileSize</dt>
                      <dd className="font-mono text-xs text-zinc-800">
                        {typeof backendInfo?.fileSize === "number" ? formatBytes(backendInfo.fileSize) : "—"}
                      </dd>
                    </div>
                  </dl>
                </div>

                <div className="rounded-xl border border-zinc-200 bg-zinc-50 p-4">
                  <div className="text-sm font-semibold">Mesh stats</div>
                  <dl className="mt-2 grid gap-2 text-sm">
                    <div className="flex items-center justify-between gap-4">
                      <dt className="text-zinc-600">vertices</dt>
                      <dd className="font-mono text-xs text-zinc-800">{meshStats ? meshStats.vertexCount : "—"}</dd>
                    </div>
                    <div className="flex items-center justify-between gap-4">
                      <dt className="text-zinc-600">triangles</dt>
                      <dd className="font-mono text-xs text-zinc-800">{meshStats ? meshStats.triangleCount : "—"}</dd>
                    </div>
                  </dl>
                </div>
              </div>

              <div className="rounded-xl border border-zinc-200 bg-white">
                <div className="border-b border-zinc-200 px-4 py-3">
                  <div className="text-sm font-semibold">Parts (Etap 2)</div>
                  <div className="mt-0.5 text-xs text-zinc-600">
                    Extracted solids, grouped small identical parts, and generated 2D SVG previews.
                  </div>
                </div>
                <div className="max-h-[38dvh] overflow-auto p-3">
                  {parts && parts.length ? (
                    <div className="grid gap-3">
                      {parts.map((p) => (
                        <button
                          key={p.id}
                          type="button"
                          onClick={() => setSelectedPartId(p.id)}
                          className={[
                            "w-full rounded-lg border bg-zinc-50 p-3 text-left transition hover:bg-zinc-100",
                            selectedPartId === p.id ? "border-zinc-900" : "border-zinc-200",
                          ].join(" ")}
                        >
                          <div className="flex items-start justify-between gap-3">
                            <div>
                              <div className="text-sm font-semibold">
                                {p.kind} <span className="text-zinc-500">×{p.quantity}</span>
                              </div>
                              <div className="mt-1 font-mono text-[11px] text-zinc-700">
                                dims: [{p.dims.map((d) => d.toFixed(2)).join(", ")}]
                              </div>
                              <div className="font-mono text-[11px] text-zinc-700">vol: {p.volume.toFixed(2)}</div>
                            </div>
                            <div className="flex h-16 w-16 shrink-0 items-center justify-center overflow-hidden rounded-md border border-zinc-200 bg-white">
                              <div
                                className="h-full w-full"
                                // SVG is produced server-side from CAD geometry (not user HTML)
                                dangerouslySetInnerHTML={{ __html: p.svg }}
                              />
                            </div>
                          </div>
                        </button>
                      ))}
                    </div>
                  ) : (
                    <div className="text-sm text-zinc-600">
                      {mesh ? "No parts returned yet (CAD may not have solids)." : "Upload a STEP file to see parts here."}
                    </div>
                  )}
                </div>
              </div>
            </div>
          </aside>
        </section>
      </main>
    </div>
  );
}
