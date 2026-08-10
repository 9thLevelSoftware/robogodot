import { createHash } from "node:crypto";
import { lstat, readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const serverRoot = fileURLToPath(new URL("..", import.meta.url));
const repositoryRoot = resolve(serverRoot, "..");
const contractPath = join(serverRoot, "src", "runtime", "contract.ts");
const addonRoot = join(repositoryRoot, "addons", "godot_control_mcp", "runtime");
const contractSource = await readFile(contractPath, "utf8");

const fileListMatch = contractSource.match(/export const RUNTIME_FINGERPRINT_FILES\s*=\s*\[([\s\S]*?)\]\s*as const;/);
const fingerprintMatch = contractSource.match(/export const RUNTIME_ADDON_FINGERPRINT\s*=\s*"([a-f0-9]{64})"/);
if (!fileListMatch || !fingerprintMatch) throw new Error("Runtime addon fingerprint contract is missing its canonical file list or fingerprint.");

const canonicalFiles = [...fileListMatch[1].matchAll(/"([^"\r\n]+)"/g)].map((match) => match[1]);
if (canonicalFiles.length === 0 || new Set(canonicalFiles).size !== canonicalFiles.length || canonicalFiles.some((file) => file.includes("/") || file.includes("\\") || file === "")) {
  throw new Error("Runtime addon fingerprint contract contains an invalid canonical file list.");
}
const expectedFingerprint = fingerprintMatch[1];
const files = [...canonicalFiles].sort();
const entries = await readdir(addonRoot, { withFileTypes: true });
const actualFiles = entries.filter((entry) => entry.name.endsWith(".gd") && entry.name !== "runtime_contract.gd").map((entry) => entry.name).sort();
const missing = files.filter((file) => !actualFiles.includes(file));
const unexpected = actualFiles.filter((file) => !files.includes(file));
if (missing.length > 0 || unexpected.length > 0) {
  throw new Error(`Runtime addon file list mismatch. Missing: ${missing.join(", ") || "none"}; unexpected: ${unexpected.join(", ") || "none"}.`);
}

const aggregate = createHash("sha256");
for (const file of files) {
  const path = join(addonRoot, file);
  const stat = await lstat(path);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Runtime addon file is not a regular non-symbolic file: ${file}`);
  const content = await readFile(path);
  const digest = createHash("sha256").update(content).digest("hex");
  process.stdout.write(`verify:addon ${file} sha256=${digest}\n`);
  aggregate.update(file);
  aggregate.update(content);
}
const computedFingerprint = aggregate.digest("hex");
if (computedFingerprint !== expectedFingerprint) {
  throw new Error(`Runtime addon fingerprint mismatch. Expected ${expectedFingerprint}; computed ${computedFingerprint}.`);
}
process.stdout.write(`verify:addon fingerprint=${computedFingerprint} files=${files.length}\n`);
