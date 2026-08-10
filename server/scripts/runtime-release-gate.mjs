import { spawn } from "node:child_process";
import { chmod, lstat, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(import.meta.url);
const serverRoot = resolve(dirname(scriptPath), "..");
const repositoryRoot = resolve(serverRoot, "..");
const artifactRoot = join(serverRoot, ".artifacts", "runtime-release-gate");
const artifactPath = join(artifactRoot, "manifest.json");
const artifactDisplayPath = relative(repositoryRoot, artifactPath).replaceAll("\\", "/");
const nodeExecutable = process.execPath;
// Node refuses to spawn npm's Windows `.cmd` shim without a shell (EINVAL), and this gate stays
// shell-free on purpose. `npm run` exports npm_execpath, so drive npm through its own CLI entry
// point under the current Node binary; fall back to the shim only when invoked outside npm.
const npmCliPath = process.env.npm_execpath;
const npmViaNode = typeof npmCliPath === "string" && /\.[cm]?js$/i.test(npmCliPath);
const npmExecutable = npmViaNode ? nodeExecutable : process.platform === "win32" ? "npm.cmd" : "npm";
const npmArgs = (args) => (npmViaNode ? [npmCliPath, ...args] : args);
const MAX_MANIFEST_BYTES = 64 * 1024;

const GODOT_PATH = process.env.GODOT_PATH;
const consumerProjectPath = process.env.GODOT_CONSUMER_PROJECT_PATH;

function step(key, command, executable, args, status = "pending") {
  return { key, command, executable, args, status };
}

function releasePlan() {
  return [
    step("addon-fingerprint", "npm run verify:addon", npmExecutable, npmArgs(["run", "verify:addon"])),
    step("typecheck", "npm run typecheck", npmExecutable, npmArgs(["run", "typecheck"])),
    step("unit-tests", "npm run test:runtime:unit", npmExecutable, npmArgs(["run", "test:runtime:unit"])),
    step(
      "gdscript-bridge-smoke",
      "node ../tests/godot/run-smoke.mjs",
      nodeExecutable,
      ["../tests/godot/run-smoke.mjs"],
      GODOT_PATH ? "pending" : "skipped",
    ),
    step(
      "socket-live-suite",
      "npm run test:runtime:live",
      npmExecutable,
      npmArgs(["run", "test:runtime:live"]),
      GODOT_PATH ? "pending" : "skipped",
    ),
    step(
      "forced-file-live-suite",
      "npm run test:runtime:forced-file",
      npmExecutable,
      npmArgs(["run", "test:runtime:forced-file"]),
      GODOT_PATH ? "pending" : "skipped",
    ),
    step(
      "consumer-live-suite",
      "npm run test:runtime:consumer",
      npmExecutable,
      npmArgs(["run", "test:runtime:consumer"]),
      consumerProjectPath ? "pending" : "skipped",
    ),
    step("documentation-check", "npm run docs:check", npmExecutable, npmArgs(["run", "docs:check"])),
  ];
}

async function ensurePrivateDirectory(path) {
  try {
    const existing = await lstat(path);
    if (!existing.isDirectory() || existing.isSymbolicLink()) throw new Error("Artifact path is not a private directory.");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    await mkdir(path, { recursive: false, mode: 0o700 });
  }
  await chmod(path, 0o700);
}

async function prepareArtifacts() {
  await ensurePrivateDirectory(join(serverRoot, ".artifacts"));
  await ensurePrivateDirectory(artifactRoot);
}

function runCommand(command) {
  return new Promise((resolveResult) => {
    let settled = false;
    // Child output stays suppressed so runtime credentials can never reach a CI log. A spawn error
    // code is produced by Node, not the child, so reporting it leaks nothing and keeps a failure
    // that never started the command distinguishable from one the command itself returned.
    const finish = (exitCode, spawnError) => {
      if (settled) return;
      settled = true;
      resolveResult({ exitCode: Number.isInteger(exitCode) ? exitCode : 1, spawnError });
    };

    let child;
    try {
      child = spawn(command.executable, command.args, {
        cwd: serverRoot,
        env: process.env,
        stdio: "ignore",
        windowsHide: true,
      });
    } catch (error) {
      finish(1, error?.code ?? "spawn failed");
      return;
    }
    child.once("error", (error) => finish(1, error?.code ?? "spawn failed"));
    child.once("exit", (code) => finish(code));
  });
}

function publicStep(stepValue) {
  return {
    key: stepValue.key,
    command: stepValue.command,
    status: stepValue.status,
    ...(stepValue.exitCode === undefined ? {} : { exitCode: stepValue.exitCode }),
  };
}

async function writeManifest(steps, verdict) {
  const manifest = {
    schemaVersion: 1,
    verdict,
    artifactPath: artifactDisplayPath,
    steps: steps.map(publicStep),
  };
  const contents = `${JSON.stringify(manifest, null, 2)}\n`;
  if (Buffer.byteLength(contents, "utf8") > MAX_MANIFEST_BYTES) throw new Error("Release gate manifest exceeded its size bound.");
  const temporaryPath = join(artifactRoot, `.manifest.tmp-${process.pid}`);
  try {
    await writeFile(temporaryPath, contents, { encoding: "utf8", mode: 0o600 });
    await chmod(temporaryPath, 0o600);
    await rename(temporaryPath, artifactPath);
    await chmod(artifactPath, 0o600);
  } catch (error) {
    await rm(temporaryPath, { force: true });
    throw error;
  }
}

async function main() {
  let steps = releasePlan();
  try {
    await prepareArtifacts();
  } catch {
    process.stderr.write(`command: prepare release artifact\nexit code: 1\nartifact: ${artifactDisplayPath}\n`);
    process.exitCode = 1;
    return;
  }

  let failedStep;
  for (const current of steps) {
    if (current.status === "skipped") continue;
    if (failedStep) {
      current.status = "not-run";
      continue;
    }
    const result = await runCommand(current);
    current.exitCode = result.exitCode;
    current.spawnError = result.spawnError;
    current.status = result.exitCode === 0 ? "passed" : "failed";
    if (current.status === "failed") failedStep = current;
  }

  const verdict = failedStep ? "FAIL" : "PASS";
  try {
    await writeManifest(steps, verdict);
  } catch {
    process.stderr.write(`command: write release artifact\nexit code: 1\nartifact: ${artifactDisplayPath}\n`);
    process.exitCode = 1;
    return;
  }

  if (failedStep) {
    const spawnDetail = failedStep.spawnError ? `spawn error: ${failedStep.spawnError}\n` : "";
    process.stderr.write(`command: ${failedStep.command}\nexit code: ${failedStep.exitCode}\n${spawnDetail}artifact: ${artifactDisplayPath}\n`);
    process.exitCode = 1;
    return;
  }

  process.stdout.write(`verdict: ${verdict}\nartifact: ${artifactDisplayPath}\n`);
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : undefined;
if (invokedPath === scriptPath) await main();
