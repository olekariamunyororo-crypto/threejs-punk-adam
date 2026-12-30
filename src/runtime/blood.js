import layout from "../../engine/layout.json" with { type: "json" };

// One instance per game. Its records live alongside the corresponding scene
// objects, never per frame. Refresh the typed view if Blood grows memory.
export let engine;
let scene;
let memory;

export async function initBlood(bytes) {
  const { instance } = await WebAssembly.instantiate(bytes, {
    env: {
      punk_camera: (dt) => scene.camera(dt),
      punk_hud: (dt) => scene.hud(dt),
      punk_vehicle: (dt) => scene.vehicle(dt),
      punk_weapon: (dt, active) => scene.weapon(dt, Boolean(active)),
      punk_enemies: (dt, active) => scene.enemies(dt, Boolean(active)),
    },
  });
  engine = instance.exports;
  engine.__wasm_call_ctors?.();
  memory = new Float64Array(engine.memory.buffer);
}

export function bindFrame(host) {
  scene = host;
  return (dt) => engine.punk_frame(dt, host.started(), host.health());
}

function heap() {
  if (memory.buffer !== engine.memory.buffer) memory = new Float64Array(engine.memory.buffer);
  return memory;
}

export function record(name, initial = {}) {
  const fields = layout.layouts[name];
  const size = fields.length * 8;
  const ptr = engine.blood_alloc(size, 16) >>> 0;
  if (!ptr) throw Error("Blood allocation failed for " + name);
  const state = { ptr, dispose: () => engine.blood_free(ptr, size) };
  fields.forEach((field, i) => {
    const index = ptr / 8 + i;
    Object.defineProperty(state, field, {
      enumerable: true,
      get: () => heap()[index],
      set: value => { heap()[index] = value; },
    });
    state[field] = initial[field] ?? 0;
  });
  return state;
}
