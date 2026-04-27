# Project plan (English)

## 1) Goal (what we are building)
Build a web app that takes a furniture CAD file (`.step`/`.stp`, up to 50MB), extracts the 3D geometry and individual parts, generates IKEA-style 2D technical drawings (SVG) for parts and assembly steps, and produces an assembly instruction flow (with AI-assisted step ordering) that can be exported to PDF.

Key UX requirements:
- Upload STEP → see **3D model** in browser.
- See **real-time processing progress** via **SSE**.
- Extract and **classify parts** (panels / connectors / other).
- Generate **2D SVG** drawings per part (isometric IKEA style) + group identical small parts with quantity.
- Generate **assembly steps** (each step adds 1–2 parts; previous steps shown as grey context).
- Export instruction to **PDF**.

## 2) Tech stack (proposed)
### Frontend (required: Next.js)
- **Next.js (App Router) + React + TypeScript**
- **Three.js via `@react-three/fiber`** for 3D viewing
- **Tailwind CSS + shadcn/ui** for UI components
- **SSE client** via `EventSource` (or fetch-based polyfill if needed)
- **PDF export**: start with client-side (e.g. `@react-pdf/renderer` or HTML→PDF library), optionally move server-side later for consistent output

### API / “BFF” (Next.js server)
- **Next.js Route Handlers** for:
  - Auth/session later (optional)
  - Serving app data to UI
  - Calling AI via **Vercel AI SDK** with **OpenRouter**
  - Orchestrating jobs (start job, poll state, provide SSE endpoint proxy if needed)

### CAD Processing service (separate backend)
Because CadQuery/OpenCASCADE is Python-first and heavy:
- **Python + FastAPI**
- **CadQuery / OpenCASCADE** for STEP import, solid extraction, triangulation
- **HLR / hidden-line removal** (OpenCASCADE) to generate 2D **SVG** drawings
- Expose a small set of HTTP endpoints that match the requirements

### Data layer
- **PostgreSQL** for persistence (jobs, parts, steps, assets metadata)
- **Prisma ORM** (TypeScript) from the Next.js side
  - Rationale: keeps the web app’s domain model and UI queries straightforward
  - The Python service remains stateless and focuses on CAD computation

### File / asset storage
- Phase 1: **local disk** storage (workspace folder) for uploaded STEP + derived assets (SVGS, thumbnails)
- Phase 2: **S3-compatible** storage (MinIO locally, or any S3 provider in prod)

### Realtime progress (SSE)
- **SSE** endpoint: `GET /api/progress/{job_id}/stream`
- In-memory progress store **initially** (as requirements state), later can be persisted/redis

## 3) Repository layout (from scratch)
Monorepo (simple, explicit boundaries):
- `apps/web/` — Next.js app (UI + BFF + AI calls)
- `services/cad/` — FastAPI service (CadQuery/OpenCASCADE processing)
- `packages/shared/` — shared types/schemas (OpenAPI/JSON Schema/Zod), shared constants (camera vectors, tolerances)
- `infra/` — docker compose for Postgres + optional MinIO

## 4) Core architecture decisions
### Job-based processing
All long-running work is a **Job**:
- Create job on upload, return `job_id`
- CAD service streams progress updates to an in-memory store keyed by `job_id`
- Web app exposes SSE stream to the browser

### Data contracts (high-level)
We’ll define stable DTOs early (and validate with Zod in the web app):
- **Triangulated mesh**: vertices, normals, indices (per part or whole assembly)
- **Part metadata**: id/index, bbox, volume, dimensions, classification, groupKey
- **2D part SVG**: svg string + view settings + quantity label
- **Assembly steps**: `{ stepNumber, title, description, partIndices, partRoles, contextPartIndices }`

### Coordinate system + view conventions (must match requirements)
- Global convention: **Z-up**
- 3D camera: `up=[0,0,1]`
- “IKEA isometric” projection direction: **(-1, -2, 0.5)** (and consistent 2D projection)
- 2D SVG views must match the 3D camera angle

## 5) API surface (planned)
### CAD service (FastAPI)
- `POST /step/upload`
  - input: file (multipart) + `job_id`
  - output: triangulated geometry + part metadata (or reference ids to stored meshes)
- `POST /step/parts-2d`
  - input: `job_id`
  - output: list of part SVGs + grouping info (×N)
- `POST /step/assembly-analysis`
  - input: `job_id`, `preview_only` boolean, optional screenshot(s)/render(s)
  - output: either quick overall preview SVG OR full steps JSON + step SVGs

### Web app (Next.js)
- `POST /api/step/upload` → receives file, creates job, forwards to CAD service
- `POST /api/step/parts-2d` → forwards/aggregates
- `POST /api/step/assembly-analysis` → calls AI (Vercel AI SDK + OpenRouter) and/or triggers CAD step SVG generation
- `GET /api/progress/{job_id}/stream` → SSE stream to UI

## 6) AI integration plan (Vercel AI SDK + OpenRouter)
We’ll use AI for **sequencing and describing assembly steps**, not for geometry math.

Inputs to the model (minimum viable):
- List of parts with coarse metadata (dimensions, classification, connection hints if available)
- One or more rendered images (frontend screenshot or backend render) for global context

Outputs (strict JSON schema):
- Steps array with constraints:
  - Each step introduces 1–2 new parts
  - Context part indices for already assembled components
  - Human-readable title/description

Implementation details:
- Define a **Zod schema** for the step output and enforce it in the route handler.
- Model: OpenRouter provider (Gemini-class model as per requirements).
- Keep prompts versioned and testable (`packages/shared/prompts/`).

## 7) Development stages (what we will do, in order)
### Stage A — Project bootstrap
- Initialize monorepo structure (`apps/web`, `services/cad`, `packages/shared`).
- Add Docker Compose for Postgres (and optional MinIO later).
- Establish shared types + environment variable conventions.

### Stage B — Upload + 3D visualization + SSE progress (Acceptance Criteria core)
- Web UI: upload component, job creation, progress bar.
- CAD service: STEP import + triangulation to a browser-friendly mesh format.
- API wiring: `POST /api/step/upload` returns mesh + part metadata.
- Implement SSE:
  - in-memory progress store in the web app (or in CAD service with proxy)
  - `GET /api/progress/{job_id}/stream` consumed by the UI
- 3D viewer:
  - Z-up camera, IKEA-ish default angle
  - basic orbit controls, fit-to-view

### Stage C — Parts extraction + classification + 2D SVG drawings
- CAD service:
  - Extract solids as “parts”
  - Compute bbox, volume, principal dimensions
  - Classify: panel vs connector vs other (simple heuristics first)
  - Generate 2D SVG (HLR) in IKEA isometric projection
- Grouping identical small parts:
  - Compare volume and dimensions with **15% tolerance**
  - Emit one SVG per group + quantity label (×N)
- UI:
  - parts list/gallery with SVG previews and counts

### Stage D — Assembly instruction (AI + step SVGs)
- Implement `preview_only=true` path:
  - fast “full furniture” SVG (single view)
- Implement `preview_only=false`:
  - Prepare AI input (parts + image)
  - Call OpenRouter via Vercel AI SDK with strict JSON schema
  - Store steps in DB
- Step visualization:
  - For each step, generate an exploded-view SVG:
    - new parts highlighted
    - context parts greyed out
  - UI carousel / stepper with title + description + SVG

### Stage E — Export to PDF
- Compose a printable layout:
  - cover (optional), parts inventory, steps pages
  - consistent typography and margins
- Generate PDF (start client-side; move server-side if layout fidelity issues)

### Stage F — Hardening & polish
- Large file handling (50MB): timeouts, streaming upload, limits
- Error handling + retry paths for failed jobs
- Caching derived assets (SVGs/meshes) by job id
- Performance: reduce mesh size, LOD, decimation if needed
- Optional: auth, multi-user job isolation, S3 storage

## 10) Execution plan (structured: frontend vs backend, plus how they connect)
This section is the day-to-day “build order”. Frontend and backend can be developed in parallel as long as we keep the **contracts** stable.

### 10.1 Integration contracts (the glue)
These are the first things we lock down so both sides can ship independently.

#### Job lifecycle
- **Create job** (web): when upload starts, create a `job_id` and set initial state.
- **Process job** (cad): CAD service performs CPU-heavy steps and emits progress.
- **Consume results** (web): UI fetches results and renders.

#### Progress events (SSE)
SSE stream from web: `GET /api/progress/{job_id}/stream`

Event payload shape (JSON):
- `jobId`: string
- `stage`: `"upload" | "triangulate" | "parts_extract" | "parts_2d" | "ai_plan" | "steps_svg" | "done" | "error"`
- `percent`: number (0–100)
- `message`: string
- `error?`: `{ code: string; details?: string }`

#### Result DTOs (minimum viable)
- **Upload result**: `{ jobId, parts: PartMeta[], mesh: TriMesh }`
- **Parts 2D**: `{ jobId, groups: PartGroup2D[] }`
- **Assembly analysis**: `{ jobId, previewOnly, previewSvg? , steps? : AssemblyStep[] }`

We’ll put these as Zod schemas in `packages/shared` and use them in:
- web route handlers (validate responses)
- frontend components (type-safe rendering)

### 10.2 Frontend development plan (Next.js)
Goal: deliver the user-facing flow with solid UX, while staying backend-contract-driven.

#### F0 — UI foundation
- Add shadcn/ui, set up layout, global styling, and basic navigation.
- Create pages/routes:
  - `/` upload + 3D viewer + progress
  - `/parts` parts gallery (SVG list)
  - `/assembly` steps viewer + export

#### F1 — Upload + job start
- Upload component with file size validation (≤ 50MB).
- Call `POST /api/step/upload` and store `jobId`.
- Immediately connect to SSE `GET /api/progress/{jobId}/stream` and show progress.

#### F2 — 3D viewer (React Three Fiber)
- Render triangulated mesh returned from upload.
- Enforce **Z-up** and IKEA camera defaults (`up=[0,0,1]`).
- Add “fit to view”, simple orbit controls, and part highlighting (later).

#### F3 — Parts UI (2D SVG)
- Call `POST /api/step/parts-2d`.
- Render SVG thumbnails per group with “×N”.
- Allow selecting a part/group to see details (dimensions, type).

#### F4 — Assembly UI (steps)
- Trigger `POST /api/step/assembly-analysis` with `preview_only=true` first (fast feedback).
- Then run full analysis (`preview_only=false`) and show:
  - stepper/carousel
  - per-step SVG + title + description
  - context parts visually subdued (grey) in the SVG rendering

#### F5 — Export to PDF
- Generate a PDF that includes:
  - parts inventory (grouped)
  - step pages (SVG + text)
- Add “download PDF” action.

#### F6 — UX polish + resilience
- Robust error states (upload failed, processing failed, AI invalid JSON).
- Cancellable jobs (best-effort) and re-run actions.
- Skeleton loading and caching by `jobId`.

### 10.3 Backend development plan (Web API/BFF + CAD service)
Goal: keep web routes thin, CAD service focused, and AI output strictly validated.

#### B0 — Shared schemas first
- Implement Zod schemas in `packages/shared` for:
  - progress event
  - `PartMeta`, `TriMesh`, `PartGroup2D`, `AssemblyStep`
- Wire them into the web app route handlers for validation.

#### B1 — Web API route handlers (Next.js)
- `POST /api/step/upload`
  - accept multipart
  - create `jobId`
  - forward file to CAD service (`/step/upload`)
  - return validated `{ jobId, parts, mesh }`
- `GET /api/progress/{jobId}/stream`
  - SSE endpoint backed by in-memory progress store (Phase 1)
- `POST /api/step/parts-2d`
  - forward to CAD service (`/step/parts-2d`)
- `POST /api/step/assembly-analysis`
  - if `preview_only=true`: ask CAD service for preview SVG
  - else:
    - call AI via Vercel AI SDK + OpenRouter with strict JSON schema
    - (later) call CAD service for per-step SVG rendering

#### B2 — CAD service (FastAPI) endpoints (incremental)
- `GET /health` (already)
- `POST /step/upload` (first real endpoint)
  - parse STEP
  - triangulate
  - return mesh + initial parts metadata
  - emit progress stages: `upload → triangulate → done`
- `POST /step/parts-2d`
  - extract solids
  - classify heuristically (panel/connector/other)
  - generate per-part (or per-group) SVG via HLR
  - grouping logic: dimensions/volume within 15%
  - emit progress: `parts_extract → parts_2d → done`
- `POST /step/assembly-analysis`
  - `preview_only=true`: generate single overall preview SVG quickly
  - `preview_only=false`: accept steps (from web) and generate step SVGs (exploded + context)

#### B3 — Persistence (Postgres + Prisma)
- Add Prisma schema for:
  - jobs (status, timestamps, error)
  - parts (metadata, grouping)
  - steps (title, description, indices, svg pointers)
- Store outputs so UI can refresh by `jobId` without recomputing.

### 10.4 Parallelization rule (to avoid blocking)
- **Frontend can proceed** as soon as DTOs + mocked responses exist.
- **Backend can proceed** as soon as endpoints emit progress + return DTOs.
- We keep contracts stable by editing **schemas in `packages/shared` first**, then updating both sides.

## 8) Testing / validation approach
- Keep 2–3 sample STEP files as fixtures (small/medium/large).
- Validate:
  - Mesh renders correctly (Z-up, camera angle)
  - SSE progress is responsive and resilient
  - Part grouping works (15% tolerance)
  - AI output passes schema validation and step constraints
  - PDF export contains all steps and SVGs legibly

## 9) Definition of done (matches acceptance criteria)
- Upload STEP and render 3D model in browser.
- Live progress visible during processing.
- Parts extracted and classified (at least heuristic).
- 2D SVG generated per part and grouped for identical small parts.
- Assembly instruction with steps (1–2 new parts per step) + context parts.
- Export to PDF.

