// src/components/SignAvatar.tsx
//
// A "lazy" signing avatar: it loads the model, stands in its rest pose, and does nothing until the
// parent passes `animationData` (the MediaPipe frames returned by the backend). Every time
// `animationData` changes it resets to the rest pose, re-calibrates on the new frames and plays them.
//
//   <SignAvatar animationData={animationData} loading={loading} />
//
import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { ThreeMpPose } from '../demo/RPMThreeMpPose';
import type { MpFrame } from '../demo/RPMThreeMpPose';

// ─── types ────────────────────────────────────────────────────────────────────
export interface SignAnimation {
  animation_data: MpFrame[];
}

interface SignAvatarProps {
  /** Path (relative to /public) to the .glb avatar. Default: '/female.glb' */
  avatarUrl?: string;
  /** Frames from the backend. null/empty = avatar idles in its rest pose. */
  animationData?: SignAnimation | null;
  /** True while the parent is waiting on the backend (shows "Translating…"). */
  loading?: boolean;
  /** Playback FPS cap (0 = uncapped). Default: 30 */
  fpsCap?: number;
  /** Scene + container background colour. Default: '#111318' */
  background?: string;
  /** Hides the status badge and the controls hint (for marketing / embed use). */
  minimal?: boolean;
}

type AvatarStatus = 'loading' | 'idle' | 'playing' | 'error';

interface BoneSnapshot { bone: THREE.Bone; position: THREE.Vector3; quaternion: THREE.Quaternion }

interface StageState {
  rafId: number;
  frameIndex: number;
  root: THREE.Object3D | null;
  skeleton: THREE.Skeleton | null;
  skinnedMesh: THREE.SkinnedMesh | null;
  restPose: BoneSnapshot[];
  mpData: MpFrame[] | null;     // frames currently playing (null = idle)
  mpPose: ThreeMpPose;
  lastTs: number;
  lastSolveTs: number;
}

// ─── framing constants (tweak these) ─────────────────────────────────────────
const FRAME_HEIGHT = 1.9;  // visible height, in "hips→head" spans. Smaller = zoom in
const FRAME_WIDTH  = 2.4;  // visible width, in spans (room for arms). Smaller = zoom in
const FRAME_CENTER = 0.8;  // look-at height: 0 = hips, 1 = head. Higher = more headroom

// ─── component ────────────────────────────────────────────────────────────────
export default function SignAvatar({
  avatarUrl     = '/female.glb',
  animationData = null,
  loading       = false,
  fpsCap        = 30,
  background    = '#111318',
  minimal       = false,
}: SignAvatarProps) {
  const mountRef  = useRef<HTMLDivElement>(null);
  const framesRef = useRef<MpFrame[] | null>(null);   // latest frames from the parent (survives remounts)
  const stateRef  = useRef<StageState>({
    rafId: 0, frameIndex: 0,
    root: null, skeleton: null, skinnedMesh: null, restPose: [],
    mpData: null, mpPose: new ThreeMpPose(),
    lastTs: 0, lastSolveTs: 0,
  });

  const [status,  setStatus]  = useState<AvatarStatus>('loading');
  const [message, setMessage] = useState('Loading avatar…');

  // put every bone back to the pose it had when the GLB loaded
  const restoreRest = () => {
    const s = stateRef.current;
    for (const { bone, position, quaternion } of s.restPose) {
      bone.position.copy(position);
      bone.quaternion.copy(quaternion);
    }
    s.root?.updateMatrixWorld(true);
  };

  // start (or stop) playing whatever is in framesRef. Safe to call at any time.
  const applyAnimation = () => {
    const s = stateRef.current;
    if (!s.skeleton) return;                 // avatar not loaded yet: GLB onLoad will call us again

    const frames = framesRef.current;
    restoreRest();                           // setup() must always see the rest pose
    s.frameIndex  = 0;
    s.lastSolveTs = 0;

    if (!frames || frames.length === 0) {
      s.mpData = null;
      setStatus('idle');
      setMessage('');
      return;
    }

    try {
      s.mpPose.setup(s.skeleton, frames, s.skinnedMesh);
      s.mpData = frames;
      setStatus('playing');
      setMessage('');
    } catch (err) {
      console.error('Could not start animation:', err);
      s.mpData = null;
      setStatus('error');
      setMessage('Animation data is invalid');
    }
  };

  // ── backend data arrives (or is cleared) ──────────────────────────────────
  useEffect(() => {
    framesRef.current = animationData?.animation_data ?? null;
    applyAnimation();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [animationData]);

  // ── three.js lifecycle ─────────────────────────────────────────────────────
  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return;

    const s = stateRef.current;
    s.mpPose      = new ThreeMpPose();
    s.root        = null;
    s.skeleton    = null;
    s.skinnedMesh = null;
    s.restPose    = [];
    s.mpData      = null;
    s.frameIndex  = 0;
    s.lastTs      = 0;
    s.lastSolveTs = 0;

    let disposed = false;
    setStatus('loading');
    setMessage('Loading avatar…');

    const initW = mount.clientWidth  || 800;
    const initH = mount.clientHeight || 450;

    // ── scene / camera / renderer ────────────────────────────────────────────
    const scene = new THREE.Scene();
    scene.background = new THREE.Color(background);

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
      const dist = Math.max(
        (span * FRAME_HEIGHT) / (2 * tanHalf),
        (span * FRAME_WIDTH)  / (2 * tanHalf * camera.aspect),
      );
      controls.minDistance = dist * 0.4;
      controls.maxDistance = dist * 2.5;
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

    // ── floor ────────────────────────────────────────────────────────────────
    const grid = new THREE.GridHelper(10, 20, 0x334466, 0x222233);
    (grid.material as THREE.Material).opacity = 0.4;
    (grid.material as THREE.Material).transparent = true;
    scene.add(grid);

    const ground = new THREE.Mesh(
      new THREE.PlaneGeometry(20, 20),
      new THREE.MeshStandardMaterial({ color: 0x141820, roughness: 0.9, metalness: 0.05 }),
    );
    ground.rotation.x = -Math.PI / 2;
    ground.receiveShadow = true;
    scene.add(ground);

    // ── load avatar ──────────────────────────────────────────────────────────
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
            mesh.frustumCulled = false;   // skinned meshes are culled by rest-pose bounds
          }
        });

        scene.add(gltf.scene);
        gltf.scene.updateMatrixWorld(true);
        s.root = gltf.scene;

        if (!s.skeleton) {
          setStatus('error');
          setMessage('Avatar has no skeleton');
          return;
        }

        // remember the authored rest pose so every new animation starts from it
        s.restPose = s.skeleton.bones.map((bone) => ({
          bone,
          position: bone.position.clone(),
          quaternion: bone.quaternion.clone(),
        }));

        // frame from the skeleton, not the bounding box
        const boneP = (n: string) =>
          s.skeleton?.getBoneByName(n)?.getWorldPosition(new THREE.Vector3());
        const hipsP = boneP('Hips');
        const headP = boneP('Head');

        const box = new THREE.Box3().setFromObject(gltf.scene);
        ground.position.y = box.min.y;
        grid.position.y   = box.min.y + 0.001;

        if (hipsP && headP) {
          const span = headP.y - hipsP.y;
          frameInfo = {
            span,
            center: new THREE.Vector3(hipsP.x, hipsP.y + span * FRAME_CENTER, hipsP.z),
          };
          applyFrame();
        }

        // data may have arrived before the avatar finished loading
        applyAnimation();
      },
      undefined,
      (err) => {
        console.error('GLB load error', err);
        setStatus('error');
        setMessage('Failed to load avatar');
      },
    );

    // ── animation loop: idle until frames exist ──────────────────────────────
    const frameDuration = fpsCap > 0 ? 1000 / fpsCap : 0;

    const animate = (ts: number) => {
      s.rafId = requestAnimationFrame(animate);

      if (s.skeleton && s.mpData && s.mpData.length > 0) {
        if (frameDuration === 0 || ts - s.lastTs >= frameDuration) {
          const dt = s.lastSolveTs ? (ts - s.lastSolveTs) / 1000 : 1 / 60;
          s.lastTs = ts;
          s.lastSolveTs = ts;

          try {
            s.mpPose.updateMpLandmarks(s.mpData[s.frameIndex]);
            s.mpPose.transformToBody();            // fixed body frame, independent of camera
            s.mpPose.add3dJointsForMixamo();
            s.mpPose.rigSolverForMixamo(s.skeleton, dt);
          } catch (err) {
            console.error('Solver error, stopping animation:', err);
            s.mpData = null;
            setStatus('error');
            setMessage('Animation data is invalid');
          }

          if (s.mpData) s.frameIndex = (s.frameIndex + 1) % s.mpData.length;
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
      if (k === 'i') p.useArmIK = !p.useArmIK;
      if (k === 'c') p.useConstraints = !p.useConstraints;
      if (k === 'f') {
        const modes = [0, 0.5, 1];
        p.fingerPositionBlend = modes[(modes.indexOf(p.fingerPositionBlend) + 1) % modes.length];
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
      s.root = null;
      s.skeleton = null;
      s.skinnedMesh = null;
      s.restPose = [];
      s.mpData = null;
      s.frameIndex = 0;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [avatarUrl, fpsCap, background]);

  // ── render ─────────────────────────────────────────────────────────────────
  const overlayText =
    status === 'loading' || status === 'error' ? message
    : status === 'idle' && loading ? 'Translating…'
    : '';
  const showOverlay = status === 'loading' || status === 'error' || (status === 'idle' && loading);

  const badgeColor = status === 'playing' ? '#48c78e' : status === 'error' ? '#ff6b6b' : '#8ab4f8';

  return (
    <div
      style={{
        position: 'relative', width: '100%', height: '100%', background,
        fontFamily: "'JetBrains Mono', 'Fira Code', monospace",
      }}
    >
      <div ref={mountRef} style={{ width: '100%', height: '100%' }} />

      {showOverlay && (
        <div
          style={{
            position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column',
            alignItems: 'center', justifyContent: 'center',
            background: status === 'idle' ? 'rgba(10,11,16,0.45)' : 'rgba(10,11,16,0.82)',
            backdropFilter: 'blur(4px)',
            color: status === 'error' ? '#ff6b6b' : '#8ab4f8',
            gap: '1rem', pointerEvents: 'none',
          }}
        >
          {status !== 'error' && (
            <svg width="40" height="40" viewBox="0 0 40 40" style={{ animation: 'spin 1s linear infinite' }}>
              <circle cx="20" cy="20" r="16" fill="none" stroke="#8ab4f8" strokeWidth="3" strokeDasharray="60 40" />
              <style>{`@keyframes spin{to{transform:rotate(360deg)}}`}</style>
            </svg>
          )}
          <span style={{ fontSize: '0.85rem', letterSpacing: '0.08em', opacity: 0.9 }}>{overlayText}</span>
        </div>
      )}

      {/* status badge */}
      <div
        style={{
          display: minimal ? 'none' : 'block',
          position: 'absolute', top: 12, left: 12, padding: '4px 10px', borderRadius: 4,
          fontSize: '0.65rem', letterSpacing: '0.12em', textTransform: 'uppercase',
          background: 'rgba(255,255,255,0.06)',
          border: `1px solid ${badgeColor}66`,
          color: badgeColor, pointerEvents: 'none',
        }}
      >
        {status === 'idle' ? 'awaiting translation' : status}
      </div>

      {!minimal && status !== 'loading' && status !== 'error' && (
        <div
          style={{
            position: 'absolute', top: 12, right: 12, fontSize: '0.65rem', letterSpacing: '0.08em',
            color: 'rgba(138,180,248,0.45)', lineHeight: 1.7, pointerEvents: 'none',
          }}
        >
          <div>Drag — orbit</div>
          <div>Scroll — zoom</div>
          <div>R — reset view</div>
        </div>
      )}
    </div>
  );
}