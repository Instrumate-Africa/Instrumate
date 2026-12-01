// src/components/AvatarStage.tsx
import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { ThreeMpPose } from './RPMThreeMpPose';
import type { MpLandmark } from './RPMThreeMpPose';

// ─── types ────────────────────────────────────────────────────────────────────
interface AvatarStageProps {
  /** Path (relative to /public) to the .glb avatar. Default: '/female.glb' */
  avatarUrl?: string;
  /** Path (relative to /public) to the MediaPipe JSON animation. Default: '/BETTER_smoothed_frozen.json' */
  animationUrl?: string;
  /** How many world units in front of the camera the MP skeleton is projected. Default: 4 */
  mpDistFromCam?: number;
  /** Vertical offset applied after projection. Default: (0, -1, 0) */
  mpOffset?: THREE.Vector3;
  /** Playback FPS cap (0 = uncapped). Default: 30 */
  fpsCap?: number;
  /** Width of the centered display box. Default: 'min(90vw, 800px)' */
  width?: string | number;
  /** Height of the centered display box. Default: 'min(75vh, 600px)' */
  height?: string | number;
}

type LoadStatus = 'idle' | 'loading' | 'ready' | 'error';

// ─── component ────────────────────────────────────────────────────────────────
export default function AvatarStage({
  avatarUrl      = '/female.glb',
  animationUrl   = '/BETTER_smoothed_frozen.json',
  mpDistFromCam  = 4.0,
  mpOffset       = new THREE.Vector3(0, -1, 0),
  fpsCap         = 30,
  width          = 'min(90vw, 800px)',
  height         = 'min(75vh, 600px)',
}: AvatarStageProps) {
  const mountRef  = useRef<HTMLDivElement>(null);
  const stateRef  = useRef<{
    renderer:   THREE.WebGLRenderer | null;
    rafId:      number;
    frameIndex: number;
    skeleton:   THREE.Skeleton | null;
    mpData:     MpLandmark[][] | null;
    mpPose:     ThreeMpPose;
    camera:     THREE.PerspectiveCamera | null;
    controls:   OrbitControls | null;
    scene:      THREE.Scene | null;
    lastTs:     number;
  }>({
    renderer: null, rafId: 0, frameIndex: 0,
    skeleton: null, mpData: null,
    mpPose: new ThreeMpPose(),
    camera: null, controls: null, scene: null, lastTs: 0,
  });

  const [status,   setStatus]   = useState<LoadStatus>('idle');
  const [loadMsg,  setLoadMsg]  = useState('');

  // ── main effect: Three.js lifecycle ────────────────────────────────────────
  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return;

    const s = stateRef.current;
    setStatus('loading');
    setLoadMsg('Initialising renderer…');

    // ── scene (transparent background, no fog) ───────────────────────────────
    const scene = new THREE.Scene();
    s.scene = scene;

    // ── camera ───────────────────────────────────────────────────────────────
    const camera = new THREE.PerspectiveCamera(
      55,
      mount.clientWidth / mount.clientHeight,
      0.01,
      1000
    );
    camera.position.set(0, 1.5, 5);
    s.camera = camera;

    // ── renderer (alpha: true for transparent canvas) ────────────────────────
    const renderer = new THREE.WebGLRenderer({
      antialias: true,
      alpha: true,
      powerPreference: 'high-performance',
    });
    renderer.setClearColor(0x000000, 0);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setSize(mount.clientWidth, mount.clientHeight);
    renderer.shadowMap.enabled   = true;
    renderer.shadowMap.type      = THREE.PCFSoftShadowMap;
    renderer.outputColorSpace    = THREE.SRGBColorSpace;
    renderer.toneMapping         = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.2;
    mount.appendChild(renderer.domElement);
    s.renderer = renderer;

    // ── orbit controls ───────────────────────────────────────────────────────
    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.enablePan     = false;
    controls.minDistance   = 0.5;
    controls.maxDistance   = 20;
    controls.target.set(0, 1.2, 0);
    controls.update();
    s.controls = controls;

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

    const ambLight = new THREE.HemisphereLight(0xffffff, 0x888888, 0.8);
    scene.add(ambLight);

    // ── subtle grid & shadow-only ground ─────────────────────────────────────
    const grid = new THREE.GridHelper(6, 12, 0x99aacc, 0xccd6e6);
    (grid.material as THREE.Material).opacity = 0.25;
    (grid.material as THREE.Material).transparent = true;
    scene.add(grid);

    const groundGeo = new THREE.PlaneGeometry(20, 20);
    const groundMat = new THREE.ShadowMaterial({ opacity: 0.18 });
    const ground = new THREE.Mesh(groundGeo, groundMat);
    ground.rotation.x = -Math.PI / 2;
    ground.receiveShadow = true;
    scene.add(ground);

    // Hide any debug landmark/bone meshes or lines attached by ThreeMpPose
    const mpPoseAny = s.mpPose as unknown as Record<string, unknown>;
    for (const val of Object.values(mpPoseAny)) {
      if (val instanceof THREE.Object3D) {
        val.visible = false;
      }
    }

    // ── load avatar ──────────────────────────────────────────────────────────
    setLoadMsg('Loading avatar…');
    const gltfLoader = new GLTFLoader();

    gltfLoader.load(
      avatarUrl,
      (gltf) => {
        gltf.scene.traverse((node) => {
          if ((node as THREE.Mesh).isMesh) {
            node.castShadow    = true;
            node.receiveShadow = true;
          }
          if ((node as THREE.SkinnedMesh).isSkinnedMesh) {
            s.skeleton = (node as THREE.SkinnedMesh).skeleton;
          }
        });

        scene.add(gltf.scene);

        // ── auto-frame camera ──────────────────────────────────────────────
        const box    = new THREE.Box3().setFromObject(gltf.scene);
        const size   = new THREE.Vector3();
        const center = new THREE.Vector3();
        box.getSize(size);
        box.getCenter(center);

        ground.position.y = box.min.y;
        grid.position.y   = box.min.y + 0.001;

        const torsoY = center.y * 0.65;
        controls.target.set(center.x, torsoY, center.z);

        const maxDim = Math.max(size.x, size.y, size.z);
        const fovRad = camera.fov * (Math.PI / 180);
        let dist     = Math.abs(maxDim / (2 * Math.tan(fovRad / 2)));
        dist        *= 1.8;

        camera.position.set(center.x, torsoY, center.z + dist);
        camera.lookAt(center.x, torsoY, center.z);
        controls.update();

        if (s.mpData) setStatus('ready');
      },
      (xhr) => {
        if (xhr.total) {
          const pct = Math.round((xhr.loaded / xhr.total) * 100);
          setLoadMsg(`Avatar: ${pct}%`);
        }
      },
      (err) => {
        console.error('GLB load error', err);
        setStatus('error');
        setLoadMsg('Failed to load avatar');
      }
    );

    // ── load MediaPipe JSON ──────────────────────────────────────────────────
    setLoadMsg('Loading animation data…');
    fetch(animationUrl)
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json() as Promise<MpLandmark[][]>;
      })
      .then((data) => {
        s.mpData = data;
        if (s.skeleton) setStatus('ready');
      })
      .catch((err) => {
        console.error('JSON load error', err);
        setStatus('error');
        setLoadMsg('Failed to load animation JSON');
      });

    // ── animation loop ───────────────────────────────────────────────────────
    const frameDuration = fpsCap > 0 ? 1000 / fpsCap : 0;

    function animate(ts: number) {
      s.rafId = requestAnimationFrame(animate);

      if (frameDuration > 0 && ts - s.lastTs < frameDuration) return;
      s.lastTs = ts;

      if (s.skeleton && s.mpData && s.camera) {
        const mpFrame = s.mpData[s.frameIndex];

        s.mpPose.updateMpLandmarks(mpFrame);
        s.mpPose.transformToWorld(s.camera, mpDistFromCam, mpOffset);
        s.mpPose.add3dJointsForMixamo();
        s.mpPose.rigSolverForMixamo(s.skeleton);

        for (const val of Object.values(mpPoseAny)) {
          if (val instanceof THREE.Object3D && val.visible) {
            val.visible = false;
          }
        }

        s.frameIndex = (s.frameIndex + 1) % s.mpData.length;
      }

      controls.update();
      renderer.render(scene, camera);
    }

    s.rafId = requestAnimationFrame(animate);

    // ── resize observer for the centered display box ─────────────────────────
    const resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const { width: w, height: h } = entry.contentRect;
        if (w > 0 && h > 0) {
          camera.aspect = w / h;
          camera.updateProjectionMatrix();
          renderer.setSize(w, h);
        }
      }
    });
    resizeObserver.observe(mount);

    // ── cleanup ───────────────────────────────────────────────────────────────
    return () => {
      resizeObserver.disconnect();
      cancelAnimationFrame(s.rafId);
      controls.dispose();
      renderer.dispose();
      if (mount.contains(renderer.domElement)) {
        mount.removeChild(renderer.domElement);
      }
      scene.traverse((obj) => {
        if ((obj as THREE.Mesh).isMesh) {
          (obj as THREE.Mesh).geometry?.dispose();
          const mat = (obj as THREE.Mesh).material;
          if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
          else mat?.dispose();
        }
      });
      s.renderer   = null;
      s.skeleton   = null;
      s.mpData     = null;
      s.camera     = null;
      s.controls   = null;
      s.scene      = null;
      s.frameIndex = 0;
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [avatarUrl, animationUrl]);

  // ── render ─────────────────────────────────────────────────────────────────
  return (
    <div
      style={{
        display:        'flex',
        alignItems:     'center',
        justifyContent: 'center',
        width:          '100%',
        minHeight:      '100vh',
        background:     'transparent',
        padding:        '1.5rem',
        boxSizing:      'border-box',
        fontFamily:     "'JetBrains Mono', 'Fira Code', monospace",
      }}
    >
      {/* Centered Display Box */}
      <div
        style={{
          position:     'relative',
          width,
          height,
          borderRadius: '16px',
          overflow:     'hidden',
          background:   'transparent',
          border:       '1px solid rgba(100, 116, 139, 0.25)',
          boxShadow:    '0 12px 36px rgba(0, 0, 0, 0.1)',
        }}
      >
        {/* Three.js canvas mount */}
        <div
          ref={mountRef}
          style={{ width: '100%', height: '100%' }}
        />

        {/* Loading / Error overlay */}
        {(status === 'loading' || status === 'error') && (
          <div
            style={{
              position:       'absolute',
              inset:          0,
              display:        'flex',
              flexDirection:  'column',
              alignItems:     'center',
              justifyContent: 'center',
              background:     'rgba(255, 255, 255, 0.6)',
              backdropFilter: 'blur(6px)',
              color:          status === 'error' ? '#dc2626' : '#2563eb',
              gap:            '1rem',
              pointerEvents:  'none',
            }}
          >
            {status === 'loading' && (
              <svg width="40" height="40" viewBox="0 0 40 40" style={{ animation: 'spin 1s linear infinite' }}>
                <circle cx="20" cy="20" r="16" fill="none" stroke="#2563eb" strokeWidth="3" strokeDasharray="60 40" />
                <style>{`@keyframes spin{to{transform:rotate(360deg)}}`}</style>
              </svg>
            )}
            <span style={{ fontSize: '0.85rem', letterSpacing: '0.08em', opacity: 0.9 }}>
              {loadMsg || (status === 'error' ? 'Load failed' : 'Loading…')}
            </span>
          </div>
        )}

        {/* Status badge */}
        <div
          style={{
            position:      'absolute',
            top:           14,
            right:         14,
            padding:       '4px 10px',
            borderRadius:  6,
            fontSize:      '0.65rem',
            letterSpacing: '0.12em',
            textTransform: 'uppercase',
            background:    status === 'ready'   ? 'rgba(22, 163, 74, 0.12)'
                         : status === 'error'   ? 'rgba(220, 38, 38, 0.12)'
                         : 'rgba(37, 99, 235, 0.1)',
            border: `1px solid ${
              status === 'ready' ? 'rgba(22, 163, 74, 0.35)'
              : status === 'error' ? 'rgba(220, 38, 38, 0.35)'
              : 'rgba(37, 99, 235, 0.25)'
            }`,
            color: status === 'ready' ? '#16a34a' : status === 'error' ? '#dc2626' : '#2563eb',
          }}
        >
          {status}
        </div>

        {/* Controls hint */}
        {status === 'ready' && (
          <div
            style={{
              position:      'absolute',
              top:           14,
              left:          14,
              fontSize:      '0.65rem',
              letterSpacing: '0.08em',
              color:         'rgba(71, 85, 105, 0.75)',
              lineHeight:    1.7,
            }}
          >
            <div>Drag — orbit</div>
            <div>Scroll — zoom</div>
          </div>
        )}
      </div>
    </div>
  );
}