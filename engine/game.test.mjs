import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import * as THREE from "three/webgpu";
import { bindFrame, engine, initBlood, record } from "../src/runtime/blood.js";
import { EnemyTrainingEnv } from "../src/ai/EnemyTrainingEnv.js";
import { createHovercarPhysics } from "../src/game/hovercarPhysics.js";
import { setupSamurai } from "../src/ai/setupSamurai.js";
import { ENEMY_HIT_DAMAGE, initPlayer, playerState } from "../src/game/playerCombat.js";
import { vehicleState } from "../src/game/vehicleState.js";

await initBlood(await readFile(new URL("./punk.wasm", import.meta.url)));

test("frame dispatch gates input, keeps vehicle combat live and supports nested calls", () => {
  const life = record("Player", { health: 100 });
  let started = false, driving = false;
  const calls = [];
  const frame = bindFrame({
    started: () => started,
    health: () => life.health,
    camera: dt => calls.push(["camera", dt]),
    hud: () => calls.push("hud"),
    vehicle: () => { calls.push("vehicle"); return driving; },
    weapon: (_, enabled) => calls.push(["weapon", enabled]),
    enemies: (_, enabled) => {
      calls.push(["enemies", enabled]);
      if (enabled) engine.punk_hit(life.ptr, 100, 1, driving);
    },
  });
  function tick(weapon, enemies) {
    frame(0.02);
    assert.deepEqual(calls.splice(0), [
      ["camera", 0.02], "hud", "vehicle", ["weapon", weapon], ["enemies", enemies],
    ]);
  }
  tick(false, false);
  started = driving = true;
  tick(false, true);
  assert.equal(life.health, 100);
  driving = false;
  tick(true, true);
  assert.equal(life.health, 0);
  tick(false, false);
  assert.equal(engine.punk_respawn(life.ptr), 1);
  assert.equal(engine.punk_engage(life.ptr, 300, false), 0);
  assert.equal(engine.punk_engage(life.ptr, 400, true), 1);
  tick(true, true);
  assert.equal(life.health, 100);
  life.dispose();
});

test("after ENTER, waiting for controls cannot start combat or consume spawn protection", () => {
  const controls = { isControlEngaged: () => false };
  const gun = { state: { triggerHeld: false } };
  for (const action of ["walk", "fire", "drive"]) {
    initPlayer();
    assert.equal(playerState.combatReady(controls, gun), false);
    assert.equal(playerState.invulnUntil, Infinity);
    playerState.hit(100);
    assert.equal(playerState.health, 100);

    controls.isControlEngaged = () => action === "walk";
    gun.state.triggerHeld = action === "fire";
    vehicleState.driving = action === "drive";
    const earliest = performance.now() + 1500;
    assert.equal(playerState.combatReady(controls, gun), true);
    const until = playerState.invulnUntil;
    assert.ok(until >= earliest && until <= performance.now() + 1500);
    controls.isControlEngaged = () => false;
    gun.state.triggerHeld = vehicleState.driving = false;
    assert.equal(playerState.combatReady(controls, gun), true);
    assert.equal(playerState.invulnUntil, until);
    playerState.hit(100);
    assert.equal(playerState.health, 100);
  }
});

test("five enemy hits kill a full-health player on each life", () => {
  const life = record("Player");
  for (const start of [0, 10000]) {
    assert.equal(engine.punk_respawn(life.ptr), 1);
    assert.equal(engine.punk_engage(life.ptr, start, true), 1);
    assert.equal(engine.punk_hit(life.ptr, ENEMY_HIT_DAMAGE, start + 1499, false), 0);
    assert.equal(life.health, 100);
    for (const [index, expected] of [80, 60, 40, 20, 0].entries()) {
      assert.equal(engine.punk_hit(life.ptr, ENEMY_HIT_DAMAGE, start + 1500 + index * 1000, false), 1);
      assert.equal(life.health, expected);
    }
  }
  life.dispose();
});

test("walk ramps into sprint and decelerates after releasing input", () => {
  const walk = record("Walk", { speed: 3 });
  const move = z => engine.punk_walk(walk.ptr, 0.02, 0, z, true, 3, 1.8, 1.6, 2.2, 10, 14);
  for (let i = 0; i < 100; i++) move(-1);
  assert.ok(walk.vz < -5 && walk.vz > -5.4);
  for (let i = 0; i < 50; i++) move(0);
  assert.ok(Math.abs(walk.vz) < 0.001);
  walk.dispose();
});

test("weapon cooldown, magazine and single swing events cross the Wasm ABI", () => {
  const gun = record("Weapon", { ammo: 2, reserve: 4, swing: -1 });
  assert.equal(engine.punk_fire(gun.ptr, 0.01, 0, 1, 0.11), 1);
  assert.equal(engine.punk_fire(gun.ptr, 0.01, 0, 1, 0.11), 0);
  assert.equal(gun.ammo, 1);
  assert.equal(engine.punk_reload(gun.ptr, 20), 1);
  engine.punk_loaded(gun.ptr, 20);
  assert.deepEqual([gun.ammo, gun.reserve], [5, 0]);
  assert.equal(engine.punk_fire(gun.ptr, 0.2, 2, 1, 0.62), 1);
  assert.equal(engine.punk_swing(gun.ptr, 0.25, 0.2, 0.62), 1);
  assert.equal(engine.punk_swing(gun.ptr, 0.25, 0.2, 0.62), 0);
  const bag = record("Loadout");
  engine.punk_refill(gun.ptr, bag.ptr, 2, 20, 120, 12, 60);
  assert.equal(gun.ammo, 0);
  engine.punk_switch(gun.ptr, bag.ptr, 2, 1);
  assert.deepEqual([gun.ammo, gun.reserve], [12, 60]);
  engine.punk_switch(gun.ptr, bag.ptr, 1, 0);
  assert.deepEqual([gun.ammo, gun.reserve], [20, 120]);
  bag.dispose();
  gun.dispose();
});

test("ranged agents chase, attack, respect a blocking mesh and share one hit result", () => {
  const camera = new THREE.PerspectiveCamera();
  camera.position.z = -8;
  const env = new EnemyTrainingEnv({ camera });
  const e = env.agent;
  const think = z => engine.punk_think(e.ptr, 0.02, 0, z, 0, -5, 2, 0, 0);
  assert.equal(think(-20), 0);
  assert.equal(e.mode, 1);
  assert.equal(think(-8), 6);
  assert.equal(e.mode, 2);
  const hits = [];
  env.onShot = hit => hits.push(hit);
  env.step(6, 0.02);
  assert.equal(env.enemy.lastShotHit, true);
  env.step(6, 0.02);
  const wall = new THREE.Mesh(new THREE.BoxGeometry(4, 4, 1));
  wall.position.z = -4;
  wall.updateMatrixWorld();
  env.colliders.push(wall);
  for (let i = 0; i < 7; i++) env.step(7, 0.05);
  env.step(6, 0.02);
  assert.equal(env.enemy.lastShotHit, false);
  assert.deepEqual(hits, [true, false]);
  env.applyDamage(100);
  assert.equal(env.isAlive(), false);
  env.reset();
  assert.equal(env.isAlive(), true);
  e.dispose();
});

test("samurai charges, swings once per window, blocks and respawns", async () => {
  const camera = new THREE.PerspectiveCamera();
  camera.position.set(0, 1.55, 10);
  let hits = 0;
  const samurai = setupSamurai({
    scene: new THREE.Scene(), camera, spawnPoints: [new THREE.Vector3()],
    gltfLoader: { loadAsync: async () => ({ scene: new THREE.Group(), animations: [] }) },
    onPlayerHit: () => hits++,
  });
  await Promise.resolve();
  for (let i = 0; i < 43; i++) samurai.update(0.05);
  assert.equal(samurai.state, "charge");
  camera.position.z = 2;
  for (let i = 0; i < 15; i++) samurai.update(0.05);
  assert.equal(hits, 1);
  samurai.applyDamage();
  assert.equal(samurai.state, "dead");
  samurai.respawn();
  assert.equal(samurai.state, "idle");
  const guard = record("Melee");
  assert.equal(engine.punk_defend(guard.ptr, true, 0.2, 0.4, 2.2), 1);
  assert.equal(guard.mode, 5);
  guard.dispose();
});

test("hovercar integrates motion, bounces, respects ceilings and clears enemies in flight", () => {
  const floor = new THREE.Mesh(new THREE.BoxGeometry(100, 1, 100));
  floor.position.y = -0.5;
  floor.updateMatrixWorld();
  const car = createHovercarPhysics({ groundTargets: [floor], wallRoots: [] });
  car.reset(0, 0, 0);
  const s = car.state;
  for (let i = 0; i < 20; i++) car.update(0.02, { steer: 0, throttle: 1 });
  assert.ok(s.pos.z > 1 && s.forwardSpeed > 5 && s.grounded);
  assert.ok(car.canRam(s.pos, 0));
  engine.punk_contact(s.ptr, 0.02, 0, -1, 0, 0.25);
  assert.ok(s.vz < 0 && s.impact > 5);
  s.target = 9;
  engine.punk_lift(s.ptr, 0.1, 2);
  assert.ok(s.y <= 2);
  for (let i = 0; i < 50; i++) car.update(0.02, { steer: 0, throttle: 1, lift: 1 });
  assert.ok(s.pos.y > 5 && !car.canRam(s.pos, 0));
  s.dispose();
});
