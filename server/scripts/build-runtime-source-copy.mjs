import { chmod, mkdir, rename, rm } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const serverRoot = fileURLToPath(new URL("..", import.meta.url));
const source = join(serverRoot, "native", "runtime-source-copy.c");
const assetsRoot = join(serverRoot, "assets");
const output = join(assetsRoot, "runtime-source-copy");

if (process.platform !== "darwin") {
  process.stdout.write("runtime-source-copy: native macOS helper build skipped on non-Darwin.\n");
  process.exit(0);
}

await mkdir(dirname(output), { recursive: true });
const temporary = `${output}.tmp-${process.pid}-${randomBytes(8).toString("hex")}`;
try {
  const result = spawnSync("/usr/bin/cc", [
    "-std=c17",
    "-Wall",
    "-Wextra",
    "-Werror",
    "-pedantic",
    "-O2",
    "-arch",
    "arm64",
    "-arch",
    "x86_64",
    source,
    "-o",
    temporary,
  ], { stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`cc exited with status ${result.status ?? "unknown"}.`);
  await chmod(temporary, 0o755);
  await rename(temporary, output);
  process.stdout.write("runtime-source-copy: built universal arm64+x86_64 helper.\n");
} finally {
  await rm(temporary, { force: true });
}
