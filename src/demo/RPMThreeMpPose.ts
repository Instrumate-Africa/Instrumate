// src/components/RPMThreeMpPose.ts
// MediaPipe pose -> Mixamo/RPM skeleton solver (TypeScript port).
//
// Pipeline per frame:
//   1. transformToBody()        landmarks -> fixed body frame (no camera dependence)
//   2. add3dJointsForMixamo()   virtual joints (spine, neck, head, clavicle points)
//   3. rigSolverForMixamo()     direction matching down the hierarchy, then:
//        - chest twist, joint limits, arm IK, torso/head keep-out
//
// Toggles (all on by default): useArmIK, useConstraints

import {
  Quaternion,
  Vector3,
  Matrix4,
  MathUtils,
  Skeleton,
  Bone,
  SkinnedMesh,
} from 'three';

// ─── types ───────────────────────────────────────────────────────────────────
export interface MpLandmark {
  x: number;
  y: number;
  z: number;
  visibility?: number;
}

export interface MpFrameObject {
  pose: MpLandmark[];
  left_hand?: MpLandmark[];
  right_hand?: MpLandmark[];
}

/** A frame is either a bare 33-landmark pose array, or an object with `pose` (+ optional hands). */
export type MpFrame = MpLandmark[] | MpFrameObject;

export type Side = 'Left' | 'Right';

interface TorsoSettings { a: number; b: number; cz: number; margin: number }
interface HeadSettings { up: number; r: number; margin: number }
interface Ellipse { a: number; b: number; cz: number }
interface SegmentHit { depth: number; at: Vector3 | null; t: number }

const getPoseLandmarks = (frame: MpFrame): MpLandmark[] | undefined => (
  Array.isArray(frame) ? frame : frame?.pose
);

const getBone = (skeleton: Skeleton, name: string): Bone => {
  const bone = skeleton.getBoneByName(name);
  if (!bone) throw new Error(`Bone "${name}" not found in skeleton`);
  return bone;
};

class ThreeMpPose {
  pose3dDict: Record<string, Vector3> = {};
  newJoints3D: Record<string, Vector3> = {};
  mpHierarchy: Record<string, unknown> = {};

  name_to_index: Record<string, number>;
  index_to_name: Record<number, string>;

  srcJoints: MpLandmark[] = [];
  handLandmarks: Partial<Record<Side, Vector3[]>> = {};
  poseLandmarks: Record<string, MpLandmark> = {};

  // settings
  freezeHips = true;
  freezeLegs = true;
  depthScale = 1.0;       // < 1 flattens MediaPipe's noisy z
  smooth = 0.9;           // fraction of remaining error removed per frame at 60 FPS
  useArmIK = true;
  useConstraints = true;
  maxChestTwist = 45;     // degrees
  reachPercentile = 0.5;

  limits: Record<string, number> = {
    Spine: 25, Spine1: 25, Spine2: 30,
    Neck: 40, Head: 50,
    LeftShoulder: 15, RightShoulder: 15,
  };

  torso: TorsoSettings = { a: 0.42, b: 0.30, cz: 0, margin: 0.05 };
  limbRadius = 0.14;
  head: HeadSettings = { up: 0.28, r: 0.30, margin: 0.03 };

  /** 0 = copy data finger directions, 1 = aim finger joints at data joint positions. */
  fingerPositionBlend = 0.5;
  headCalibrate = true;
  headDeadzone = 3;       // degrees
  neckShare = 0.4;
  headNeutral = new Quaternion();

  rest: Record<string, Quaternion> | null = null;
  dataReach: Record<Side, number> | null = null;
  R_hips = new Matrix4();
  restHipsPos = new Vector3();

  torsoBone: Bone | null = null;
  headBone: Bone | null = null;
  torsoY: [number, number] = [0, 1];
  swLocal = 1;
  swWorld = 1;
  restWorld: Record<string, Quaternion> = {};

  private _warned = false;

  constructor() {
    this.name_to_index = {
      nose: 0, left_eye_inner: 1, left_eye: 2, left_eye_outer: 3,
      right_eye_inner: 4, right_eye: 5, right_eye_outer: 6,
      left_ear: 7, right_ear: 8, mouse_left: 9, mouse_right: 10,
      left_shoulder: 11, right_shoulder: 12, left_elbow: 13, right_elbow: 14,
      left_wrist: 15, right_wrist: 16, left_pinky: 17, right_pinky: 18,
      left_index: 19, right_index: 20, left_thumb: 21, right_thumb: 22,
      left_hip: 23, right_hip: 24, left_knee: 25, right_knee: 26,
      left_ankle: 27, right_ankle: 28, left_heel: 29, right_heel: 30,
      left_foot_index: 31, right_foot_index: 32,
    };
    this.index_to_name = {};
    for (const [key, value] of Object.entries(this.name_to_index)) {
      this.index_to_name[value] = key;
    }
  }

  numSrcLandmarks(): number {
    return Object.keys(this.index_to_name).length;
  }

  // ------------------------------------------------------------------
  // Setup: call ONCE after avatar + JSON are loaded and BEFORE the first solve,
  // while the skeleton is still in its rest pose.
  // ------------------------------------------------------------------
  setup(skeleton: Skeleton, frames: MpFrame[], mesh: SkinnedMesh | null = null): void {
    if (!Array.isArray(frames) || frames.length === 0) {
      throw new TypeError('Pose data must contain at least one frame.');
    }
    const hips = getBone(skeleton, 'Hips');
    hips.updateWorldMatrix(true, true);
    this.restHipsPos.copy(hips.position);   // keep the avatar standing where it was authored

    const rest: Record<string, Quaternion> = {};
    skeleton.bones.forEach((b) => { rest[b.name] = b.quaternion.clone(); });
    this.rest = rest;

    const torsoBone = getBone(skeleton, 'Spine1');
    this.torsoBone = torsoBone;
    const inv = torsoBone.matrixWorld.clone().invert();
    const lp = (n: string) => getBone(skeleton, n).getWorldPosition(new Vector3()).applyMatrix4(inv);
    this.torsoY = [lp('Hips').y, lp('Neck').y];
    this.swLocal = lp('LeftArm').distanceTo(lp('RightArm'));
    const wpos = (n: string) => getBone(skeleton, n).getWorldPosition(new Vector3());
    this.swWorld = wpos('LeftArm').distanceTo(wpos('RightArm'));
    this.headBone = getBone(skeleton, 'Head');
    this.restWorld = {};
    for (const n of ['Spine2', 'Neck', 'Head']) {
      this.restWorld[n] = getBone(skeleton, n).getWorldQuaternion(new Quaternion());
    }
    this.headNeutral = this.headCalibrate ? this.estimateHeadNeutral(frames) : new Quaternion();
    if (mesh) this.measureTorso(skeleton, mesh);

    const P = (f: MpLandmark[], i: number) => new Vector3(f[i].x, -f[i].y, -f[i].z * this.depthScale);
    const pct = (a: number[]) => a.sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * this.reachPercentile))];
    const reach = (s: number, e: number, w: number) => pct(frames.map((frame) => {
      const pose = getPoseLandmarks(frame);
      if (!Array.isArray(pose) || pose.length < 33) {
        throw new TypeError('Each pose frame must contain at least 33 pose landmarks.');
      }
      return P(pose, s).distanceTo(P(pose, e)) + P(pose, e).distanceTo(P(pose, w));
    }));
    this.dataReach = { Left: reach(11, 13, 15), Right: reach(12, 14, 16) };
  }

  updateMpLandmarks(frame: MpFrame): void {
    const mediapipeJoints = getPoseLandmarks(frame);
    if (!Array.isArray(mediapipeJoints) || mediapipeJoints.length < 33) {
      throw new TypeError('Each frame must be a 33-landmark pose array or an object with a pose array.');
    }
    this.srcJoints = mediapipeJoints;
    this.handLandmarks = {};
    for (const side of ['Left', 'Right'] as Side[]) {
      const hand = frame && !Array.isArray(frame)
        ? (frame as unknown as Record<string, MpLandmark[] | undefined>)[`${side.toLowerCase()}_hand`]
        : undefined;
      if (hand !== undefined) {
        if (!Array.isArray(hand) || hand.length !== 21) {
          throw new TypeError(`${side} hand data must contain exactly 21 landmarks.`);
        }
        this.handLandmarks[side] = hand.map((point) => (
          new Vector3(point.x, -point.y, -point.z * this.depthScale)
        ));
      }
    }
    const dict: Record<string, MpLandmark> = {};
    mediapipeJoints.forEach((landmark, i) => {
      dict[this.index_to_name[i]] = landmark;
    });
    this.poseLandmarks = dict;
  }

  // Landmarks -> fixed body frame (y up, +z = front). Not tied to the camera.
  transformToBody(): void {
    this.pose3dDict = {};
    for (const [key, v] of Object.entries(this.poseLandmarks)) {
      this.pose3dDict[key] = new Vector3(v.x, -v.y, -v.z * this.depthScale);
    }
  }

  add3dJointsForMixamo(): void {
    const D = this.pose3dDict;
    const center_hips = new Vector3().addVectors(D['left_hip'], D['right_hip']).multiplyScalar(0.5);
    const mp_left_shoulder = D['left_shoulder'];
    const mp_right_shoulder = D['right_shoulder'];
    const center_shoulders = new Vector3().addVectors(mp_left_shoulder, mp_right_shoulder).multiplyScalar(0.5);
    const center_ear = new Vector3().addVectors(D['left_ear'], D['right_ear']).multiplyScalar(0.5);

    const dir_spine = new Vector3().subVectors(center_shoulders, center_hips).normalize();
    const dir_shoulders = new Vector3().subVectors(mp_right_shoulder, mp_left_shoulder);
    const length_spine = new Vector3().subVectors(center_shoulders, center_hips).length();

    this.newJoints3D['hips'] = new Vector3().addVectors(center_hips, dir_spine.clone().multiplyScalar(length_spine / 9.0));
    this.newJoints3D['spine0'] = new Vector3().addVectors(center_hips, dir_spine.clone().multiplyScalar(length_spine / 9.0 * 3));
    this.newJoints3D['spine1'] = new Vector3().addVectors(center_hips, dir_spine.clone().multiplyScalar(length_spine / 9.0 * 5));
    this.newJoints3D['spine2'] = new Vector3().addVectors(center_hips, dir_spine.clone().multiplyScalar(length_spine / 9.0 * 7));
    const neck = new Vector3().addVectors(center_shoulders, dir_spine.clone().multiplyScalar(length_spine / 9.0));
    this.newJoints3D['neck'] = neck;
    this.newJoints3D['shoulder_left'] = new Vector3().addVectors(mp_left_shoulder, dir_shoulders.clone().multiplyScalar(1 / 3.0));
    this.newJoints3D['shoulder_right'] = new Vector3().addVectors(mp_left_shoulder, dir_shoulders.clone().multiplyScalar(2 / 3.0));

    const dir_head = new Vector3().subVectors(center_ear, neck);
    this.newJoints3D['head'] = new Vector3().addVectors(neck, dir_head.clone().multiplyScalar(0.5));

    for (const [key, value] of Object.entries(this.newJoints3D)) {
      this.pose3dDict[key] = value;
    }
  }

  // ------------------------------------------------------------------
  // Math helpers
  // ------------------------------------------------------------------
  computeR(A: Vector3, B: Vector3): Matrix4 {
    const q = new Quaternion().setFromUnitVectors(A.clone().normalize(), B.clone().normalize());
    return new Matrix4().makeRotationFromQuaternion(q);
  }

  computeR_hips(): Matrix4 {
    const hip_joint = this.pose3dDict['hips'];
    let u = new Vector3().subVectors(this.pose3dDict['left_hip'], this.pose3dDict['right_hip']).normalize();
    const v = new Vector3().subVectors(this.pose3dDict['neck'], hip_joint).normalize();
    const w = new Vector3().crossVectors(u, v).normalize();
    u = new Vector3().crossVectors(v, w).normalize();
    return new Matrix4().makeBasis(u, v, w);
  }

  computeJointParentR(
    nameBone: string,
    nameSkeletonJoint: string,
    nameMpJoint: string,
    nameMpJointParent: string,
    R_chain: Matrix4,
    skeleton: Skeleton,
  ): Matrix4 {
    const skeletonJoint = getBone(skeleton, nameSkeletonJoint);
    const rest = this.rest?.[nameBone] ?? new Quaternion();
    const restDirection = skeletonJoint.position.clone().applyQuaternion(rest).normalize();
    const v = new Vector3().subVectors(this.pose3dDict[nameMpJoint], this.pose3dDict[nameMpJointParent]).normalize();
    const desired = v.applyMatrix4(R_chain.clone().transpose());
    const swing = new Quaternion().setFromUnitVectors(restDirection, desired);
    return new Matrix4().makeRotationFromQuaternion(swing.multiply(rest));
  }

  limitedQuat(name: string, q: Quaternion): Quaternion {
    const max = this.limits[name];
    if (!this.useConstraints || max === undefined || !this.rest || !this.rest[name]) return q;
    const rest = this.rest[name];
    const ang = 2 * Math.acos(Math.min(1, Math.abs(q.dot(rest))));
    const maxRad = MathUtils.degToRad(max);
    if (ang <= maxRad) return q;
    return rest.clone().slerp(q, maxRad / ang);
  }

  // ------------------------------------------------------------------
  // Rig solver
  // ------------------------------------------------------------------
  rigSolverForMixamo(skeleton: Skeleton, deltaSeconds = 1 / 60): void {
    const dt = MathUtils.clamp(deltaSeconds, 0, 0.1);
    const alpha = this.smooth >= 1 ? 1 : 1 - Math.pow(1 - this.smooth, dt * 60);
    const get = (n: string) => getBone(skeleton, n);
    const rotM = (bone: Bone) => new Matrix4().makeRotationFromQuaternion(bone.quaternion);

    const aim = (
      name: string, childName: string, mpJoint: string, mpParent: string,
      R_chain: Matrix4, limit = true,
    ) => {
      const R = this.computeJointParentR(name, childName, mpJoint, mpParent, R_chain, skeleton);
      let q = new Quaternion().setFromRotationMatrix(R);
      if (limit) q = this.limitedQuat(name, q);
      get(name).quaternion.slerp(q, alpha);
    };

    // hips
    const R_hips = this.computeR_hips();
    this.R_hips = R_hips;
    const hips = get('Hips');
    hips.position.copy(this.restHipsPos);   // was set(0,0,0), which sank the avatar into the floor
    if (this.freezeHips) {
      hips.quaternion.copy(this.rest?.Hips ?? new Quaternion());
    } else {
      hips.quaternion.slerp(new Quaternion().setFromRotationMatrix(R_hips), alpha);
    }

    // spine swing
    const R_chain = R_hips.clone();
    aim('Spine', 'Spine1', 'spine1', 'spine0', R_chain);
    R_chain.multiply(rotM(get('Spine')));
    aim('Spine1', 'Spine2', 'spine2', 'spine1', R_chain);
    R_chain.multiply(rotM(get('Spine1')));

    // Spine2: swing + chest twist
    {
      const Rsw = this.computeJointParentR('Spine2', 'Neck', 'neck', 'spine2', R_chain, skeleton);
      const qSwing = this.limitedQuat('Spine2', new Quaternion().setFromRotationMatrix(Rsw));
      let theta = 0;
      if (this.useConstraints) {
        const R_chest = R_chain.clone().multiply(new Matrix4().makeRotationFromQuaternion(qSwing));
        const s = new Vector3()
          .subVectors(this.pose3dDict['left_shoulder'], this.pose3dDict['right_shoulder'])
          .normalize()
          .applyMatrix4(R_chest.clone().transpose());
        theta = Math.atan2(-s.z, s.x);
        const maxT = MathUtils.degToRad(this.maxChestTwist);
        theta = MathUtils.clamp(theta, -maxT, maxT);
      }
      const qTarget = qSwing.clone().multiply(new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), theta));
      get('Spine2').quaternion.slerp(qTarget, alpha);
    }
    R_chain.multiply(rotM(get('Spine2')));
    const R_spines = R_chain.clone();

    // neck and head
    this.solveHead(skeleton, alpha);

    // arms
    for (const side of ['Left', 'Right'] as Side[]) {
      const n = side.toLowerCase();
      const Rc = R_spines.clone();
      aim(`${side}Shoulder`, `${side}Arm`, `${n}_shoulder`, `shoulder_${n}`, Rc);
      Rc.multiply(rotM(get(`${side}Shoulder`)));
      aim(`${side}Arm`, `${side}ForeArm`, `${n}_elbow`, `${n}_shoulder`, Rc, false);
      Rc.multiply(rotM(get(`${side}Arm`)));
      aim(`${side}ForeArm`, `${side}Hand`, `${n}_wrist`, `${n}_elbow`, Rc, false);
      Rc.multiply(rotM(get(`${side}ForeArm`)));
      aim(`${side}Hand`, `${side}HandIndex1`, `${n}_index`, `${n}_wrist`, Rc, false);
    }

    if (this.useArmIK && this.dataReach) {
      this.solveArmIK(skeleton, 'Left', alpha);
      this.solveArmIK(skeleton, 'Right', alpha);
    }

    for (const side of ['Left', 'Right'] as Side[]) {
      if (this.handLandmarks?.[side]) {
        this.solveHand(skeleton, side, alpha);
      } else {
        for (const finger of ['Thumb', 'Index', 'Middle', 'Ring', 'Pinky']) {
          for (let segment = 1; segment <= 4; segment += 1) {
            const name = `${side}Hand${finger}${segment}`;
            const bone = skeleton.getBoneByName(name);
            if (bone && this.rest?.[name]) bone.quaternion.slerp(this.rest[name], alpha);
          }
        }
      }
    }

    this.sanitize(skeleton);
    // legs remain frozen
  }

  // ------------------------------------------------------------------
  // Head
  // ------------------------------------------------------------------
  headInChest(P: Record<string, Vector3>): Quaternion {
    const frame = (xv: Vector3, uv: Vector3) => {
      const x = xv.clone().normalize();
      const z = new Vector3().crossVectors(x, uv).normalize();
      const y = new Vector3().crossVectors(z, x).normalize();
      return new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(x, y, z));
    };
    const mid = (a: string, b: string) => new Vector3().addVectors(P[a], P[b]).multiplyScalar(0.5);
    const chest = frame(
      new Vector3().subVectors(P.left_shoulder, P.right_shoulder),
      mid('left_shoulder', 'right_shoulder').sub(mid('left_hip', 'right_hip')),
    );
    const head = frame(
      new Vector3().subVectors(P.left_ear, P.right_ear),
      mid('left_eye', 'right_eye').sub(mid('mouse_left', 'mouse_right')),
    );
    return chest.invert().multiply(head);
  }

  estimateHeadNeutral(frames: MpFrame[]): Quaternion {
    const qs: Quaternion[] = [];
    for (const frame of frames) {
      const pose = getPoseLandmarks(frame);
      if (!pose) continue;
      const P: Record<string, Vector3> = {};
      for (const [name, i] of Object.entries(this.name_to_index)) {
        P[name] = new Vector3(pose[i].x, -pose[i].y, -pose[i].z * this.depthScale);
      }
      qs.push(this.headInChest(P));
    }
    if (qs.length === 0) return new Quaternion();
    let mean = qs[0].clone();
    for (let pass = 0; pass < 2; pass += 1) {
      const acc = new Quaternion(0, 0, 0, 0);
      for (const q of qs) {
        const sign = q.dot(mean) < 0 ? -1 : 1;
        acc.set(acc.x + sign * q.x, acc.y + sign * q.y, acc.z + sign * q.z, acc.w + sign * q.w);
      }
      mean = acc.normalize();
    }
    return mean;
  }

  deadzone(q: Quaternion, deg: number): Quaternion {
    const ang = 2 * Math.acos(Math.min(1, Math.abs(q.w)));
    const dz = MathUtils.degToRad(deg);
    if (ang <= dz) return new Quaternion();
    return new Quaternion().slerp(q, (ang - dz) / ang);
  }

  solveHead(skeleton: Skeleton, alpha: number): void {
    const get = (n: string) => getBone(skeleton, n);
    const spine2 = get('Spine2'), neck = get('Neck'), head = get('Head');
    get('Hips').updateMatrixWorld(true);

    const rel = this.headInChest(this.pose3dDict);
    let delta = rel.clone().multiply(this.headNeutral.clone().invert());
    if (delta.w < 0) delta.set(-delta.x, -delta.y, -delta.z, -delta.w);
    delta = this.deadzone(delta, this.headDeadzone);

    const chestQ = spine2.getWorldQuaternion(new Quaternion());
    const follow = chestQ.multiply(this.restWorld.Spine2.clone().invert());

    const neckTarget = follow.clone()
      .multiply(new Quaternion().slerp(delta, this.neckShare))
      .multiply(this.restWorld.Neck);
    const parentInv = spine2.getWorldQuaternion(new Quaternion()).invert();
    const neckLocal = this.limitedQuat('Neck', parentInv.multiply(neckTarget));
    neck.quaternion.slerp(neckLocal, alpha);
    neck.updateMatrixWorld(true);

    const headTarget = follow.clone().multiply(delta).multiply(this.restWorld.Head);
    const neckInv = neck.getWorldQuaternion(new Quaternion()).invert();
    const headLocal = this.limitedQuat('Head', neckInv.multiply(headTarget));
    head.quaternion.slerp(headLocal, alpha);
    head.updateMatrixWorld(true);
  }

  // ------------------------------------------------------------------
  // IK
  // ------------------------------------------------------------------
  aimBone(bone: Bone, child: Bone, target: Vector3, alpha = 1): void {
    bone.updateWorldMatrix(true, true);
    const p = bone.getWorldPosition(new Vector3());
    const cur = child.getWorldPosition(new Vector3()).sub(p);
    const des = target.clone().sub(p);
    if (cur.lengthSq() < 1e-8 || des.lengthSq() < 1e-8) return;
    cur.normalize();
    des.normalize();
    const dq = new Quaternion().setFromUnitVectors(cur, des);
    const bq = bone.getWorldQuaternion(new Quaternion());
    const pq = bone.parent!.getWorldQuaternion(new Quaternion());
    const targetLocal = pq.invert().multiply(dq.multiply(bq));
    bone.quaternion.slerp(targetLocal, alpha);
    bone.updateMatrixWorld(true);
  }

  torsoEllipse(): Ellipse {
    const rad = this.limbRadius * this.swLocal;
    return {
      a: Math.min(this.torso.a * this.swLocal + rad, 0.47 * this.swLocal),
      b: this.torso.b * this.swLocal + rad,
      cz: this.torso.cz * this.swLocal,
    };
  }

  torsoDepth(p: Vector3): number {
    if (!this.useConstraints || !this.torsoBone) return 0;
    this.torsoBone.updateWorldMatrix(true, false);
    const l = p.clone().applyMatrix4(this.torsoBone.matrixWorld.clone().invert());
    if (l.y < this.torsoY[0] || l.y > this.torsoY[1]) return 0;
    const { a, b, cz } = this.torsoEllipse();
    const r = Math.hypot(l.x / a, (l.z - cz) / b);
    return r >= 1 ? 0 : (1 - r) * Math.min(a, b);
  }

  pushOutOfTorso(p: Vector3): Vector3 {
    if (!this.useConstraints || !this.torsoBone) return p;
    this.torsoBone.updateWorldMatrix(true, false);
    const m = this.torsoBone.matrixWorld;
    const l = p.clone().applyMatrix4(m.clone().invert());
    if (l.y < this.torsoY[0] || l.y > this.torsoY[1]) return p;
    const { a, b, cz } = this.torsoEllipse();
    const r = Math.hypot(l.x / a, (l.z - cz) / b);
    if (r >= 1) return p;
    const k = 1 + this.torso.margin;
    if (r < 1e-3) { l.x = 0; l.z = cz + b * k; }
    else { l.x *= k / r; l.z = cz + (l.z - cz) * k / r; }
    return l.applyMatrix4(m);
  }

  measureTorso(skeleton: Skeleton, mesh: SkinnedMesh): void {
    try {
      const g = mesh.geometry;
      const pos = g.attributes.position;
      const si = g.attributes.skinIndex;
      const sw = g.attributes.skinWeight;
      if (!pos || !si || !sw || !this.torsoBone) return;
      const spine = new Set(['Spine', 'Spine1', 'Spine2']);
      const isSpine = skeleton.bones.map((b) => spine.has(b.name));
      mesh.updateWorldMatrix(true, false);
      const inv = this.torsoBone.matrixWorld.clone().invert();
      const v = new Vector3();
      const xs: number[] = [], zs: number[] = [];
      for (let i = 0; i < pos.count; i += 1) {
        let w = 0;
        for (let k = 0; k < 4; k += 1) if (isSpine[si.getComponent(i, k)]) w += sw.getComponent(i, k);
        if (w < 0.8) continue;
        v.fromBufferAttribute(pos, i).applyMatrix4(mesh.matrixWorld).applyMatrix4(inv);
        if (v.y < this.torsoY[0] || v.y > this.torsoY[1]) continue;
        xs.push(Math.abs(v.x)); zs.push(v.z);
      }
      if (xs.length < 50) return;
      const q = (arr: number[], f: number) => arr.slice().sort((a, b) => a - b)[Math.min(arr.length - 1, Math.floor(arr.length * f))];
      const halfW = q(xs, 0.9), zFront = q(zs, 0.97), zBack = q(zs, 0.03);
      this.torso.a = Math.min(0.9, halfW / this.swLocal);
      this.torso.b = ((zFront - zBack) / 2) / this.swLocal;
      this.torso.cz = ((zFront + zBack) / 2) / this.swLocal;
      console.log('Measured torso (shoulder-widths): half-width', this.torso.a.toFixed(2),
        'half-depth', this.torso.b.toFixed(2), 'centre offset', this.torso.cz.toFixed(2), 'from', xs.length, 'vertices');
    } catch (e) {
      console.warn('measureTorso failed, keeping default torso ellipse:', e);
    }
  }

  pushOutOfHead(p: Vector3): Vector3 {
    if (!this.useConstraints || !this.headBone) return p;
    this.headBone.updateWorldMatrix(true, false);
    const hq = this.headBone.getWorldQuaternion(new Quaternion());
    const up = new Vector3(0, 1, 0).applyQuaternion(hq);
    const c = this.headBone.getWorldPosition(new Vector3()).addScaledVector(up, this.head.up * this.swWorld);
    const R = this.head.r * this.swWorld * (1 + this.head.margin);
    const d = p.clone().sub(c);
    const len = d.length();
    if (len >= R) return p;
    if (len < 1e-6) d.set(0, 0, 1).applyQuaternion(hq); else d.divideScalar(len);
    return c.addScaledVector(d, R);
  }

  keepOut(p: Vector3): Vector3 { return this.pushOutOfHead(this.pushOutOfTorso(p)); }

  headDepth(p: Vector3): number {
    if (!this.useConstraints || !this.headBone) return 0;
    this.headBone.updateWorldMatrix(true, false);
    const hq = this.headBone.getWorldQuaternion(new Quaternion());
    const up = new Vector3(0, 1, 0).applyQuaternion(hq);
    const c = this.headBone.getWorldPosition(new Vector3()).addScaledVector(up, this.head.up * this.swWorld);
    const R = (this.head.r * (1 + this.head.margin) + this.limbRadius) * this.swWorld;
    return Math.max(0, R - p.distanceTo(c));
  }

  segmentPenetration(a: Vector3, b: Vector3, tStart = 0, samples = 10): SegmentHit {
    let depth = 0, t = 0;
    let at: Vector3 | null = null;
    const p = new Vector3();
    for (let i = 0; i <= samples; i += 1) {
      if (i / samples < tStart) continue;
      p.lerpVectors(a, b, i / samples);
      const d = this.torsoDepth(p) + this.headDepth(p);
      if (d > depth) { depth = d; at = p.clone(); t = i / samples; }
    }
    return { depth, at, t };
  }

  sanitize(skeleton: Skeleton): void {
    for (const b of skeleton.bones) {
      const q = b.quaternion;
      if (!Number.isFinite(q.x + q.y + q.z + q.w) || Math.abs(q.lengthSq() - 1) > 0.05) {
        if (!this._warned) { console.warn('Invalid rotation on bone, reset to rest:', b.name); this._warned = true; }
        if (this.rest && this.rest[b.name]) q.copy(this.rest[b.name]); else q.identity();
        b.updateMatrixWorld(true);
      }
    }
  }

  // Two-bone IK for one arm.
  solveArmIK(skeleton: Skeleton, side: Side, alpha = 1): void {
    if (!this.dataReach) return;
    const get = (n: string) => getBone(skeleton, side + n);
    const upper = get('Arm'), fore = get('ForeArm'), hand = get('Hand'), index = get('HandIndex1');
    const n = side.toLowerCase(), P = this.pose3dDict;
    const sh = P[`${n}_shoulder`];

    upper.updateWorldMatrix(true, true);
    const A = upper.getWorldPosition(new Vector3());
    const B = fore.getWorldPosition(new Vector3());
    const C = hand.getWorldPosition(new Vector3());
    const l1 = A.distanceTo(B), l2 = B.distanceTo(C);
    const scale = (l1 + l2) / this.dataReach[side];

    const toLocal = this.R_hips.clone().transpose();
    const hipsQ = getBone(skeleton, 'Hips').getWorldQuaternion(new Quaternion());
    const place = (p: Vector3) => p.clone().sub(sh).applyMatrix4(toLocal)
      .multiplyScalar(scale).applyQuaternion(hipsQ).add(A);

    const T = place(P[`${n}_wrist`]);
    const dir = T.clone().sub(A);
    const d = MathUtils.clamp(dir.length(), Math.abs(l1 - l2) + 1e-4, l1 + l2 - 1e-4);
    dir.normalize();

    const hint = place(P[`${n}_elbow`]).sub(A);
    let perp = hint.clone().sub(dir.clone().multiplyScalar(hint.dot(dir)));
    if (perp.lengthSq() < 1e-8) {
      for (const fb of [new Vector3(0, -1, 0), new Vector3(0, 0, -1), new Vector3(1, 0, 0)]) {
        perp = fb.clone().sub(dir.clone().multiplyScalar(fb.dot(dir)));
        if (perp.lengthSq() > 1e-8) break;
      }
    }
    perp.normalize();

    let W = this.keepOut(A.clone().addScaledVector(dir, d));
    const swivels: number[] = [0];
    for (let deg = 20; deg <= 180; deg += 20) swivels.push(MathUtils.degToRad(deg), -MathUtils.degToRad(deg));
    let E: Vector3 | null = null;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const dv = W.clone().sub(A);
      const dd = MathUtils.clamp(dv.length(), Math.abs(l1 - l2) + 1e-4, l1 + l2 - 1e-4);
      dv.normalize();
      W = A.clone().addScaledVector(dv, dd);
      let pp = hint.clone().sub(dv.clone().multiplyScalar(hint.dot(dv)));
      if (pp.lengthSq() < 1e-8) pp = perp.clone().sub(dv.clone().multiplyScalar(perp.dot(dv)));
      pp.normalize();
      const cosA = (l1 * l1 + dd * dd - l2 * l2) / (2 * l1 * dd);
      const sinA = Math.sqrt(Math.max(0, 1 - cosA * cosA));
      let best: Vector3 | null = null, bestPen = Infinity;
      for (const phi of swivels) {
        const cand = A.clone().addScaledVector(dv, l1 * cosA)
          .addScaledVector(pp.clone().applyAxisAngle(dv, phi), l1 * sinA);
        const pen = this.segmentPenetration(A, cand, 0.4).depth + this.segmentPenetration(cand, W).depth;
        if (pen < bestPen) { bestPen = pen; best = cand; }
        if (pen < 1e-6) break;
      }
      E = best;
      if (bestPen < 1e-6) break;
      const hit = this.segmentPenetration(A, W, 0.4);
      if (hit.at) {
        const out = this.keepOut(hit.at).sub(hit.at);
        W.add(out.multiplyScalar(1 / Math.max(hit.t, 0.3)));
      } else {
        W = this.keepOut(W);
      }
    }
    if (!E) return;

    this.aimBone(upper, fore, E, alpha);
    this.aimBone(fore, hand, W, alpha);

    const handAim = this.keepOut(place(P[`${n}_index`]).sub(place(P[`${n}_wrist`])).add(W));
    for (let i = 0; i < 3; i += 1) {
      const mid = W.clone().lerp(handAim, 0.5);
      const out = this.keepOut(mid).sub(mid);
      if (out.lengthSq() < 1e-10) break;
      handAim.add(out.multiplyScalar(2));
    }
    this.aimBone(hand, index, handAim, alpha);
  }

  // Optional MediaPipe Hands retargeting.
  solveHand(skeleton: Skeleton, side: Side, alpha = 1): void {
    const points = this.handLandmarks[side];
    if (!points) return;
    const wrist = points[0];
    const hand = getBone(skeleton, `${side}Hand`);
    const indexMcp = getBone(skeleton, `${side}HandIndex1`);
    const pinkyMcp = getBone(skeleton, `${side}HandPinky1`);
    const middleMcp = getBone(skeleton, `${side}HandMiddle1`);

    hand.updateWorldMatrix(true, true);
    const wristWorld = hand.getWorldPosition(new Vector3());
    const middleWorld = middleMcp.getWorldPosition(new Vector3());
    const sourcePalmLength = wrist.distanceTo(points[9]);
    const targetPalmLength = wristWorld.distanceTo(middleWorld);
    if (sourcePalmLength < 1e-6 || targetPalmLength < 1e-6) return;

    const scale = targetPalmLength / sourcePalmLength;
    const hipsQ = getBone(skeleton, 'Hips').getWorldQuaternion(new Quaternion());
    const dataToHips = this.R_hips.clone().transpose();
    const dataDirectionToWorld = (v: Vector3) => v.clone()
      .applyMatrix4(dataToHips)
      .applyQuaternion(hipsQ);
    const targetPoint = (point: Vector3) => wristWorld.clone().add(
      dataDirectionToWorld(point.clone().sub(wrist)).multiplyScalar(scale),
    );

    const makeBasis = (origin: Vector3, index: Vector3, pinky: Vector3): Matrix4 | null => {
      const x = index.clone().sub(origin).normalize();
      const y = pinky.clone().sub(origin);
      if (x.lengthSq() < 1e-8) return null;
      y.addScaledVector(x, -y.dot(x)).normalize();
      if (y.lengthSq() < 1e-8) return null;
      const z = new Vector3().crossVectors(x, y).normalize();
      y.crossVectors(z, x).normalize();
      return new Matrix4().makeBasis(x, y, z);
    };

    const sourceBasis = makeBasis(wrist, points[5], points[17]);
    const targetBasis = makeBasis(
      wristWorld,
      indexMcp.getWorldPosition(new Vector3()),
      pinkyMcp.getWorldPosition(new Vector3()),
    );
    if (!sourceBasis || !targetBasis) return;
    const sourceWorldBasis = new Matrix4().makeBasis(
      dataDirectionToWorld(new Vector3(1, 0, 0).applyMatrix4(sourceBasis)),
      dataDirectionToWorld(new Vector3(0, 1, 0).applyMatrix4(sourceBasis)),
      dataDirectionToWorld(new Vector3(0, 0, 1).applyMatrix4(sourceBasis)),
    );
    const basisCorrection = new Quaternion()
      .setFromRotationMatrix(sourceWorldBasis)
      .multiply(new Quaternion().setFromRotationMatrix(targetBasis).invert());
    const parentQ = hand.parent!.getWorldQuaternion(new Quaternion());
    const handWorldQ = hand.getWorldQuaternion(new Quaternion());
    const desiredHandLocal = parentQ.invert().multiply(basisCorrection.multiply(handWorldQ));
    hand.quaternion.slerp(desiredHandLocal, alpha);
    hand.updateMatrixWorld(true);

    const fingers = [
      { name: 'Thumb', start: 1 },
      { name: 'Index', start: 5 },
      { name: 'Middle', start: 9 },
      { name: 'Ring', start: 13 },
      { name: 'Pinky', start: 17 },
    ];
    for (const finger of fingers) {
      for (let segment = 0; segment < 3; segment += 1) {
        const bone = getBone(skeleton, `${side}Hand${finger.name}${segment + 1}`);
        const child = getBone(skeleton, `${side}Hand${finger.name}${segment + 2}`);
        const from = targetPoint(points[finger.start + segment]);
        const to = targetPoint(points[finger.start + segment + 1]);
        const bonePosition = bone.getWorldPosition(new Vector3());
        const end = bonePosition.clone().add(to.clone().sub(from)).lerp(to, this.fingerPositionBlend);
        this.aimBone(bone, child, end, alpha);
      }
    }
  }
}

export { ThreeMpPose };