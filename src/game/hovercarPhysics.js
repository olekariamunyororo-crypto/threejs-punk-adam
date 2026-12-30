import { engine, record } from "../runtime/blood.js";
import * as THREE from "three/webgpu";

/** Tunables (metres, seconds). Live-edit in the console: __hover.maxSpeed = 40 */
export const HOVER = {
  halfLength: 2.65, // collision half extents of the body
  halfWidth: 1.2,
  rideHeight: 1.0, // model origin above the ground
  midHeight: 1.0, // wall rays are cast this high above the ground
  maxSpeed: 24,
  boostSpeed: 34,
  reverseSpeed: 8,
  accel: 14,
  boostAccel: 26,
  brake: 30,
  drag: 0.55,
  sideGrip: 3.2, // lower = drifts more
  turnRate: 1.9, // rad/s at speed
  maxStepUp: 0.9, // curbs / ramps it hovers over; taller = wall
  bounce: 0.25,
  liftRate: 7, // m/s rise / descend
  maxAlt: 40, // max clearance above the surface below
  topHeight: 1.9, // body top above the hover reference (for ceilings)
  // world limits for the hovercar
  bounds: { minX: -262, maxX: 144, minZ: -74, maxZ: 103 },
};
if (typeof window !== "undefined") window.__hover = HOVER;

const DOWN = new THREE.Vector3(0, -1, 0);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

/**
 * Arcade hover physics. No rendering: feed it the world raycast targets and
 * read back pos / yaw / pitch / roll. forward = (sin yaw, 0, cos yaw).
 */
export function createHovercarPhysics({ groundTargets, wallRoots, config = HOVER }) {
  const cfg = config;
  const raycaster = new THREE.Raycaster();
  const origin = new THREE.Vector3();
  const dir = new THREE.Vector3();
  const nrm = new THREE.Vector3();

  const s = record("Car");
  s.pos = new THREE.Vector3();
  s.grounded = true;
  Object.defineProperty(s, "forwardSpeed", { get: () => s.speed });

  function sampleGround(x, z, refY) {
    origin.set(x, refY + 3, z);
    raycaster.set(origin, DOWN);
    raycaster.near = 0;
    raycaster.far = 16;
    raycaster.firstHitOnly = false;
    const hits = raycaster.intersectObjects(groundTargets, true);
    let best = null;
    for (const h of hits) {
      const y = h.point.y;
      if (y > refY + cfg.maxStepUp) continue;
      if (best === null || y > best) best = y;
    }
    return best;
  }

  function castWall(ox, oy, oz, dx, dz, far) {
    origin.set(ox, oy, oz);
    dir.set(dx, 0, dz);
    raycaster.set(origin, dir);
    raycaster.near = 0;
    raycaster.far = far;
    raycaster.firstHitOnly = true;
    const hits = raycaster.intersectObjects(wallRoots, true);
    return hits[0] ?? null;
  }

  /** Null if the move is free, else { nx, nz, penetration }. */
  function checkMove(mx, mz, groundY) {
    const len = Math.hypot(mx, mz);
    if (len < 1e-6) return null;
    const dx = mx / len, dz = mz / len;
    const fx = Math.sin(s.yaw), fz = Math.cos(s.yaw);
    const extent =
      Math.abs(dx * fx + dz * fz) * cfg.halfLength +
      Math.abs(dx * -fz + dz * fx) * cfg.halfWidth;
    const px = -dz, pz = dx; // perpendicular to motion
    let best = null;
    for (const h of [cfg.midHeight, cfg.midHeight + 0.9]) {
      const y = groundY + h;
      for (const lat of [0, -0.8, 0.8]) {
        const ox = s.pos.x + px * cfg.halfWidth * lat;
        const oz = s.pos.z + pz * cfg.halfWidth * lat;
        const hit = castWall(ox, y, oz, dx, dz, len + extent + 0.3);
        if (hit && (!best || hit.distance < best.distance)) best = hit;
      }
    }
    if (best) {
      const gap = best.distance - extent;
      if (gap < len) {
        if (best.face) {
          nrm.copy(best.face.normal).transformDirection(best.object.matrixWorld);
        } else {
          nrm.set(-dx, 0, -dz);
        }
        let nx = nrm.x, nz = nrm.z;
        const nl = Math.hypot(nx, nz);
        if (nl < 0.25) {
          nx = -dx;
          nz = -dz;
        } else {
          nx /= nl;
          nz /= nl;
        }
        if (nx * dx + nz * dz > 0) {
          nx = -nx;
          nz = -nz;
        }
        return { nx, nz, penetration: clamp(0.03 - gap, 0, 0.35) };
      }
    }
    return null;
  }

  /** Highest y the car's origin may reach so its top stays under any ceiling. */
  function ceilingLimit(x, z, fromY) {
    let limit = Infinity;
    const fx = Math.sin(s.yaw), fz = Math.cos(s.yaw);
    for (const [ox, oz] of [[0, 0], [fx * 1.6, fz * 1.6], [-fx * 1.6, -fz * 1.6]]) {
      origin.set(x + ox, fromY - cfg.rideHeight + 0.9, z + oz);
      dir.set(0, 1, 0);
      raycaster.set(origin, dir);
      raycaster.near = 0;
      raycaster.far = cfg.maxAlt + 4;
      raycaster.firstHitOnly = true;
      const h = raycaster.intersectObjects(wallRoots, true)[0];
      if (h) limit = Math.min(limit, h.point.y - cfg.topHeight - 0.15 + cfg.rideHeight);
    }
    return limit;
  }

  function reset(x, z, yaw) {
    s.yaw = yaw;
    s.pitch = s.roll = s.steer = 0;
    s.vx = s.vz = s.vy = 0;
    s.speed = s.impact = 0;
    s.alt = 0;
    const g = sampleGround(x, z, 20) ?? sampleGround(x, z, 0) ?? -5.4;
    s.pos.set(x, g + cfg.rideHeight, z);
    [s.x, s.y, s.z] = s.pos.toArray();
  }

  /** input: { throttle: -1..1 (fwd +), steer: -1..1 (right +), lift: -1..1, boost: bool } */
  function update(dt, input) {
    dt = Math.min(dt, 0.05);
    s.x = s.pos.x;
    s.y = s.pos.y;
    s.z = s.pos.z;
    engine.punk_drive(s.ptr, dt, input.steer, input.throttle, cfg.turnRate,
      input.boost ? cfg.boostSpeed : cfg.maxSpeed, input.boost ? cfg.boostAccel : cfg.accel,
      cfg.accel, cfg.reverseSpeed, cfg.brake, cfg.drag, cfg.sideGrip);

    const under = s.y - cfg.rideHeight;
    for (let i = 0; i < 2; i++) {
      const hit = checkMove(s.vx * dt, s.vz * dt, under);
      engine.punk_contact(s.ptr, dt, hit?.nx ?? 0, hit?.nz ?? 0, hit?.penetration ?? 0, cfg.bounce);
      s.pos.set(s.x, s.y, s.z);
      if (!hit) break;
    }
    const b = cfg.bounds;
    engine.punk_bounds(s.ptr, b.minX, b.maxX, b.minZ, b.maxZ);
    const ground = sampleGround(s.x, s.z, under);
    s.grounded = ground !== null;
    const fx = Math.sin(s.yaw), fz = Math.cos(s.yaw);
    const at = (x, z) => s.grounded ? sampleGround(s.x + x, s.z + z, under) ?? ground : 0;
    engine.punk_terrain(s.ptr, dt, (input.lift || 0) * cfg.liftRate, cfg.maxAlt,
      s.grounded, cfg.rideHeight, ground ?? 0, at(2 * fx, 2 * fz), at(-2 * fx, -2 * fz),
      at(fz, -fx), at(-fz, fx), cfg.maxSpeed);
    if (s.grounded) {
      engine.punk_lift(s.ptr, dt, ceilingLimit(s.x, s.z, Math.max(s.y, s.target)));
    }
    s.pos.set(s.x, s.y, s.z);
    return s;
  }

  function canRam(position, feet) {
    return engine.punk_ram(s.ptr, position.x, feet, position.z, cfg.halfLength, cfg.halfWidth);
  }

  return { state: s, update, reset, sampleGround, canRam };
}
