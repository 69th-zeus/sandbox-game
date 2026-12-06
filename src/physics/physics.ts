import * as THREE from 'three/webgpu';
import initJolt from 'jolt-physics/wasm-compat';

type J = Awaited<ReturnType<typeof initJolt>>;
type Shape = initJolt.Shape;
type BodyID = initJolt.BodyID;

/** Object layers: static world, everything that moves, and small debris that only hits the static world
 * (smashed pieces start interpenetrating; among themselves they would explode). The character queries as MOVING. */
export const STATIC = 0, MOVING = 1, DEBRIS = 2;

export interface DynamicOpts {
  mass?: number;
  friction?: number;
  restitution?: number;
  linearDamping?: number;
  angularDamping?: number;
  /** continuous collision for fast small pieces */
  ccd?: boolean;
  /** DEBRIS layer: collides with the static world only */
  debris?: boolean;
}

/** A dynamic body driving a render object (position + rotation copied after every step). */
export interface Dyn {
  id: BodyID;
  object: THREE.Object3D;
  sleeping: boolean;
}

export interface RayHit { distance: number; point: THREE.Vector3; key: number }

const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();

/**
 * Thin wrapper over Jolt (single-threaded wasm-compat build: no SharedArrayBuffer, no separate .wasm fetch).
 * Owns the world, the terrain heightfield, static colliders, dynamic props synced to meshes, and ray casts.
 * Every body the world builder adds is tagged with a group so a reseed can drop them all at once.
 */
export class Physics {
  private readonly dyn = new Map<number, Dyn>();
  private rayCast?: initJolt.RRayCast;
  private rayCol?: initJolt.CastRayClosestHitCollisionCollector;
  private raySet?: initJolt.RayCastSettings;
  private readonly groups = new Map<string, BodyID[]>();
  private readonly v: initJolt.Vec3;
  private readonly rv: initJolt.RVec3;
  private readonly q: initJolt.Quat;
  readonly bodies: initJolt.BodyInterface;
  readonly system: initJolt.PhysicsSystem;
  /** filters a MOVING query uses (character, camera ray) */
  readonly bp: initJolt.DefaultBroadPhaseLayerFilter;
  readonly ol: initJolt.DefaultObjectLayerFilter;
  readonly bodyFilter: initJolt.BodyFilter;
  readonly shapeFilter: initJolt.ShapeFilter;

  private constructor(readonly J: J, readonly jolt: initJolt.JoltInterface) {
    this.system = jolt.GetPhysicsSystem();
    this.bodies = this.system.GetBodyInterface();
    this.v = new J.Vec3(); this.rv = new J.RVec3(); this.q = new J.Quat();
    this.bp = new J.DefaultBroadPhaseLayerFilter(jolt.GetObjectVsBroadPhaseLayerFilter(), MOVING);
    this.ol = new J.DefaultObjectLayerFilter(jolt.GetObjectLayerPairFilter(), MOVING);
    this.bodyFilter = new J.BodyFilter();
    this.shapeFilter = new J.ShapeFilter();
  }

  static async create() {
    const J = await initJolt();
    const s = new J.JoltSettings();
    const pairs = new J.ObjectLayerPairFilterTable(3);
    pairs.EnableCollision(STATIC, MOVING);
    pairs.EnableCollision(MOVING, MOVING);
    pairs.EnableCollision(STATIC, DEBRIS);
    const bpi = new J.BroadPhaseLayerInterfaceTable(3, 2);
    bpi.MapObjectToBroadPhaseLayer(STATIC, new J.BroadPhaseLayer(STATIC));
    bpi.MapObjectToBroadPhaseLayer(MOVING, new J.BroadPhaseLayer(MOVING));
    bpi.MapObjectToBroadPhaseLayer(DEBRIS, new J.BroadPhaseLayer(MOVING));
    s.mObjectLayerPairFilter = pairs;
    s.mBroadPhaseLayerInterface = bpi;
    s.mObjectVsBroadPhaseLayerFilter = new J.ObjectVsBroadPhaseLayerFilterTable(bpi, 2, pairs, 3);
    const jolt = new J.JoltInterface(s);
    J.destroy(s);
    return new Physics(J, jolt);
  }

  vec(x: number, y: number, z: number) { this.v.Set(x, y, z); return this.v; }
  rvec(x: number, y: number, z: number) { this.rv.Set(x, y, z); return this.rv; }
  quat(q?: THREE.Quaternion) { if (q) this.q.Set(q.x, q.y, q.z, q.w); else this.q.Set(0, 0, 0, 1); return this.q; }
  static key(id: BodyID) { return id.GetIndexAndSequenceNumber(); }

  // --- shapes -----------------------------------------------------------------
  private make(settings: initJolt.ShapeSettings): Shape {
    const r = settings.Create();
    if (r.HasError()) throw new Error(`jolt shape: ${r.GetError().c_str()}`);
    const shape = r.Get();
    shape.AddRef(); // keep it alive past the settings object; addStatic/addDynamic hand this ref to the body
    this.J.destroy(settings);
    return shape;
  }
  box(hx: number, hy: number, hz: number) { return this.make(new this.J.BoxShapeSettings(this.vec(hx, hy, hz), Math.min(0.05, hx, hy, hz) * 0.5)); }
  /** vertical capsule with its bottom at the shape origin */
  capsule(height: number, radius: number) {
    const half = Math.max(0.01, height / 2 - radius);
    return this.make(new this.J.RotatedTranslatedShapeSettings(this.vec(0, half + radius, 0), this.J.Quat.prototype.sIdentity(), new this.J.CapsuleShapeSettings(half, radius)));
  }
  /** vertical cylinder with its bottom at the shape origin */
  cylinder(height: number, radius: number) {
    return this.make(new this.J.RotatedTranslatedShapeSettings(this.vec(0, height / 2, 0), this.J.Quat.prototype.sIdentity(), new this.J.CylinderShapeSettings(height / 2, radius, Math.min(0.05, radius * 0.5))));
  }
  /** convex hull of (at most ~256 evenly picked) positions, in the geometry's own space */
  hull(positions: ArrayLike<number>, max = 256) {
    const s = new this.J.ConvexHullShapeSettings();
    const n = positions.length / 3, stepN = Math.max(1, Math.floor(n / max));
    for (let i = 0; i < n; i += stepN) s.mPoints.push_back(this.vec(positions[3 * i], positions[3 * i + 1], positions[3 * i + 2])); // push_back copies
    return this.make(s);
  }
  /** static triangle mesh (landmarks); geometry in its own space, any index format */
  mesh(geometry: THREE.BufferGeometry) {
    const pos = geometry.getAttribute('position'), idx = geometry.getIndex();
    const verts = new this.J.VertexList(), tris = new this.J.IndexedTriangleList();
    const f3 = new this.J.Float3(0, 0, 0), tri = new this.J.IndexedTriangle();
    for (let i = 0; i < pos.count; i++) { f3.x = pos.getX(i); f3.y = pos.getY(i); f3.z = pos.getZ(i); verts.push_back(f3); }
    const n = idx ? idx.count : pos.count;
    for (let i = 0; i < n; i += 3) {
      const a = idx ? idx.getX(i) : i, b = idx ? idx.getX(i + 1) : i + 1, c = idx ? idx.getX(i + 2) : i + 2;
      tri.set_mIdx(0, a); tri.set_mIdx(1, b); tri.set_mIdx(2, c);
      tris.push_back(tri);
    }
    const mats = new this.J.PhysicsMaterialList();
    const s = new this.J.MeshShapeSettings(verts, tris, mats);
    s.Sanitize();
    const shape = this.make(s);
    this.J.destroy(verts); this.J.destroy(tris); this.J.destroy(f3); this.J.destroy(tri); this.J.destroy(mats);
    return shape;
  }

  // --- bodies -----------------------------------------------------------------
  /** CreateAndAddBody returns its BodyID in a shared temporary that the next call overwrites: keep a copy */
  private track(group: string, temp: BodyID) {
    const id = new this.J.BodyID(temp.GetIndexAndSequenceNumber());
    (this.groups.get(group) ?? this.groups.set(group, []).get(group)!).push(id);
    return id;
  }

  /**
   * Terrain chunk: `n` x `n` heights (row j = z) over a size x size square with its min corner at (x0, z0).
   * Neighbouring chunks share their border samples, so the seam is exact.
   */
  heightfield(samples: Float32Array, n: number, x0: number, z0: number, size: number, group: string) {
    const J = this.J;
    const s = new J.HeightFieldShapeSettings();
    const step = size / (n - 1);
    s.mOffset = this.vec(0, 0, 0); // setters copy
    s.mScale = this.vec(step, 1, step);
    s.mSampleCount = n;
    // Jolt pads a count that isn't a multiple of the block size with no-collision samples (checked in node); avoid the waste
    s.mBlockSize = [8, 7, 6, 5, 4, 3, 2].find((b) => n % b === 0) ?? 4;
    s.mHeightSamples.resize(n * n);
    new Float32Array(J.HEAPF32.buffer, J.getPointer(s.mHeightSamples.data()), n * n).set(samples); // view after resize: the heap may grow
    return this.addStatic(this.make(s), _p.set(x0, 0, z0), undefined, group);
  }

  addStatic(shape: Shape, pos: THREE.Vector3, rot: THREE.Quaternion | undefined, group: string) {
    const bcs = new this.J.BodyCreationSettings(shape, this.rvec(pos.x, pos.y, pos.z), this.quat(rot), this.J.EMotionType_Static, STATIC);
    const id = this.bodies.CreateAndAddBody(bcs, this.J.EActivation_DontActivate);
    this.J.destroy(bcs);
    shape.Release(); // the body holds its own ref: the shape dies with it
    return this.track(group, id);
  }

  /** dynamic body at the object's current world transform; the object is driven by the body afterwards */
  addDynamic(shape: Shape, object: THREE.Object3D, o: DynamicOpts, group: string) {
    const J = this.J;
    object.updateMatrixWorld(true);
    object.matrixWorld.decompose(_p, _q, new THREE.Vector3());
    const bcs = new J.BodyCreationSettings(shape, this.rvec(_p.x, _p.y, _p.z), this.quat(_q), J.EMotionType_Dynamic, o.debris ? DEBRIS : MOVING);
    bcs.mFriction = o.friction ?? 0.7;
    bcs.mRestitution = o.restitution ?? 0.1;
    bcs.mLinearDamping = o.linearDamping ?? 0.1;
    bcs.mAngularDamping = o.angularDamping ?? 0.3;
    if (o.ccd) bcs.mMotionQuality = J.EMotionQuality_LinearCast;
    if (o.mass) {
      bcs.mOverrideMassProperties = J.EOverrideMassProperties_CalculateInertia;
      bcs.mMassPropertiesOverride.mMass = o.mass;
    }
    const id = this.track(group, this.bodies.CreateAndAddBody(bcs, J.EActivation_Activate));
    J.destroy(bcs);
    shape.Release(); // the body holds its own ref: the shape dies with it
    const d: Dyn = { id, object, sleeping: false };
    this.dyn.set(Physics.key(id), d);
    return d;
  }

  impulse(id: BodyID, i: THREE.Vector3, at?: THREE.Vector3) {
    if (at) this.bodies.AddImpulse(id, this.vec(i.x, i.y, i.z), this.rvec(at.x, at.y, at.z));
    else this.bodies.AddImpulse(id, this.vec(i.x, i.y, i.z));
  }
  velocity(id: BodyID, linear: THREE.Vector3, angular?: THREE.Vector3) {
    this.bodies.SetLinearVelocity(id, this.vec(linear.x, linear.y, linear.z));
    if (angular) this.bodies.SetAngularVelocity(id, this.vec(angular.x, angular.y, angular.z));
  }

  remove(id: BodyID) {
    const k = Physics.key(id);
    this.dyn.delete(k);
    for (const ids of this.groups.values()) { const i = ids.findIndex((b) => Physics.key(b) === k); if (i >= 0) ids.splice(i, 1); }
    this.bodies.RemoveBody(id);
    this.bodies.DestroyBody(id);
    this.J.destroy(id);
  }

  /** drop every body tagged with this group (world regeneration) */
  clear(group: string) {
    for (const id of this.groups.get(group) ?? []) {
      this.dyn.delete(Physics.key(id));
      this.bodies.RemoveBody(id);
      this.bodies.DestroyBody(id);
      this.J.destroy(id);
    }
    this.groups.delete(group);
  }

  /** after adding many statics: rebuild the broadphase tree once */
  optimize() { this.system.OptimizeBroadPhase(); }

  step(dt: number) {
    this.jolt.Step(dt, dt > 1 / 55 ? 2 : 1);
    for (const d of this.dyn.values()) {
      const active = this.bodies.IsActive(d.id);
      if (!active && d.sleeping) continue;
      d.sleeping = !active;
      const p = this.bodies.GetPosition(d.id), r = this.bodies.GetRotation(d.id);
      d.object.position.set(p.GetX(), p.GetY(), p.GetZ());
      d.object.quaternion.set(r.GetX(), r.GetY(), r.GetZ(), r.GetW());
    }
  }

  /** closest hit along a ray against everything a MOVING body would hit (terrain, statics, props) */
  ray(o: THREE.Vector3, dir: THREE.Vector3, len: number): RayHit | null {
    const J = this.J;
    // reused: the camera casts every frame, and every `new` on the wasm heap needs a matching destroy
    const ray = (this.rayCast ??= new J.RRayCast()), col = (this.rayCol ??= new J.CastRayClosestHitCollisionCollector());
    ray.mOrigin = this.rvec(o.x, o.y, o.z);
    ray.mDirection = this.vec(dir.x * len, dir.y * len, dir.z * len);
    col.Reset();
    this.system.GetNarrowPhaseQuery().CastRay(ray, (this.raySet ??= new J.RayCastSettings()), col, this.bp, this.ol, this.bodyFilter, this.shapeFilter);
    if (!col.HadHit()) return null;
    const f = col.mHit.mFraction;
    return { distance: f * len, point: new THREE.Vector3().copy(o).addScaledVector(dir, f * len), key: Physics.key(col.mHit.mBodyID) };
  }
}

/**
 * Jolt CharacterVirtual: a swept capsule that walks slopes and steps, slides along walls and props,
 * and pushes dynamic bodies. The caller owns velocity (including gravity); this just moves and reports ground.
 */
export class Character {
  private readonly ch: initJolt.CharacterVirtual;
  private readonly upd: initJolt.ExtendedUpdateSettings;
  private readonly gravity: initJolt.Vec3;
  private readonly vel: initJolt.Vec3;

  constructor(private ph: Physics, radius: number, height: number, start: THREE.Vector3) {
    const J = ph.J;
    const s = new J.CharacterVirtualSettings();
    s.mShape = ph.capsule(height, radius);
    s.mMaxSlopeAngle = THREE.MathUtils.degToRad(46);
    s.mMass = 85;
    s.mMaxStrength = 260; // N: shoves barrels and firewood, can't move a felled trunk
    s.mCharacterPadding = 0.02;
    s.mPenetrationRecoverySpeed = 1;
    s.mPredictiveContactDistance = 0.1;
    s.mSupportingVolume = new J.Plane(J.Vec3.prototype.sAxisY(), -radius); // only the bottom sphere counts as standing
    this.ch = new J.CharacterVirtual(s, new J.RVec3(start.x, start.y, start.z), J.Quat.prototype.sIdentity(), ph.system);
    J.destroy(s);
    this.upd = new J.ExtendedUpdateSettings();
    this.upd.mStickToFloorStepDown = new J.Vec3(0, -0.45, 0);
    this.upd.mWalkStairsStepUp = new J.Vec3(0, 0.35, 0);
    this.gravity = new J.Vec3(0, -19, 0);
    this.vel = new J.Vec3();
  }

  get onGround() { return this.ch.GetGroundState() === this.ph.J.EGroundState_OnGround; }
  /** standing on something too steep to stand on (slides) */
  get onSteep() { return this.ch.GetGroundState() === this.ph.J.EGroundState_OnSteepGround; }

  teleport(p: THREE.Vector3) { this.ch.SetPosition(this.ph.rvec(p.x, p.y, p.z)); this.ch.SetLinearVelocity(this.ph.vec(0, 0, 0)); }

  /** move with velocity v for dt; writes the resolved position (feet) and velocity back */
  move(dt: number, v: THREE.Vector3, outPos: THREE.Vector3) {
    this.vel.Set(v.x, v.y, v.z);
    this.ch.SetLinearVelocity(this.vel);
    this.ch.ExtendedUpdate(dt, this.gravity, this.upd, this.ph.bp, this.ph.ol, this.ph.bodyFilter, this.ph.shapeFilter, this.ph.jolt.GetTempAllocator());
    const p = this.ch.GetPosition(), lv = this.ch.GetLinearVelocity();
    outPos.set(p.GetX(), p.GetY(), p.GetZ());
    v.set(lv.GetX(), lv.GetY(), lv.GetZ());
  }
}
