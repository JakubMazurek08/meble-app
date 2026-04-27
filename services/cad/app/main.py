from __future__ import annotations

import os
import tempfile
import threading
from dataclasses import dataclass, field
from typing import Any, Callable

from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from pydantic import BaseModel, Field

from OCP.BRep import BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Curve
from OCP.BRepBndLib import BRepBndLib
from OCP.BRepGProp import BRepGProp
from OCP.BRepMesh import BRepMesh_IncrementalMesh
from OCP.Bnd import Bnd_Box
from OCP.GCPnts import GCPnts_QuasiUniformDeflection
from OCP.gp import gp_Ax2, gp_Dir, gp_Pnt
from OCP.GProp import GProp_GProps
from OCP.HLRAlgo import HLRAlgo_Projector
from OCP.HLRBRep import HLRBRep_Algo, HLRBRep_HLRToShape
from OCP.IFSelect import IFSelect_RetDone
from OCP.STEPControl import STEPControl_Reader
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_SOLID
from OCP.TopExp import TopExp_Explorer
from OCP.TopoDS import TopoDS

app = FastAPI(title="Meble CAD Service", version="0.1.0")


# ---------------------------------------------------------------------------
# DTOs
# ---------------------------------------------------------------------------


class Part2D(BaseModel):
    id: str
    kind: str
    quantity: int
    dims: list[float]
    volume: float
    svg: str
    # Representative mesh (kept for backward compatibility — same as
    # instanceMeshes[0]). Used by the frontend when inspecting a single part.
    mesh: dict | None = None
    # Triangulated mesh for EVERY instance in this group, in original world
    # coordinates. Length == quantity. The 3D viewer uses this to render all
    # physical copies (e.g. 12 real screw positions for a ×12 screw group).
    instanceMeshes: list[dict] = []


class UploadResponse(BaseModel):
    fileName: str
    fileSize: int
    mesh: dict
    parts: list[Part2D] = []


class StepInput(BaseModel):
    """Minimal step descriptor used by the /step/assembly-analysis endpoint."""

    stepNumber: int
    partIndices: list[int]
    contextPartIndices: list[int] = Field(default_factory=list)


class AssemblyAnalysisRequest(BaseModel):
    jobId: str
    previewOnly: bool = False
    steps: list[StepInput] | None = None


class StepSvg(BaseModel):
    stepNumber: int
    svg: str


class AssemblyAnalysisResponse(BaseModel):
    jobId: str
    previewSvg: str | None = None
    stepSvgs: list[StepSvg] | None = None


# ---------------------------------------------------------------------------
# Job cache (in-memory; keyed by jobId)
# ---------------------------------------------------------------------------


@dataclass
class JobState:
    """Everything CAD needs to serve /step/assembly-analysis for this job."""

    job_id: str
    shape: Any  # top-level TopoDS_Shape from the STEP import
    # parts_solids[group_index] = list of all solids belonging to that group
    # (e.g., 12 screw instances all in one "connector" group)
    parts_solids: list[list[Any]] = field(default_factory=list)
    # Precomputed overall bounding box, used to keep SVG projections aligned.
    overall_bbox: tuple[float, float, float] = (1.0, 1.0, 1.0)


_JOB_LOCK = threading.Lock()
_JOBS: dict[str, JobState] = {}


def _put_job(state: JobState) -> None:
    with _JOB_LOCK:
        _JOBS[state.job_id] = state


def _get_job(job_id: str) -> JobState:
    with _JOB_LOCK:
        state = _JOBS.get(job_id)
    if state is None:
        raise HTTPException(status_code=404, detail=f"Unknown jobId: {job_id}")
    return state


# ---------------------------------------------------------------------------
# Low-level OCCT helpers
# ---------------------------------------------------------------------------


def _read_step_shape(step_path: str):
    reader = STEPControl_Reader()
    status = reader.ReadFile(step_path)
    if status != IFSelect_RetDone:
        raise RuntimeError("Failed to read STEP file")
    reader.TransferRoots()
    return reader.OneShape()


def _bbox_dims(shape) -> tuple[float, float, float]:
    box = Bnd_Box()
    add_fn = getattr(BRepBndLib, "Add", None) or getattr(BRepBndLib, "Add_s", None)
    if add_fn is None:
        raise RuntimeError("BRepBndLib.Add/Add_s not available in this OCP build")
    add_fn(shape, box)
    xmin, ymin, zmin, xmax, ymax, zmax = box.Get()
    return (
        float(max(0.0, xmax - xmin)),
        float(max(0.0, ymax - ymin)),
        float(max(0.0, zmax - zmin)),
    )


def _volume(shape) -> float:
    props = GProp_GProps()
    vol_fn = getattr(BRepGProp, "VolumeProperties", None) or getattr(
        BRepGProp, "VolumeProperties_s", None
    )
    if vol_fn is None:
        raise RuntimeError("BRepGProp.VolumeProperties/VolumeProperties_s not available in this OCP build")
    vol_fn(shape, props)
    return float(props.Mass())


def _classify_part(
    dims: tuple[float, float, float], volume: float, overall_max_dim: float
) -> str:
    x, y, z = dims
    a, b, c = sorted([x, y, z])
    if c <= 0:
        return "unknown"

    # Heuristic:
    # - panel: one dimension is "thickness" much smaller than the other two
    # - connector: small overall size/volume compared to the whole model
    thickness_ratio = a / max(b, 1e-9)
    aspect_ratio = b / max(c, 1e-9)

    if thickness_ratio < 0.18 and aspect_ratio > 0.35 and volume > 0:
        return "panel"

    small_by_size = c < overall_max_dim * 0.10
    small_by_volume = volume < (overall_max_dim**3) * 0.0005
    if small_by_size or small_by_volume:
        return "connector"

    return "other"


def _project_point_to_2d(p: gp_Pnt, ax2: gp_Ax2) -> tuple[float, float]:
    origin = ax2.Location()
    vx = ax2.XDirection()
    vy = ax2.YDirection()
    dx = p.X() - origin.X()
    dy = p.Y() - origin.Y()
    dz = p.Z() - origin.Z()
    u = dx * vx.X() + dy * vx.Y() + dz * vx.Z()
    v = dx * vy.X() + dy * vy.Y() + dz * vy.Z()
    return float(u), float(v)


def _hlr_paths(
    shape,
    ax2: gp_Ax2,
    deflection: float,
) -> tuple[list[str], list[float], list[float]]:
    """
    Run OCCT HLR on a shape and return:
        - list of SVG path `d` strings (one per visible edge)
        - xs, ys of all projected 2D points (used by the caller to compute a viewBox)
    """
    projector = HLRAlgo_Projector(ax2)
    algo = HLRBRep_Algo()
    algo.Add(shape)
    algo.Projector(projector)
    algo.Update()
    algo.Hide()

    hlr = HLRBRep_HLRToShape(algo)
    visible = hlr.VCompound()

    paths: list[str] = []
    xs: list[float] = []
    ys: list[float] = []

    exp = TopExp_Explorer(visible, TopAbs_EDGE)
    while exp.More():
        edge = TopoDS.Edge_s(exp.Current())
        curve = BRepAdaptor_Curve(edge)
        sampler = GCPnts_QuasiUniformDeflection(curve, deflection)
        if not sampler.IsDone() or sampler.NbPoints() < 2:
            exp.Next()
            continue

        pts2d: list[tuple[float, float]] = []
        for i in range(1, sampler.NbPoints() + 1):
            p = sampler.Value(i)
            u, v = _project_point_to_2d(p, ax2)
            pts2d.append((u, v))
            xs.append(u)
            # We invert Y below when emitting paths; collect raw v here so that
            # consumer can compute a consistent viewBox after inversion.
            ys.append(-v)

        d = "M " + " L ".join(f"{u:.4f} {(-v):.4f}" for u, v in pts2d)
        paths.append(d)
        exp.Next()

    return paths, xs, ys


def _svg_of_paths(
    layers: list[tuple[list[str], str, float]],
    xs: list[float],
    ys: list[float],
) -> str:
    """
    Compose a single SVG from one or more stroke layers (paths + stroke color + width).
    viewBox is computed from the union of all xs/ys so layers align perfectly.
    """
    if not xs or not ys or not any(paths for paths, _, _ in layers):
        return (
            "<svg xmlns='http://www.w3.org/2000/svg' width='200' height='200' viewBox='0 0 200 200'>"
            "<rect x='0' y='0' width='200' height='200' fill='white'/>"
            "</svg>"
        )

    minx, maxx = min(xs), max(xs)
    miny, maxy = min(ys), max(ys)
    pad = max(maxx - minx, maxy - miny) * 0.06 + 1e-6
    vb_minx = minx - pad
    vb_miny = miny - pad
    vb_w = (maxx - minx) + 2 * pad
    vb_h = (maxy - miny) + 2 * pad
    stroke_scale = max(vb_w, vb_h)

    parts_svg: list[str] = []
    for paths, stroke, weight in layers:
        sw = max(stroke_scale * weight, 1e-6)
        for d in paths:
            parts_svg.append(
                f"<path d='{d}' fill='none' stroke='{stroke}' stroke-width='{sw:.5f}' "
                "stroke-linecap='round' stroke-linejoin='round'/>"
            )

    return (
        "<svg xmlns='http://www.w3.org/2000/svg' "
        f"viewBox='{vb_minx:.4f} {vb_miny:.4f} {vb_w:.4f} {vb_h:.4f}' "
        "width='100%' height='100%'>"
        "<rect x='-100000' y='-100000' width='200000' height='200000' fill='white'/>"
        + "\n".join(parts_svg)
        + "</svg>"
    )


def _ikea_iso_ax2() -> gp_Ax2:
    """
    Build the IKEA-ish isometric view axis system.

    The projection direction is defined in requirements.md as (-1, -2, 0.5).
    We use that as the Z axis of the view frame (OCCT projects along +Z of the
    ax2 onto the XY plane).
    """
    return gp_Ax2(gp_Pnt(0, 0, 0), gp_Dir(-1.0, -2.0, 0.5))


def _shape_bbox_deflection(shape) -> float:
    dx, dy, dz = _bbox_dims(shape)
    scale = max(dx, dy, dz, 1e-6)
    return max(scale * 0.003, 1e-6)


def _hlr_svg_single(shape, *, stroke: str = "#111827", weight: float = 0.0025) -> str:
    """Generate an SVG of visible edges for a single shape."""
    ax2 = _ikea_iso_ax2()
    deflection = _shape_bbox_deflection(shape)
    paths, xs, ys = _hlr_paths(shape, ax2, deflection)
    return _svg_of_paths([(paths, stroke, weight)], xs, ys)


# ---------------------------------------------------------------------------
# Assembly step SVG rendering
# ---------------------------------------------------------------------------


def _assembly_step_svg(
    all_groups: list[list[Any]],
    new_indices: list[int],
    context_indices: list[int],
    deflection: float,
) -> str:
    """
    Render a step SVG:
        - context parts (already-assembled): light grey, thin stroke
        - new parts (added in this step): dark navy, thick stroke

    All layers share one projection axis so they line up in a single SVG.
    Parts are addressed by group index; every solid instance in the group is
    rendered (so ×12 screws show up in 12 positions).
    """
    ax2 = _ikea_iso_ax2()

    context_paths: list[str] = []
    new_paths: list[str] = []
    xs: list[float] = []
    ys: list[float] = []

    def add_for(indices: list[int], dest: list[str]) -> None:
        for gi in indices:
            if 0 <= gi < len(all_groups):
                for solid in all_groups[gi]:
                    p, sx, sy = _hlr_paths(solid, ax2, deflection)
                    dest.extend(p)
                    xs.extend(sx)
                    ys.extend(sy)

    add_for(context_indices, context_paths)
    add_for(new_indices, new_paths)

    layers: list[tuple[list[str], str, float]] = [
        # Context first (below), then new parts on top.
        (context_paths, "#cbd5e1", 0.0015),  # slate-300
        (new_paths, "#0f172a", 0.0035),  # slate-900, bolder
    ]
    return _svg_of_paths(layers, xs, ys)


def _full_assembly_svg(all_groups: list[list[Any]], deflection: float) -> str:
    """Render a quick overall preview (every part, one color)."""
    ax2 = _ikea_iso_ax2()
    all_paths: list[str] = []
    xs: list[float] = []
    ys: list[float] = []
    for group in all_groups:
        for solid in group:
            p, sx, sy = _hlr_paths(solid, ax2, deflection)
            all_paths.extend(p)
            xs.extend(sx)
            ys.extend(sy)
    return _svg_of_paths([(all_paths, "#111827", 0.0025)], xs, ys)


# ---------------------------------------------------------------------------
# Triangulation
# ---------------------------------------------------------------------------


def shape_to_trimesh(shape, linear_deflection: float = 0.5):
    """
    Convert a shape to a simple triangle mesh.

    Returns flat vertices/indices arrays suitable for THREE.BufferGeometry.
    """
    mesher = BRepMesh_IncrementalMesh(shape, linear_deflection, True, 0.5, True)
    mesher.Perform()

    vertices: list[float] = []
    indices: list[int] = []
    vertex_offset = 0

    exp = TopExp_Explorer(shape, TopAbs_FACE)
    while exp.More():
        face = TopoDS.Face_s(exp.Current())
        loc = face.Location()
        tri_fn = getattr(BRep_Tool, "Triangulation", None) or getattr(
            BRep_Tool, "Triangulation_s"
        )
        tri = tri_fn(face, loc)
        if tri is None:
            exp.Next()
            continue

        # OCP API differs across versions
        if hasattr(tri, "Nodes"):
            nodes = tri.Nodes()
            nb_nodes = nodes.Length()
            get_node: Callable[[int], Any] = lambda i: nodes.Value(i)
        else:
            nb_nodes = int(tri.NbNodes())
            get_node = lambda i: tri.Node(i)

        if hasattr(tri, "Triangles"):
            tris = tri.Triangles()
            nb_tris = tris.Length()
            get_tri: Callable[[int], Any] = lambda i: tris.Value(i)
        else:
            nb_tris = int(tri.NbTriangles())
            get_tri = lambda i: tri.Triangle(i)

        local_index_map: dict[int, int] = {}
        for i in range(1, nb_nodes + 1):
            p = get_node(i).Transformed(loc.Transformation())
            vertices.extend([float(p.X()), float(p.Y()), float(p.Z())])
            local_index_map[i] = vertex_offset + (i - 1)

        for i in range(1, nb_tris + 1):
            t = get_tri(i)
            n1, n2, n3 = t.Get()
            indices.extend([local_index_map[n1], local_index_map[n2], local_index_map[n3]])

        vertex_offset += nb_nodes
        exp.Next()

    if not vertices or not indices:
        raise RuntimeError("No triangulation produced (empty mesh)")

    return vertices, indices


def step_to_trimesh(step_path: str, linear_deflection: float = 0.5):
    shape = _read_step_shape(step_path)
    return shape_to_trimesh(shape, linear_deflection=linear_deflection)


# ---------------------------------------------------------------------------
# Parts extraction + grouping
# ---------------------------------------------------------------------------


def extract_parts_with_svgs(shape) -> tuple[list[Part2D], list[list[Any]]]:
    """
    Walk the STEP shape for solids, classify, group identical ones (15% tolerance),
    and produce a Part2D per group (one representative SVG + quantity).

    Returns:
        parts:         list of Part2D in the same order as returned to the frontend
        group_solids:  list parallel to `parts`; each entry is the list of original
                       solids belonging to that group (length == parts[i].quantity)
    """
    solids: list[Any] = []
    exp = TopExp_Explorer(shape, TopAbs_SOLID)
    while exp.More():
        solid = TopoDS.Solid_s(exp.Current())
        solids.append(solid)
        exp.Next()

    if not solids:
        return [], []

    overall_dims = _bbox_dims(shape)
    overall_max_dim = max(overall_dims) if max(overall_dims) > 0 else 1.0

    # Build raw parts + classify.
    raw: list[dict] = []
    for idx, solid in enumerate(solids):
        dims = _bbox_dims(solid)
        vol = _volume(solid)
        kind = _classify_part(dims, vol, overall_max_dim)
        raw.append({"orig_idx": idx, "solid": solid, "dims": dims, "volume": vol, "kind": kind})

    # Group identical small parts with ~15% tolerance.
    def close(a: float, b: float) -> bool:
        if a == b == 0:
            return True
        denom = max(abs(a), abs(b), 1e-9)
        return abs(a - b) / denom <= 0.15

    groups: list[list[dict]] = []
    for p in raw:
        placed = False
        for g in groups:
            ref = g[0]
            if (
                p["kind"] == ref["kind"]
                and all(close(pa, ra) for pa, ra in zip(sorted(p["dims"]), sorted(ref["dims"])))
                and close(p["volume"], ref["volume"])
            ):
                g.append(p)
                placed = True
                break
        if not placed:
            groups.append([p])

    # Sort groups: panels first (biggest volume first), then other, then connectors.
    order = {"panel": 0, "other": 1, "connector": 2, "unknown": 3}

    def _sort_key(g: list[dict]) -> tuple[int, float]:
        rep = g[0]
        return (order.get(rep["kind"], 9), -float(rep["volume"]))

    groups.sort(key=_sort_key)

    parts: list[Part2D] = []
    group_solids: list[list[Any]] = []
    for gi, g in enumerate(groups):
        rep = g[0]
        svg = _hlr_svg_single(rep["solid"])

        # Triangulate every instance in this group so the 3D viewer can render
        # all physical copies at their real world positions (×12 screws => 12
        # meshes, not one). Each call returns vertices in world coords because
        # shape_to_trimesh transforms per-face using its TopLoc_Location.
        instance_meshes: list[dict] = []
        for item in g:
            pv, pi = shape_to_trimesh(item["solid"], linear_deflection=0.6)
            instance_meshes.append({"vertices": pv, "indices": pi})

        parts.append(
            Part2D(
                id=f"group_{gi}",
                kind=rep["kind"],
                quantity=len(g),
                dims=[float(rep["dims"][0]), float(rep["dims"][1]), float(rep["dims"][2])],
                volume=float(rep["volume"]),
                svg=svg,
                mesh=instance_meshes[0] if instance_meshes else None,
                instanceMeshes=instance_meshes,
            )
        )
        group_solids.append([p["solid"] for p in g])

    return parts, group_solids


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------


@app.get("/health")
def health() -> dict[str, bool]:
    return {"ok": True}


@app.post("/step/upload", response_model=UploadResponse)
async def step_upload(
    file: UploadFile = File(...),
    jobId: str | None = Form(default=None),
) -> UploadResponse:
    content = await file.read()

    suffix = ".step"
    if file.filename:
        lower = file.filename.lower()
        if lower.endswith(".stp"):
            suffix = ".stp"
        elif lower.endswith(".step"):
            suffix = ".step"

    fd, tmp_path = tempfile.mkstemp(suffix=suffix)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(content)

        shape = _read_step_shape(tmp_path)
        vertices, indices = shape_to_trimesh(shape, linear_deflection=0.6)
        parts, group_solids = extract_parts_with_svgs(shape)
    finally:
        try:
            os.remove(tmp_path)
        except OSError:
            pass

    if jobId:
        _put_job(
            JobState(
                job_id=jobId,
                shape=shape,
                parts_solids=group_solids,
                overall_bbox=_bbox_dims(shape),
            )
        )

    return UploadResponse(
        fileName=file.filename or "unknown",
        fileSize=len(content),
        mesh={"vertices": vertices, "indices": indices},
        parts=parts,
    )


@app.post("/step/assembly-analysis", response_model=AssemblyAnalysisResponse)
def step_assembly_analysis(req: AssemblyAnalysisRequest) -> AssemblyAnalysisResponse:
    state = _get_job(req.jobId)
    if not state.parts_solids:
        raise HTTPException(status_code=400, detail="Job has no extracted parts.")

    scale = max(state.overall_bbox)
    deflection = max(scale * 0.003, 1e-6)

    if req.previewOnly:
        preview = _full_assembly_svg(state.parts_solids, deflection=deflection)
        return AssemblyAnalysisResponse(jobId=req.jobId, previewSvg=preview)

    if not req.steps:
        raise HTTPException(
            status_code=400, detail="steps[] is required when previewOnly=false"
        )

    out: list[StepSvg] = []
    for s in req.steps:
        svg = _assembly_step_svg(
            state.parts_solids,
            new_indices=list(s.partIndices),
            context_indices=list(s.contextPartIndices),
            deflection=deflection,
        )
        out.append(StepSvg(stepNumber=s.stepNumber, svg=svg))

    return AssemblyAnalysisResponse(jobId=req.jobId, stepSvgs=out)
