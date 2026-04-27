"use client";

import { ContactShadows, Environment, OrbitControls } from "@react-three/drei";
import { Canvas, useFrame, type ThreeEvent } from "@react-three/fiber";
import { useMemo, useRef, useState } from "react";
import * as THREE from "three";

export type TriMesh = {
  vertices: number[];
  indices: number[];
};

export type PartMesh = {
  id: string;
  kind: string;
  /** One entry per physical instance in the group (length == quantity). */
  meshes: TriMesh[];
};

// --- helpers ---------------------------------------------------------------

function buildGeometry(mesh: TriMesh): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(mesh.vertices, 3));
  g.setIndex(mesh.indices);
  g.computeVertexNormals();
  g.computeBoundingSphere();
  g.computeBoundingBox();
  return g;
}

function colorForKind(kind: string): string {
  switch (kind) {
    case "panel":
      return "#1f2937"; // slate-800
    case "connector":
      return "#d97706"; // amber-600 (warm metallic tone)
    case "other":
      return "#475569"; // slate-600
    default:
      return "#64748b"; // slate-500
  }
}

function metalnessForKind(kind: string): number {
  return kind === "connector" ? 0.75 : 0.12;
}

function roughnessForKind(kind: string): number {
  return kind === "connector" ? 0.28 : 0.55;
}

// --- single-mesh mode ------------------------------------------------------

function SingleMeshObject({ mesh }: { mesh: TriMesh }) {
  const geometry = useMemo(() => buildGeometry(mesh), [mesh]);
  return (
    <mesh geometry={geometry} castShadow receiveShadow>
      <meshStandardMaterial color="#1f2937" metalness={0.12} roughness={0.55} envMapIntensity={1.2} />
    </mesh>
  );
}

// --- multi-part / exploded mode -------------------------------------------

type InstanceRender = {
  /** Group/part id — multiple instances share the same partId. */
  partId: string;
  /** 0-based index within the group. */
  instanceIndex: number;
  kind: string;
  geometry: THREE.BufferGeometry;
  /** World-space centroid of this instance. */
  center: THREE.Vector3;
};

function buildInstanceRenders(parts: PartMesh[]): InstanceRender[] {
  const out: InstanceRender[] = [];
  for (const part of parts) {
    for (let i = 0; i < part.meshes.length; i++) {
      const mesh = part.meshes[i];
      if (!mesh || mesh.vertices.length === 0) continue;
      const geometry = buildGeometry(mesh);
      const bs = geometry.boundingSphere;
      const center = bs?.center.clone() ?? new THREE.Vector3(0, 0, 0);
      out.push({
        partId: part.id,
        instanceIndex: i,
        kind: part.kind,
        geometry,
        center,
      });
    }
  }
  return out;
}

function InteractiveInstance({
  render,
  color,
  onClick,
  meshRef,
}: {
  render: InstanceRender;
  color: string;
  onClick?: (partId: string) => void;
  meshRef: (m: THREE.Mesh | null) => void;
}) {
  const [hovered, setHovered] = useState(false);
  const clickable = Boolean(onClick);

  return (
    <mesh
      ref={meshRef}
      geometry={render.geometry}
      castShadow
      receiveShadow
      onPointerOver={
        clickable
          ? (e: ThreeEvent<PointerEvent>) => {
              e.stopPropagation();
              setHovered(true);
              document.body.style.cursor = "pointer";
            }
          : undefined
      }
      onPointerOut={
        clickable
          ? () => {
              setHovered(false);
              document.body.style.cursor = "";
            }
          : undefined
      }
      onClick={
        clickable
          ? (e: ThreeEvent<MouseEvent>) => {
              e.stopPropagation();
              onClick?.(render.partId);
            }
          : undefined
      }
    >
      <meshStandardMaterial
        color={color}
        metalness={metalnessForKind(render.kind)}
        roughness={roughnessForKind(render.kind)}
        envMapIntensity={1.2}
        emissive={hovered ? "#3b82f6" : "#000000"}
        emissiveIntensity={hovered ? 0.35 : 0}
      />
    </mesh>
  );
}

function PartsExploded({
  instances,
  explodeTarget,
  onPartClick,
}: {
  instances: InstanceRender[];
  explodeTarget: number;
  onPartClick?: (partId: string) => void;
}) {
  // Model centroid = average of all instance centroids (stable, simple).
  const modelCenter = useMemo(() => {
    if (instances.length === 0) return new THREE.Vector3();
    const sum = new THREE.Vector3();
    for (const p of instances) sum.add(p.center);
    return sum.divideScalar(instances.length);
  }, [instances]);

  // Per-instance explosion direction + a single magnitude so everything moves
  // to a proportional distance when fully exploded.
  const { directions, magnitude } = useMemo(() => {
    const vectors: THREE.Vector3[] = instances.map((p) => p.center.clone().sub(modelCenter));
    const maxDist = vectors.reduce((acc, v) => Math.max(acc, v.length()), 0);
    const dirs: THREE.Vector3[] = vectors.map((v) => {
      const len = v.length();
      if (len < 1e-5) {
        // Instance overlaps the model centroid — fall back to +Z so it still flies away.
        return new THREE.Vector3(0, 0, 1);
      }
      return v.divideScalar(len);
    });
    const mag = Math.max(maxDist, 1) * 1.1;
    return { directions: dirs, magnitude: mag };
  }, [instances, modelCenter]);

  const meshRefs = useRef<(THREE.Mesh | null)[]>([]);
  const currentRef = useRef(0);
  const tmp = useRef(new THREE.Vector3());

  useFrame((_state, delta) => {
    const alpha = 1 - Math.pow(0.001, Math.min(delta, 0.1));
    const next = THREE.MathUtils.lerp(currentRef.current, explodeTarget, alpha);
    currentRef.current = Math.abs(next - explodeTarget) < 0.0005 ? explodeTarget : next;

    const t = currentRef.current;
    for (let i = 0; i < meshRefs.current.length; i++) {
      const m = meshRefs.current[i];
      if (!m) continue;
      const dir = directions[i];
      if (!dir) continue;
      tmp.current.copy(dir).multiplyScalar(t * magnitude);
      m.position.copy(tmp.current);
    }
  });

  return (
    <>
      {instances.map((inst, i) => (
        <InteractiveInstance
          key={`${inst.partId}__${inst.instanceIndex}`}
          render={inst}
          color={colorForKind(inst.kind)}
          onClick={onPartClick}
          meshRef={(m) => {
            meshRefs.current[i] = m;
          }}
        />
      ))}
    </>
  );
}

// --- main viewer -----------------------------------------------------------

type ModelViewerProps = {
  /** Single mesh (used when no `parts` are provided, e.g. inspecting one part). */
  mesh?: TriMesh | null;
  /** Array of part groups; each group has one mesh per physical instance. */
  parts?: PartMesh[] | null;
  /** 0 = fully assembled, 1 = fully exploded. Smoothly animated. */
  explode?: number;
  /** Called when the user clicks a part instance in the 3D view. */
  onPartClick?: (partId: string) => void;
};

export function ModelViewer({ mesh, parts, explode = 0, onPartClick }: ModelViewerProps) {
  const partsMode = Boolean(parts && parts.length > 0);

  // Flatten groups → instances and pre-build geometry once per `parts` identity.
  const instances = useMemo<InstanceRender[]>(() => {
    return partsMode && parts ? buildInstanceRenders(parts) : [];
  }, [parts, partsMode]);

  // Bounding sphere for camera framing — over all instances if present, else
  // the single mesh.
  const { cameraPosition, controlsTarget, gridSize } = useMemo(() => {
    let center = new THREE.Vector3(0, 0, 0);
    let radius = 1;

    if (partsMode && instances.length > 0) {
      const box = new THREE.Box3();
      for (const inst of instances) {
        if (inst.geometry.boundingBox) box.union(inst.geometry.boundingBox);
      }
      box.getCenter(center);
      const size = new THREE.Vector3();
      box.getSize(size);
      radius = Math.max(size.length() / 2, 0.001);
    } else if (mesh) {
      const g = new THREE.BufferGeometry();
      g.setAttribute("position", new THREE.Float32BufferAttribute(mesh.vertices, 3));
      g.setIndex(mesh.indices);
      g.computeBoundingSphere();
      const bs = g.boundingSphere;
      if (bs) {
        center = bs.center;
        radius = Math.max(bs.radius, 0.001);
      }
    }

    // Leave extra room so an exploded view still fits in the viewport.
    const framingFactor = partsMode ? 4.2 : 2.8;
    const distance = radius * framingFactor;
    const cameraPosition: [number, number, number] = [
      center.x + distance,
      center.y + distance,
      center.z + distance * 0.7,
    ];
    const controlsTarget: [number, number, number] = [center.x, center.y, center.z];
    const gridSize = Math.max(2, radius * (partsMode ? 10 : 6));
    return { cameraPosition, controlsTarget, gridSize };
  }, [partsMode, instances, mesh]);

  return (
    <div className="h-full w-full overflow-hidden rounded-xl border border-zinc-200 bg-white">
      <Canvas
        camera={{ position: cameraPosition, fov: 45, up: [0, 0, 1], near: 0.001, far: 1_000_000 }}
        shadows
        gl={{ antialias: true, toneMapping: THREE.ACESFilmicToneMapping, toneMappingExposure: 1.15 }}
      >
        <ambientLight intensity={0.25} />
        <hemisphereLight args={["#ffffff", "#cbd5e1", 0.55]} />
        <directionalLight
          position={[6, 7, 9]}
          intensity={1.35}
          castShadow
          color="#ffffff"
          shadow-mapSize-width={2048}
          shadow-mapSize-height={2048}
          shadow-bias={-0.0002}
        />
        <directionalLight position={[-5, 2, 4]} intensity={0.65} color="#ffffff" />
        <directionalLight position={[-2, -6, 6]} intensity={0.75} color="#ffffff" />
        <Environment preset="studio" />
        <gridHelper
          args={[gridSize, 10, "#e4e4e7", "#f4f4f5"]}
          rotation={[Math.PI / 2, 0, 0]}
          position={controlsTarget}
        />

        {partsMode ? (
          <PartsExploded instances={instances} explodeTarget={explode} onPartClick={onPartClick} />
        ) : mesh ? (
          <SingleMeshObject mesh={mesh} />
        ) : null}

        <ContactShadows
          position={controlsTarget}
          rotation={[Math.PI / 2, 0, 0]}
          opacity={0.35}
          scale={gridSize * 0.9}
          blur={2.6}
          far={gridSize * 1.2}
        />
        <OrbitControls
          makeDefault
          target={new THREE.Vector3(...controlsTarget)}
          enablePan
          enableZoom
          enableRotate
          zoomSpeed={1.1}
          panSpeed={0.9}
          rotateSpeed={0.9}
          minDistance={0.0001}
          maxDistance={1_000_000}
        />
      </Canvas>
    </div>
  );
}
