import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

process.chdir(dirname(fileURLToPath(import.meta.url)));
const version = "0.0.28";
const target = "wasm32-unknown-unknown";
const output = "punk.wasm";
const metadata = "layout.json";
const files = readdirSync(".").filter(f => f.endsWith(".blood")).sort();
const hash = createHash("sha256").update(version).update(target);
const layouts = {};

// All shared records are flat C structs of doubles. Derive offsets from the
// declarations so the browser and the Wasm module always use the same ABI.
for (const file of files) {
  const source = readFileSync(file, "utf8").replaceAll("\r\n", "\n");
  hash.update(file).update(source);
  for (const [, name, body] of source.matchAll(/@repr\(C\)\s+pub struct (\w+)\s*\{([^}]*)\}/g)) {
    layouts[name] = body.trim().split("\n").map(line => {
      const field = /^\s*pub (\w+): f64\s*$/.exec(line);
      if (!field) throw Error("Unsupported shared field in " + name + ": " + line);
      return field[1];
    });
  }
}

if (!process.argv.includes("--verify")) {
  const local = resolve("../.cache/blood/bin", process.platform === "win32" ? "blood.exe" : "blood");
  const compiler = process.env.BLOOD_BIN || (existsSync(local) ? local : "blood");
  if (compiler === local) {
    // Portable installs can use a separate LLVM installation without changing PATH.
    process.env.BLOOD_DB ??= resolve(tmpdir(), "blood-punk-store");
    const llvm = resolve("../.cache/blood/llvm-path");
    if (existsSync(llvm)) {
      const bin = readFileSync(llvm, "utf8").trim();
      const suffix = process.platform === "win32" ? ".exe" : "";
      process.env.BLOOD_CC ??= resolve(bin, "clang" + suffix);
      process.env.BLOOD_WASM_LD ??= resolve(bin, "wasm-ld" + suffix);
    }
  }
  function run(...args) {
    const result = spawnSync(compiler, args, { stdio: args[0] === "--version" ? "pipe" : "inherit", encoding: "utf8" });
    if (result.error) throw result.error;
    if (result.status !== 0) process.exit(result.status ?? 1);
    return result.stdout;
  }
  if (!run("--version").startsWith("blood " + version + " ")) throw Error("Use Blood " + version);
  run("check");
  run("test", "--engine", "vm");
  run("lint");
  run("build", "engine", "--target", target, "--emit", "cdylib", "-o", output);
}

const wasm = readFileSync(output);
if (!WebAssembly.validate(wasm)) throw Error("Invalid Blood module");
const digest = hash.update(wasm).digest("hex");
const manifest = JSON.stringify({ version, digest, layouts }, null, 2) + "\n";
if (process.argv.includes("--verify")) {
  if (readFileSync(metadata, "utf8").replaceAll("\r\n", "\n") !== manifest) {
    throw Error("Blood source or binary changed. Run npm run engine:build.");
  }
} else {
  writeFileSync(metadata, manifest);
}
console.log("Blood " + version + " · " + target + " · " + wasm.length + " bytes");
