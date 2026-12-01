// src/components/AvatarStage.tsx
import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { ThreeMpPose } from './RPMThreeMpPose';
import type { MpFrame } from './RPMThreeMpPose';

// ─── types ────────────────────────────────────────────────────────────────────
interface AvatarStageProps {
  /** Path (relative to /public) to the .glb avatar. Default: '/female.glb' */
  avatarUrl?: string;
  /** Path (relative to /public) to the MediaPipe JSON animation. */
  animationUrl?: string;
  /** Playback FPS cap (0 = uncapped). Default: 30 */
  fpsCap?: number;
  /** Width of the centered display box. */
  width?: string | number;
  /** Height of the centered display box. */
  height?: string | number;
}

type LoadStatus = 'idle' | 'loading' | 'ready' | 'error';

interface StageState {
  rafId: number;
  frameIndex: number;
  skeleton: THREE.Skeleton | null;
  skinnedMesh: THREE.SkinnedMesh | null;
  mpData: MpFrame[] | null;
  mpPose: ThreeMpPose;
  setupDone: boolean;
  lastTs: number;
  lastSolveTs: number;
}

// ─── look & framing constants (tweak these) ──────────────────────────────────
const BG_PAGE  = 'transparent';   // area around the display box (page stays as it was)
const BG_SCENE = 0x111318;    // 3D scene background (use 0x000000 for pure black)
const BG_BOX   = '#111318';   // display box behind the canvas

const FRAME_HEIGHT = 1.9;  // visible height, in "hips→head" spans. Smaller = zoom in
const FRAME_WIDTH  = 2.4;  // visible width, in spans (room for arms). Smaller = zoom in
const FRAME_CENTER = 0.8;  // look-at height: 0 = hips, 1 = head. Higher = more headroom

// ─── component ────────────────────────────────────────────────────────────────
export default function AvatarStage({
  avatarUrl    = '/female.glb',
  animationUrl = '/ALWAYS_final_flatfingers_close.json', // same file main.js uses
  fpsCap       = 30,
  width        = 'min(90vw, 800px)',
  height       = 'min(75vh, 600px)',
}: AvatarStageProps) {
  const mountRef = useRef<HTMLDivElement>(null);
  const stateRef = useRef<StageState>({
    rafId: 0, frameIndex: 0,
    skeleton: null, skinnedMesh: null, mpData: null,
    mpPose: new ThreeMpPose(),
    setupDone: false, lastTs: 0, lastSolveTs: 0,
  });

  const [status,  setStatus]  = useState<LoadStatus>('idle');
  const [loadMsg, setLoadMsg] = useState('');

  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return;

    // fresh solver + state per mount (setup() must see the avatar in its rest pose)
    const s = stateRef.current;
    s.mpPose      = new ThreeMpPose();
    s.skeleton    = null;
    s.skinnedMesh = null;
    s.mpData      = null;
    s.setupDone   = false;
    s.frameIndex  = 0;
    s.lastTs      = 0;
    s.lastSolveTs = 0;

    let disposed = false;
    setStatus('loading');
    setLoadMsg('Initialising renderer…');

    const initW = mount.clientWidth  || 800;
    const initH = mount.clientHeight || 600;

    // ── scene / camera / renderer ────────────────────────────────────────────
    const scene = new THREE.Scene();
    scene.background = new THREE.Color(BG_SCENE);

    const camera = new THREE.PerspectiveCamera(45, initW / initH, 0.01, 1000);
    camera.position.set(0, 1.5, 5);

    const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setSize(initW, initH);
    renderer.shadowMap.enabled   = true;
    renderer.shadowMap.type      = THREE.PCFSoftShadowMap;
    renderer.outputColorSpace    = THREE.SRGBColorSpace;
    renderer.toneMapping         = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.2;
    mount.appendChild(renderer.domElement);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.enablePan     = false;
    controls.target.set(0, 1.2, 0);
    controls.update();

    // ── fixed portrait framing, driven by skeleton bones ─────────────────────
    let frameInfo: { center: THREE.Vector3; span: number } | null = null;

    const applyFrame = () => {
      if (!frameInfo) return;
      const { center, span } = frameInfo;
      const tanHalf = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));

      // head-to-waist must fit vertically, and arm room must fit horizontally
      const dist = Math.max(
        (span * FRAME_HEIGHT) / (2 * tanHalf),
        (span * FRAME_WIDTH)  / (2 * tanHalf * camera.aspect),
      );

      controls.minDistance = dist * 0.4;   // cannot zoom into the avatar
      controls.maxDistance = dist * 2.5;   // cannot zoom so far out that it is lost
      controls.target.copy(center);
      camera.position.set(center.x, center.y, center.z + dist);
      camera.lookAt(center);
      controls.update();
    };

    // ── lighting ─────────────────────────────────────────────────────────────
    const keyLight = new THREE.DirectionalLight(0xfff5e8, 2.5);
    keyLight.position.set(3, 6, 4);
    keyLight.castShadow = true;
    keyLight.shadow.mapSize.setScalar(2048);
    keyLight.shadow.camera.near = 0.1;
    keyLight.shadow.camera.far  = 30;
    scene.add(keyLight);

    const fillLight = new THREE.DirectionalLight(0xc8d8ff, 0.8);
    fillLight.position.set(-4, 3, -2);
    scene.add(fillLight);

    const rimLight = new THREE.DirectionalLight(0x88aaff, 1.2);
    rimLight.position.set(0, 4, -5);
    scene.add(rimLight);

    scene.add(new THREE.HemisphereLight(0x8899bb, 0x332211, 0.6));

    // ── grid & shadow-only ground (tuned to stay visible on dark) ────────────
    const grid = new THREE.GridHelper(6, 12, 0x334466, 0x222233);
    (grid.material as THREE.Material).opacity = 0.5;
    (grid.material as THREE.Material).transparent = true;
    scene.add(grid);

    const ground = new THREE.Mesh(
      new THREE.PlaneGeometry(20, 20),
      new THREE.ShadowMaterial({ opacity: 0.4 }),
    );
    ground.rotation.x = -Math.PI / 2;
    ground.receiveShadow = true;
    scene.add(ground);

    const checkReady = () => {
      if (!disposed && s.skeleton && s.mpData) setStatus('ready');
    };

    // ── load avatar ──────────────────────────────────────────────────────────
    setLoadMsg('Loading avatar…');
    new GLTFLoader().load(
      avatarUrl,
      (gltf) => {
        if (disposed) return;
        gltf.scene.traverse((node) => {
          const mesh = node as THREE.SkinnedMesh;
          if ((node as THREE.Mesh).isMesh) {
            node.castShadow    = true;
            node.receiveShadow = true;
          }
          if (mesh.isSkinnedMesh) {
            s.skeleton    = mesh.skeleton;
            s.skinnedMesh = mesh;
            // skinned meshes are culled by REST-pose bounds; never cull the avatar
            mesh.frustumCulled = false;
          }
        });

        scene.add(gltf.scene);
        gltf.scene.updateMatrixWorld(true);

        // frame from the skeleton, not the bounding box
        const boneP = (n: string) =>
          s.skeleton?.getBoneByName(n)?.getWorldPosition(new THREE.Vector3());
        const hipsP = boneP('Hips');
        const headP = boneP('Head');

        const box = new THREE.Box3().setFromObject(gltf.scene);
        ground.position.y = box.min.y;
        grid.position.y   = box.min.y + 0.001;

        if (hipsP && headP) {
          const span = headP.y - hipsP.y;                 // hips -> head height
          frameInfo = {
            span,
            center: new THREE.Vector3(hipsP.x, hipsP.y + span * FRAME_CENTER, hipsP.z),
          };
          applyFrame();
        }

        checkReady();
      },
      (xhr) => {
        if (xhr.total) setLoadMsg(`Avatar: ${Math.round((xhr.loaded / xhr.total) * 100)}%`);
      },
      (err) => {
        console.error('GLB load error', err);
        setStatus('error');
        setLoadMsg('Failed to load avatar');
      },
    );

    // ── load MediaPipe JSON ──────────────────────────────────────────────────
    fetch(animationUrl)
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json() as Promise<MpFrame[]>;
      })
      .then((data) => {
        if (disposed) return;
        s.mpData = data;
        checkReady();
      })
      .catch((err) => {
        console.error('JSON load error', err);
        setStatus('error');
        setLoadMsg('Failed to load animation JSON');
      });

    // ── animation loop (same pipeline as main.js) ────────────────────────────
    const frameDuration = fpsCap > 0 ? 1000 / fpsCap : 0;

    const animate = (ts: number) => {
      s.rafId = requestAnimationFrame(animate);

      if (s.skeleton && s.mpData && s.mpData.length > 0) {
        if (frameDuration === 0 || ts - s.lastTs >= frameDuration) {
          const dt = s.lastSolveTs ? (ts - s.lastSolveTs) / 1000 : 1 / 60;
          s.lastTs = ts;
          s.lastSolveTs = ts;

          // one-time setup: records the rest pose, so it must run before the first solve
          if (!s.setupDone) {
            s.mpPose.setup(s.skeleton, s.mpData, s.skinnedMesh);
            s.setupDone = true;
          }

          s.mpPose.updateMpLandmarks(s.mpData[s.frameIndex]);
          s.mpPose.transformToBody();              // fixed body frame, independent of camera
          s.mpPose.add3dJointsForMixamo();
          s.mpPose.rigSolverForMixamo(s.skeleton, dt);

          s.frameIndex = (s.frameIndex + 1) % s.mpData.length;
        }
      }

      controls.update();
      renderer.render(scene, camera);
    };
    s.rafId = requestAnimationFrame(animate);

    // ── keyboard: I = arm IK, C = constraints, F = fingers, R = reset view ───
    const onKey = (e: KeyboardEvent) => {
      const k = e.key.toLowerCase();
      const p = s.mpPose;
      if (k === 'i') { p.useArmIK = !p.useArmIK; console.log('Arm IK:', p.useArmIK); }
      if (k === 'c') { p.useConstraints = !p.useConstraints; console.log('Constraints:', p.useConstraints); }
      if (k === 'f') {
        const modes = [0, 0.5, 1];
        p.fingerPositionBlend = modes[(modes.indexOf(p.fingerPositionBlend) + 1) % modes.length];
        console.log('Finger position blend:', p.fingerPositionBlend);
      }
      if (k === 'r') applyFrame();
    };
    window.addEventListener('keydown', onKey);

    // ── resize: keep the avatar framed ───────────────────────────────────────
    const resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const { width: w, height: h } = entry.contentRect;
        if (w > 0 && h > 0) {
          camera.aspect = w / h;
          camera.updateProjectionMatrix();
          renderer.setSize(w, h);
          applyFrame();
        }
      }
    });
    resizeObserver.observe(mount);

    // ── cleanup ──────────────────────────────────────────────────────────────
    return () => {
      disposed = true;
      window.removeEventListener('keydown', onKey);
      resizeObserver.disconnect();
      cancelAnimationFrame(s.rafId);
      controls.dispose();
      renderer.dispose();
      if (mount.contains(renderer.domElement)) mount.removeChild(renderer.domElement);
      scene.traverse((obj) => {
        const m = obj as THREE.Mesh;
        if (m.isMesh) {
          m.geometry?.dispose();
          if (Array.isArray(m.material)) m.material.forEach((x) => x.dispose());
          else m.material?.dispose();
        }
      });
      s.skeleton    = null;
      s.skinnedMesh = null;
      s.mpData      = null;
      s.setupDone   = false;
      s.frameIndex  = 0;
    };
  }, [avatarUrl, animationUrl, fpsCap]);

  // ── render ─────────────────────────────────────────────────────────────────
  const accent = status === 'ready' ? '#48c78e' : status === 'error' ? '#ff6b6b' : '#8ab4f8';

  return (
    <div
      style={{
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        width: '100%', minHeight: '100vh', background: BG_PAGE,
        padding: '1.5rem', boxSizing: 'border-box',
        fontFamily: "'JetBrains Mono', 'Fira Code', monospace",
      }}
    >
      <div
        style={{
          position: 'relative', width, height, borderRadius: '16px', overflow: 'hidden',
          background: BG_BOX,
          border: '1px solid rgba(100, 116, 139, 0.25)',
          boxShadow: '0 12px 36px rgba(0, 0, 0, 0.1)',
        }}
      >
        <div ref={mountRef} style={{ width: '100%', height: '100%' }} />

        {(status === 'loading' || status === 'error') && (
          <div
            style={{
              position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column',
              alignItems: 'center', justifyContent: 'center',
              background: 'rgba(10, 11, 16, 0.8)', backdropFilter: 'blur(6px)',
              color: status === 'error' ? '#ff6b6b' : '#8ab4f8',
              gap: '1rem', pointerEvents: 'none',
            }}
          >
            {status === 'loading' && (
              <svg width="40" height="40" viewBox="0 0 40 40" style={{ animation: 'spin 1s linear infinite' }}>
                <circle cx="20" cy="20" r="16" fill="none" stroke="#8ab4f8" strokeWidth="3" strokeDasharray="60 40" />
                <style>{`@keyframes spin{to{transform:rotate(360deg)}}`}</style>
              </svg>
            )}
            <span style={{ fontSize: '0.85rem', letterSpacing: '0.08em', opacity: 0.9 }}>
              {loadMsg || (status === 'error' ? 'Load failed' : 'Loading…')}
            </span>
          </div>
        )}

        <div
          style={{
            position: 'absolute', top: 14, right: 14, padding: '4px 10px', borderRadius: 6,
            fontSize: '0.65rem', letterSpacing: '0.12em', textTransform: 'uppercase',
            background: 'rgba(255, 255, 255, 0.06)',
            border: `1px solid ${accent}66`,
            color: accent,
          }}
        >
          {status}
        </div>

        {status === 'ready' && (
          <div
            style={{
              position: 'absolute', top: 14, left: 14, fontSize: '0.65rem',
              letterSpacing: '0.08em', color: 'rgba(138, 180, 248, 0.55)', lineHeight: 1.7,
            }}
          >
            <div>Drag — orbit</div>
            <div>Scroll — zoom</div>
            <div>I — arm IK · C — constraints · F — fingers · R — reset view</div>
          </div>
        )}
      </div>
    </div>
  );
}