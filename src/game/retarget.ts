import * as THREE from 'three/webgpu';

/** Knight bone (GLTFLoader name minus its "_NN" suffix) <- Mesh2Motion bone. Unlisted bones keep their bind local. */
const MAP: Record<string, string> = { rootx: 'pelvis', spine_01x: 'spine_03', neckx: 'neck_01', headx: 'head' };
for (const s of ['l', 'r']) {
  Object.assign(MAP, {
    [`shoulder${s}`]: `clavicle_${s}`, [`arm_stretch${s}`]: `upperarm_${s}`, [`forearm_stretch${s}`]: `lowerarm_${s}`, [`hand${s}`]: `hand_${s}`,
    [`thigh_stretch${s}`]: `thigh_${s}`, [`leg_stretch${s}`]: `calf_${s}`, [`foot${s}`]: `foot_${s}`, [`toes_01${s}`]: `ball_${s}`,
  });
  for (const f of ['index', 'middle', 'ring', 'pinky', 'thumb']) for (const i of [1, 2, 3]) MAP[`${f}${i}${s}`] = `${f}_0${i}_${s}`;
}

const LIMB = /^(arm_stretch|forearm_stretch|hand|thigh_stretch|leg_stretch|index|middle|ring|pinky|thumb)/;

/** t: knight bone, s: source bone, k = QsRest^-1 * QtAligned */
interface Pair { t: THREE.Object3D; s: THREE.Object3D; k: THREE.Quaternion }
type Side = 't' | 's';

const _q = new THREE.Quaternion(), _p = new THREE.Quaternion(), _r = new THREE.Quaternion();
const _a = new THREE.Vector3(), _b = new THREE.Vector3(), _c = new THREE.Vector3(), _v = new THREE.Vector3();

/** b - a in world space, on the knight ('t') or the source rig ('s') */
const span = (a: Pair, b: Pair, o: Side, out: THREE.Vector3) => b[o].getWorldPosition(out).sub(a[o].getWorldPosition(_v));

/** rotate `o` by world-space `r` about its own origin, keep the subtree's world matrices current */
function rotate(o: THREE.Object3D, r: THREE.Quaternion) {
  o.getWorldQuaternion(_q);
  o.quaternion.copy(o.parent!.getWorldQuaternion(_p).invert().multiply(r).multiply(_q));
  o.updateMatrixWorld(true);
}

/**
 * Retargets Mesh2Motion clips onto the knight by world-rotation deltas between aligned rest poses
 * (SkeletonUtils.retarget needs identical rests and bone axes; these rigs share neither).
 * `target` and `source` (the skeleton.glb scene, T-pose) must be unparented / at identity while this runs.
 * Leaves the knight in its bind pose. Output: one quaternion track per mapped bone + the hip position.
 * ponytail: rotations + scaled hip only, no foot IK: ankles sit ~2 cm low and sink up to ~10 cm in deep lunges
 * (sword-regular-b) because the knight's legs are relatively longer. Two-bone foot IK fixes it if it shows.
 */
export function createRetargeter(target: THREE.Object3D, skeleton: THREE.Skeleton, source: THREE.Object3D) {
  skeleton.pose();
  target.updateMatrixWorld(true);
  source.updateMatrixWorld(true);

  const pairs: Pair[] = []; // top-down (traverse is pre-order)
  target.traverse((t) => {
    const n = (t as THREE.Bone).isBone ? MAP[t.name.replace(/_\d+$/, '')] : undefined;
    const s = n ? source.getObjectByName(n) : undefined;
    if (s) pairs.push({ t, s, k: new THREE.Quaternion() });
  });
  const mapped = new Set(pairs.map((p) => p.t));

  // align the knight's A-pose limbs to the source T-pose: aim each limb bone at its mapped child.
  // Torso, clavicles and feet are left alone: both rests already mean "standing straight", and aiming them
  // would bake the source's spine curve (15-30 deg) and foot pitch into the knight.
  for (const p of pairs) {
    if (!LIMB.test(p.t.name)) continue;
    const kids = pairs.filter((c) => c.t.parent === p.t || (c.t.parent!.parent === p.t && !mapped.has(c.t.parent!))); // skip *_base metacarpals
    const c = kids.find((k) => /middle/.test(k.t.name)) ?? kids[0]; // hands aim at the middle finger
    if (!c) continue; // last finger segments
    rotate(p.t, _r.setFromUnitVectors(span(p, c, 't', _a).normalize(), span(p, c, 's', _b).normalize()));
    const i = kids.find((k) => /index/.test(k.t.name)), m = kids.find((k) => /pinky/.test(k.t.name));
    if (i && m) { // hands: also match palm roll (pinky -> index) about the shared axis, so the sword grip turns right
      rotate(p.t, _r.setFromUnitVectors(span(m, i, 't', _a).projectOnPlane(_b).normalize(), span(m, i, 's', _c).projectOnPlane(_b).normalize()));
    }
  }
  for (const p of pairs) p.k.copy(p.s.getWorldQuaternion(_q).invert()).multiply(p.t.getWorldQuaternion(_p));

  const hip = pairs[0]; // root.x
  const tHip0 = hip.t.getWorldPosition(new THREE.Vector3()), sHip0 = hip.s.getWorldPosition(new THREE.Vector3());
  const hipScale = tHip0.y / sHip0.y;
  skeleton.pose();

  const mixer = new THREE.AnimationMixer(source);
  return (clip: THREE.AnimationClip) => {
    // every source key: tracks are keyframe-reduced, so no single track has them all (jump-air's longest: 59 of 75)
    const times = Float32Array.from(new Set(clip.tracks.flatMap((t) => Array.from(t.times)))).sort();
    const qv = pairs.map(() => new Float32Array(times.length * 4)), hv = new Float32Array(times.length * 3);
    const action = mixer.clipAction(clip).setLoop(THREE.LoopOnce, 1);
    action.clampWhenFinished = true; // last key = last pose, not a wrap to frame 0
    action.play();
    times.forEach((time, f) => {
      mixer.setTime(time);
      source.updateMatrixWorld(true);
      pairs.forEach((p, i) => { // desiredWorld = Qs(t) * QsRest^-1 * QtT; local = parentWorld(t)^-1 * desiredWorld
        p.t.quaternion.copy(p.t.parent!.getWorldQuaternion(_p).invert().multiply(p.s.getWorldQuaternion(_q).multiply(p.k)));
        p.t.quaternion.toArray(qv[i], f * 4);
      });
      const w = hip.s.getWorldPosition(_a).sub(sHip0).multiplyScalar(hipScale).add(tHip0);
      hip.t.parent!.worldToLocal(w).toArray(hv, f * 3);
    });
    action.stop(); // restores the source rest pose
    mixer.uncacheClip(clip);
    skeleton.pose();
    return new THREE.AnimationClip(clip.name, clip.duration, [
      ...pairs.map((p, i) => new THREE.QuaternionKeyframeTrack(`${p.t.name}.quaternion`, times, qv[i])),
      new THREE.VectorKeyframeTrack(`${hip.t.name}.position`, times, hv),
    ]);
  };
}
