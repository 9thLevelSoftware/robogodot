import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir, platform } from "node:os";
import { describe, expect, test, vi } from "vitest";
import { captureWindowsProcessTree, verifyWindowsProcessTree } from "../src/runtime/process.js";
import { acquireWithCleanup, allocateLoopbackPort, captureBoundedOutput, cleanupLiveProject, closeAllInOrder, createIsolatedGodotProject, createMinimalGodotEnvironment, installAddonIntoIsolatedProject, launchWithPortRetry, liveTimeoutBudget, removeVerifiedIsolatedProject, runCleanupSteps, terminateProcessTree, waitForPidExit, waitForProcessConnection, waitForProcessExit } from "./live-support.js";

describe("live Godot process support", () => {
  test.each([undefined, "original"])("setup failure attempts every pre-owned cleanup and restores environment exactly from %s", async initial => {
    const calls: string[] = []; const outside = process.env.GODOT_RUNTIME_PORT;
    initial === undefined ? delete process.env.GODOT_RUNTIME_PORT : process.env.GODOT_RUNTIME_PORT = initial;
    try {
      await expect(acquireWithCleanup(async owner => {
        owner.defer(async () => { calls.push("env"); initial === undefined ? delete process.env.GODOT_RUNTIME_PORT : process.env.GODOT_RUNTIME_PORT = initial; });
        process.env.GODOT_RUNTIME_PORT = "4567";
        owner.defer(async () => { calls.push("bridge"); throw new Error("bridge cleanup"); });
        owner.defer(async () => { calls.push("runtime"); throw new Error("runtime cleanup"); });
        owner.defer(async () => { calls.push("server"); });
        owner.defer(async () => { calls.push("client"); });
        throw new Error("setup failed");
      })).rejects.toThrow("setup failed");
      expect(calls).toEqual(["client", "server", "runtime", "bridge", "env"]);
      expect(Object.hasOwn(process.env, "GODOT_RUNTIME_PORT")).toBe(initial !== undefined); expect(process.env.GODOT_RUNTIME_PORT).toBe(initial);
    } finally { outside === undefined ? delete process.env.GODOT_RUNTIME_PORT : process.env.GODOT_RUNTIME_PORT = outside; }
  });

  test("keeps a cleanup owner open after a failed close so the same ownership can be retried", async () => {
    const close = vi.fn().mockRejectedValueOnce(new Error("runtime still alive")).mockResolvedValueOnce(undefined);
    const owned = await acquireWithCleanup(async owner => {
      owner.defer(close);
      return { close: () => owner.close() };
    });
    await expect(owned.close()).rejects.toThrow("runtime still alive");
    await expect(owned.close()).resolves.toBeUndefined();
    expect(close).toHaveBeenCalledTimes(2);
  });

  test("retains the same suite owner and removes staging only after an editor-tree proof retry succeeds", async () => {
    const source = await mkdtemp(join(tmpdir(), "phase4-suite-owner-source-"));
    let isolated: string | undefined;
    try {
      await writeFile(join(source, "sentinel"), "must survive");
      isolated = await createIsolatedGodotProject(source);
      const calls: string[] = [];
      let editorAttempts = 0;
      const owner = await acquireWithCleanup(async cleanup => {
        cleanup.defer(async () => { calls.push("runtime"); });
        cleanup.defer(async () => {
          calls.push("editor");
          editorAttempts += 1;
          if (editorAttempts === 1) throw new Error("editor tree proof unavailable");
          await removeVerifiedIsolatedProject(isolated!);
        });
        return { close: () => cleanup.close() };
      });
      await expect(owner.close()).rejects.toThrow("editor tree proof unavailable");
      await expect(readFile(join(isolated, "sentinel"), "utf8")).resolves.toBe("must survive");
      await expect(owner.close()).resolves.toBeUndefined();
      await expect(readFile(join(isolated, "sentinel"), "utf8")).rejects.toThrow();
      expect(calls).toEqual(["editor", "runtime", "editor"]);
    } finally {
      if (isolated) await removeVerifiedIsolatedProject(isolated).catch(() => undefined);
      await rm(source, { recursive: true, force: true });
    }
  });

  test("attempts every MCP close in order and preserves the first error", async () => {
    const calls: string[] = [];
    await expect(closeAllInOrder([
      async () => { calls.push("client"); throw new Error("client close failed"); },
      async () => { calls.push("server"); throw new Error("server close failed"); },
      async () => { calls.push("lsp"); }, async () => { calls.push("host"); },
    ])).rejects.toThrow("client close failed");
    expect(calls).toEqual(["client", "server", "lsp", "host"]);
  });

  test("copies an isolated Godot project without volatile .godot state", async () => {
    const source = await mkdtemp(join(tmpdir(), "phase4-source-")); let isolated: string | undefined;
    try {
      await mkdir(join(source, ".godot")); await mkdir(join(source, "phase4"));
      await writeFile(join(source, "project.godot"), "[application]\n");
      await writeFile(join(source, ".godot", "volatile"), "no"); await writeFile(join(source, "phase4", "fixture.gd"), "extends Node\n");
      isolated = await createIsolatedGodotProject(source);
      await expect(readFile(join(isolated, "project.godot"), "utf8")).resolves.toContain("application");
      await expect(readFile(join(isolated, "phase4", "fixture.gd"), "utf8")).resolves.toContain("extends Node");
      await expect(readFile(join(isolated, ".godot", "volatile"), "utf8")).rejects.toThrow();
    } finally { if (isolated) await removeVerifiedIsolatedProject(isolated); await rm(source, { recursive: true, force: true }); }
  });
  test("rejects a source project containing a nested symlink without touching its target", async () => {
    const source = await mkdtemp(join(tmpdir(), "phase4-source-symlink-"));
    const outside = await mkdtemp(join(tmpdir(), "phase4-source-sentinel-"));
    try {
      await mkdir(join(source, "nested"));
      await writeFile(join(outside, "sentinel"), "must survive");
      await symlink(outside, join(source, "nested", "external"), "dir");
      await expect(createIsolatedGodotProject(source)).rejects.toThrow(/nested[\\/]external.*symlink|unsafe.*nested[\\/]external/i);
      await expect(readFile(join(outside, "sentinel"), "utf8")).resolves.toBe("must survive");
    } finally {
      await rm(source, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true });
    }
  });
  test("rejects a symlink source root before creating an isolated project", async () => {
    const source = await mkdtemp(join(tmpdir(), "phase4-source-root-target-"));
    const parent = await mkdtemp(join(tmpdir(), "phase4-source-root-link-"));
    const link = join(parent, "project");
    try {
      await writeFile(join(source, "sentinel"), "must survive"); await symlink(source, link, "dir");
      await expect(createIsolatedGodotProject(link)).rejects.toThrow(/source.*root.*symlink/i);
      await expect(readFile(join(source, "sentinel"), "utf8")).resolves.toBe("must survive");
    } finally {
      await rm(parent, { recursive: true, force: true }); await rm(source, { recursive: true, force: true });
    }
  });

  test("rejects an existing symlinked addons directory without writing through it", async () => {
    const sourceParent = await mkdtemp(join(tmpdir(), "phase4-addon-source-"));
    const sourceAddon = join(sourceParent, "godot_control_mcp"); await mkdir(sourceAddon);
    const isolated = await mkdtemp(join(tmpdir(), "phase4-isolated-"));
    const outside = await mkdtemp(join(tmpdir(), "phase4-addon-outside-"));
    try {
      await writeFile(join(sourceAddon, "plugin.cfg"), "[plugin]\n");
      await symlink(outside, join(isolated, "addons"), "dir");
      await expect(installAddonIntoIsolatedProject(sourceAddon, isolated)).rejects.toThrow(/addons.*symlink/i);
      await expect(readFile(join(outside, "plugin.cfg"), "utf8")).rejects.toThrow();
    } finally {
      await rm(isolated, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true }); await rm(sourceParent, { recursive: true, force: true });
    }
  });

  test("rejects an existing symlinked addon destination without overwriting its target", async () => {
    const sourceParent = await mkdtemp(join(tmpdir(), "phase4-addon-source-"));
    const sourceAddon = join(sourceParent, "godot_control_mcp"); await mkdir(sourceAddon);
    const isolated = await mkdtemp(join(tmpdir(), "phase4-isolated-"));
    const outside = await mkdtemp(join(tmpdir(), "phase4-addon-outside-"));
    try {
      await writeFile(join(sourceAddon, "plugin.cfg"), "[plugin]\n"); await mkdir(join(isolated, "addons"));
      await symlink(outside, join(isolated, "addons", "godot_control_mcp"), "dir");
      await expect(installAddonIntoIsolatedProject(sourceAddon, isolated)).rejects.toThrow(/addon destination.*symlink/i);
      await expect(readFile(join(outside, "plugin.cfg"), "utf8")).rejects.toThrow();
    } finally {
      await rm(isolated, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true }); await rm(sourceParent, { recursive: true, force: true });
    }
  });
  test("rejects a nested symlink in the addon source before copying and preserves its target", async () => {
    const sourceParent = await mkdtemp(join(tmpdir(), "phase4-addon-source-nested-link-"));
    const sourceAddon = join(sourceParent, "godot_control_mcp"); await mkdir(join(sourceAddon, "runtime"), { recursive: true });
    const outside = await mkdtemp(join(tmpdir(), "phase4-addon-source-nested-target-"));
    const isolated = await mkdtemp(join(tmpdir(), "phase4-addon-isolated-"));
    try {
      await writeFile(join(outside, "sentinel"), "must survive");
      await symlink(outside, join(sourceAddon, "runtime", "external"), "dir");
      await expect(installAddonIntoIsolatedProject(sourceAddon, isolated)).rejects.toThrow(/addon source.*runtime[\\/]external.*symlink|unsafe.*runtime[\\/]external/i);
      await expect(readFile(join(outside, "sentinel"), "utf8")).resolves.toBe("must survive");
    } finally {
      await rm(isolated, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true }); await rm(sourceParent, { recursive: true, force: true });
    }
  });
  test("rejects a nested symlink in an existing addon destination before copying and preserves its target", async () => {
    const sourceParent = await mkdtemp(join(tmpdir(), "phase4-addon-source-"));
    const sourceAddon = join(sourceParent, "godot_control_mcp"); await mkdir(join(sourceAddon, "runtime"), { recursive: true });
    const isolated = await mkdtemp(join(tmpdir(), "phase4-addon-isolated-"));
    const outside = await mkdtemp(join(tmpdir(), "phase4-addon-destination-target-"));
    try {
      await writeFile(join(sourceAddon, "runtime", "launcher.gd"), "extends Node\\n"); await mkdir(join(isolated, "addons", "godot_control_mcp", "runtime"), { recursive: true });
      await writeFile(join(outside, "sentinel"), "must survive"); await symlink(outside, join(isolated, "addons", "godot_control_mcp", "runtime", "external"), "dir");
      await expect(installAddonIntoIsolatedProject(sourceAddon, isolated)).rejects.toThrow(/addon destination.*symlink|unsafe.*runtime[\\/]external/i);
      await expect(readFile(join(outside, "sentinel"), "utf8")).resolves.toBe("must survive");
    } finally {
      await rm(isolated, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true }); await rm(sourceParent, { recursive: true, force: true });
    }
  });
  test("rejects non-directory addons paths and addon destinations without overwriting them", async () => {
    const sourceParent = await mkdtemp(join(tmpdir(), "phase4-addon-source-"));
    const sourceAddon = join(sourceParent, "godot_control_mcp"); await mkdir(sourceAddon); await writeFile(join(sourceAddon, "plugin.cfg"), "[plugin]\n");
    const isolatedAddonsFile = await mkdtemp(join(tmpdir(), "phase4-isolated-"));
    const isolatedDestinationFile = await mkdtemp(join(tmpdir(), "phase4-isolated-"));
    try {
      await writeFile(join(isolatedAddonsFile, "addons"), "keep addons file");
      await expect(installAddonIntoIsolatedProject(sourceAddon, isolatedAddonsFile)).rejects.toThrow(/addons path.*directory/i);
      await mkdir(join(isolatedDestinationFile, "addons"));
      await writeFile(join(isolatedDestinationFile, "addons", "godot_control_mcp"), "keep destination file");
      await expect(installAddonIntoIsolatedProject(sourceAddon, isolatedDestinationFile)).rejects.toThrow(/addon destination.*directory/i);
      await expect(readFile(join(isolatedDestinationFile, "addons", "godot_control_mcp"), "utf8")).resolves.toBe("keep destination file");
    } finally {
      await rm(isolatedAddonsFile, { recursive: true, force: true }); await rm(isolatedDestinationFile, { recursive: true, force: true }); await rm(sourceParent, { recursive: true, force: true });
    }
  });
  test("merges into a regular existing addon directory without touching existing sentinel data", async () => {
    const sourceParent = await mkdtemp(join(tmpdir(), "phase4-addon-source-"));
    const sourceAddon = join(sourceParent, "godot_control_mcp");
    const isolated = await mkdtemp(join(tmpdir(), "phase4-addon-isolated-"));
    try {
      await mkdir(join(sourceAddon, "runtime"), { recursive: true });
      await writeFile(join(sourceAddon, "plugin.cfg"), "[plugin]\nname=source\n");
      await writeFile(join(sourceAddon, "runtime", "launcher.gd"), "extends Node\n");
      await mkdir(join(isolated, "addons", "godot_control_mcp"), { recursive: true });
      await writeFile(join(isolated, "addons", "godot_control_mcp", "outside-sentinel.txt"), "must remain");
      const result = await installAddonIntoIsolatedProject(sourceAddon, isolated);
      await expect(readFile(join(result.addonPath, "plugin.cfg"), "utf8")).resolves.toContain("name=source");
      await expect(readFile(join(result.addonPath, "runtime", "launcher.gd"), "utf8")).resolves.toContain("extends Node");
      await expect(readFile(join(result.addonPath, "outside-sentinel.txt"), "utf8")).resolves.toBe("must remain");
    } finally {
      await rm(isolated, { recursive: true, force: true }); await rm(sourceParent, { recursive: true, force: true });
    }
  });
  test("refuses to remove an isolated root that became a symlink", async () => {
    const parent = await mkdtemp(join(tmpdir(), "phase4-cleanup-parent-"));
    const outside = await mkdtemp(join(tmpdir(), "phase4-cleanup-outside-"));
    const root = join(parent, "isolated");
    try {
      await writeFile(join(outside, "do-not-remove"), "preserve"); await symlink(outside, root, "dir");
      await expect(removeVerifiedIsolatedProject(root)).rejects.toThrow(/isolated project root.*symlink/i);
      await expect(readFile(join(outside, "do-not-remove"), "utf8")).resolves.toBe("preserve");
    } finally {
      await rm(parent, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true });
    }
  });
  test("refuses to remove an ordinary directory outside the trusted staging naming contract", async () => {
    const external = await mkdtemp(join(tmpdir(), "phase4-external-"));
    try {
      await writeFile(join(external, "do-not-remove"), "preserve");
      await expect(removeVerifiedIsolatedProject(external)).rejects.toThrow(/staging|robogodot-phase4/i);
      await expect(readFile(join(external, "do-not-remove"), "utf8")).resolves.toBe("preserve");
    } finally { await rm(external, { recursive: true, force: true }); }
  });
  test("refuses a direct temporary child with the legacy trusted prefix unless it has an in-process capability", async () => {
    const external = await mkdtemp(join(tmpdir(), "robogodot-phase4-forged-"));
    try {
      await writeFile(join(external, "do-not-remove"), "preserve");
      await expect(removeVerifiedIsolatedProject(external)).rejects.toThrow(/capability|created by|staging/i);
      await expect(readFile(join(external, "do-not-remove"), "utf8")).resolves.toBe("preserve");
    } finally { await rm(external, { recursive: true, force: true }); }
  });
  test("does not remove an isolated project when teardown proof fails", async () => {
    const source = await mkdtemp(join(tmpdir(), "phase4-cleanup-source-"));
    let isolated: string | undefined;
    try {
      await writeFile(join(source, "sentinel"), "must survive"); isolated = await createIsolatedGodotProject(source);
      await expect(cleanupLiveProject(isolated, async () => { throw new Error("process tree teardown was not proven"); })).rejects.toThrow(/not proven/);
      await expect(readFile(join(isolated, "sentinel"), "utf8")).resolves.toBe("must survive");
    } finally {
      if (isolated) await removeVerifiedIsolatedProject(isolated); await rm(source, { recursive: true, force: true });
    }
  });

  test("retains the same staging capability when the parent cannot be removed and retries it", async () => {
    const source = await mkdtemp(join(tmpdir(), "phase4-cleanup-rmdir-source-"));
    let isolated: string | undefined;
    try {
      await writeFile(join(source, "sentinel"), "must survive");
      isolated = await createIsolatedGodotProject(source);
      const staging = join(isolated, "..");
      const blocker = join(staging, "unrelated-stage-entry");
      await writeFile(blocker, "keep until retry");

      await expect(removeVerifiedIsolatedProject(isolated)).rejects.toThrow(/staging|empty|cleanup/i);
      await expect(readFile(blocker, "utf8")).resolves.toBe("keep until retry");
      await rm(blocker, { force: true });
      await expect(removeVerifiedIsolatedProject(isolated)).resolves.toBeUndefined();
      await expect(readFile(join(staging, "project", "sentinel"), "utf8")).rejects.toThrow();
    } finally {
      if (isolated) await removeVerifiedIsolatedProject(isolated).catch(() => undefined);
      await rm(source, { recursive: true, force: true });
    }
  });

  test("attempts every cleanup step and preserves the primary failure", async () => {
    const primary = new Error("assertion failed"); const calls: number[] = [];
    await runCleanupSteps(primary, [async () => { calls.push(1); throw new Error("restore failed"); }, async () => { calls.push(2); throw new Error("close failed"); }, async () => { calls.push(3); }]);
    expect(calls).toEqual([1, 2, 3]); expect(primary.message).toContain("restore failed"); expect(primary.message).not.toContain("close failed");
  });

  test("attempts every cleanup step and throws the first cleanup failure without a primary", async () => {
    const calls: number[] = [];
    await expect(runCleanupSteps(undefined, [async () => { calls.push(1); throw new Error("first"); }, async () => { calls.push(2); throw new Error("second"); }])).rejects.toThrow("first");
    expect(calls).toEqual([1, 2]);
  });
  test("allocates a currently unused loopback port", async () => {
    const port = await allocateLoopbackPort();
    expect(port).toBeGreaterThan(0);
    expect(port).toBeLessThanOrEqual(65_535);
  });

  test("waits for the exact child process exit without polling process names", async () => {
    const child = new EventEmitter() as EventEmitter & { exitCode: number | null; pid?: number };
    child.exitCode = null; child.pid = 1234;
    const pending = waitForProcessExit(child, 1_000);
    child.exitCode = 0; child.emit("exit", 0);
    await expect(pending).resolves.toBeUndefined();
    expect(child.listenerCount("exit")).toBe(0);
  });

  test("reports the exact PID when teardown misses its deadline", async () => {
    const child = new EventEmitter() as EventEmitter & { exitCode: number | null; pid?: number };
    child.exitCode = null; child.pid = 5678;
    await expect(waitForProcessExit(child, 5)).rejects.toThrow("PID 5678 did not exit");
    expect(child.listenerCount("exit")).toBe(0);
  });

  test("condition-polls exact PID liveness without process-name searches", async () => {
    let probes = 0;
    await waitForPidExit(2468, 1_000, () => ++probes < 3);
    expect(probes).toBe(3);
  });
  test("rejects when a timed PID liveness probe throws instead of escaping the timer callback", async () => {
    let probes = 0;
    await expect(waitForPidExit(2469, 1_000, () => { probes += 1; if (probes === 2) throw new Error("liveness probe failed"); return true; })).rejects.toThrow("liveness probe failed");
    expect(probes).toBe(2);
  });
  test("continuously drains output while retaining only the bounded diagnostic tail", () => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const capture = captureBoundedOutput(stdout, stderr, 8);
    stdout.write("0123456789");
    stderr.write("abcdefghij");
    expect(capture.diagnostics()).toBe("stdout: 23456789\nstderr: cdefghij");
    capture.dispose();
    expect(stdout.listenerCount("data")).toBe(0);
    expect(stderr.listenerCount("data")).toBe(0);
  });

  test("slices an oversized incoming chunk before concatenation", () => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const capture = captureBoundedOutput(stdout, stderr, 4);
    stdout.write(Buffer.alloc(1_000_000, "x"));
    expect(capture.diagnostics()).toContain("stdout: xxxx");
    capture.dispose();
  });
  test("redacts the MCP token from captured diagnostics", () => {
    const stdout = new PassThrough(); const stderr = new PassThrough(); const token = "secret-token-012345678901234567890123";
    const capture = captureBoundedOutput(stdout, stderr, 1_024, [token]);
    stdout.write(`Godot failed with ${token}`); stderr.write(token);
    expect(capture.diagnostics()).not.toContain(token); expect(capture.diagnostics()).toContain("[redacted]"); capture.dispose();
  });
  test("constructs a minimal child environment without inherited secrets", async () => {
    const source = await mkdtemp(join(tmpdir(), "phase4-env-source-")); let isolated: string | undefined;
    const token = "env-token-012345678901234567890123456789";
    try {
      await writeFile(join(source, "project.godot"), "[application]\n"); isolated = await createIsolatedGodotProject(source);
      const env = await createMinimalGodotEnvironment(isolated, token, 43123, {
        PATH: "/bin", GODOT_PARENT_SECRET: "do-not-inherit", AWS_SECRET_ACCESS_KEY: "also-do-not-inherit", HOME: "/parent-home",
      }, platform, { home: "/parent-home", runtimePort: 43124 });
      expect(env.PATH).toBe("/bin"); expect(env.GODOT_MCP_TOKEN).toBe(token); expect(env.GODOT_MCP_PORT).toBe("43123");
      expect(env.GODOT_RUNTIME_PORT).toBe("43124");
      expect(env.GODOT_PARENT_SECRET).toBeUndefined(); expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
      expect(env.HOME).toContain(isolated); expect(env.HOME).not.toBe("/parent-home"); expect(env.TMPDIR).toContain(isolated);
    } finally {
      if (isolated) await removeVerifiedIsolatedProject(isolated); await rm(source, { recursive: true, force: true });
    }
  });

  test("reaps a classified bind collision and retries with a fresh OS-assigned port", async () => {
    const terminate = vi.fn(async () => undefined);
    const ports = [41001, 41002];
    const result = await launchWithPortRetry({
      attempts: 2,
      allocatePort: async () => ports.shift()!,
      launch: (port) => ({ port, diagnostics: port === 41001 ? "Godot could not listen: address already in use" : "" }),
      waitUntilConnected: async (process) => {
        if (process.port === 41001) throw new Error("connection timed out");
      },
      terminate,
      diagnostics: (process) => process.diagnostics,
      shouldRetry: (_error, process) => process.diagnostics.includes("address already in use"),
    });
    expect(result).toEqual({ port: 41002, diagnostics: "" });
    expect(terminate).toHaveBeenCalledOnce();
    expect(terminate).toHaveBeenCalledWith({ port: 41001, diagnostics: "Godot could not listen: address already in use" });
  });

  test("does not retry a generic plugin failure and cleans up once", async () => {
    const terminate = vi.fn(async () => undefined);
    const allocatePort = vi.fn(async () => 42000);
    await expect(launchWithPortRetry({
      attempts: 3,
      allocatePort,
      launch: (port) => ({ port }),
      waitUntilConnected: async () => { throw new Error("plugin unavailable"); },
      terminate,
      diagnostics: () => "stderr: listen failed",
      shouldRetry: () => false,
    })).rejects.toThrow("attempt 1/3: plugin unavailable\nstderr: listen failed");
    expect(allocatePort).toHaveBeenCalledOnce();
    expect(terminate).toHaveBeenCalledOnce();
  });

  test("turns a spawn error into a controlled diagnostic failure", async () => {
    const child = new EventEmitter() as EventEmitter & { exitCode: number | null };
    child.exitCode = null;
    const pending = waitForProcessConnection({ child, isConnected: () => false, diagnostics: () => "stderr: bad path", timeoutMs: 1_000 });
    child.emit("error", new Error("spawn ENOENT"));
    await expect(pending).rejects.toThrow("Could not launch Godot: spawn ENOENT\nstderr: bad path");
    expect(child.listenerCount("error")).toBe(0);
    expect(child.listenerCount("exit")).toBe(0);
  });
  test("escalates an ignored SIGTERM to SIGKILL for both child and process group", async () => {
    const child = new EventEmitter() as EventEmitter & { exitCode: number | null; pid?: number; kill: (signal?: "SIGTERM" | "SIGKILL") => boolean };
    child.exitCode = null; child.pid = 8765; const signals: string[] = []; let groupAlive = true;
    child.kill = signal => { signals.push(`child:${signal}`); if (signal === "SIGKILL") { child.exitCode = 137; child.emit("exit", 137); } return true; };
    await expect(terminateProcessTree({
      child, pid: child.pid, platform: "darwin", terminateMs: 5, killMs: 1_000,
      isGroupAlive: () => groupAlive,
      signalGroup: (_pid, signal) => { signals.push(`group:${signal}`); groupAlive = signal === "SIGTERM"; },
    })).resolves.toBeUndefined();
    expect(signals).toEqual(["group:SIGTERM", "child:SIGTERM", "group:SIGKILL", "child:SIGKILL"]);
  });
  test("escalates an exact child without a PID from SIGTERM to SIGKILL", async () => {
    const child = new EventEmitter() as EventEmitter & { exitCode: number | null; kill: (signal?: "SIGTERM" | "SIGKILL") => boolean };
    child.exitCode = null; const signals: string[] = [];
    child.kill = signal => { signals.push(String(signal)); if (signal === "SIGKILL") { child.exitCode = 137; child.emit("exit", 137); } return true; };
    await expect(terminateProcessTree({ child, terminateMs: 5, killMs: 50 })).resolves.toBeUndefined();
    expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
  });

  test("refuses Windows cleanup when process-tree termination is unproven", async () => {
    const child = new EventEmitter() as EventEmitter & { exitCode: number | null; pid?: number; kill: ReturnType<typeof vi.fn> };
    child.exitCode = null; child.pid = 8766; child.kill = vi.fn(() => true);
    await expect(terminateProcessTree({
      child, pid: child.pid, platform: "win32", terminateMs: 5, killMs: 5,
      terminateWindowsProcessTree: async () => { throw new Error("taskkill tree failed"); },
      verifyWindowsProcessTree: vi.fn(),
    })).rejects.toThrow(/taskkill tree failed/);
    expect(child.kill).not.toHaveBeenCalled();
  });

  test("proves descendants separately after Windows taskkill", async () => {
    const child = new EventEmitter() as EventEmitter & { exitCode: number | null; pid: number; kill: ReturnType<typeof vi.fn> };
    child.exitCode = null; child.pid = 9876; child.kill = vi.fn(() => true);
    const taskkill = vi.fn(async () => { child.exitCode = 0; }); const verify = vi.fn(async () => undefined);
    await expect(terminateProcessTree({ child: child as any, pid: child.pid, platform: "win32", terminateMs: 5, killMs: 5, terminateWindowsProcessTree: taskkill, verifyWindowsProcessTree: verify, isGroupAlive: () => false })).resolves.toBeUndefined();
    expect(taskkill).toHaveBeenCalledWith(9876, 5); expect(verify).toHaveBeenCalledWith(9876, 5);
  });

  test("accepts an already-exited Windows child only after exact PID absence is proven", async () => {
    const child = new EventEmitter() as EventEmitter & { exitCode: number | null; pid?: number; kill: (signal?: "SIGTERM" | "SIGKILL") => boolean };
    child.exitCode = 0; child.pid = 8767; child.kill = vi.fn(() => true);
    const terminateTree = vi.fn(async () => { throw new Error("must not use broad taskkill fallback"); });
    const verifyTree = vi.fn(async () => undefined);
    await expect(terminateProcessTree({ child, pid: child.pid, platform: "win32", terminateMs: 5, killMs: 5, terminateWindowsProcessTree: terminateTree, verifyWindowsProcessTree: verifyTree })).resolves.toBeUndefined();
    expect(terminateTree).not.toHaveBeenCalled(); expect(verifyTree).toHaveBeenCalledOnce();
  });

  test("fails closed for a missing-PID child that already has an exit code", async () => {
    const child = new EventEmitter() as EventEmitter & { exitCode: number | null; kill: ReturnType<typeof vi.fn> };
    child.exitCode = 0;
    child.kill = vi.fn(() => true);
    await expect(terminateProcessTree({ child, platform: "darwin", terminateMs: 5, killMs: 5 })).rejects.toThrow(/PID|process tree|proof/i);
    expect(child.kill).not.toHaveBeenCalled();
  });

  test("default Windows proof tracks owned descendant identities instead of only leader disappearance", async () => {
    const root = { pid: 1200, parentPid: 1, creationDate: "root" };
    const child = { pid: 1201, parentPid: 1200, creationDate: "child" };
    const grandchild = { pid: 1202, parentPid: 1201, creationDate: "grandchild" };
    const snapshot = await captureWindowsProcessTree(1200, 100, async () => [root, child, grandchild]);
    expect(snapshot).toEqual([root, child, grandchild]);
    let alive = true;
    const query = vi.fn(async () => alive ? [root] : []);
    const pending = verifyWindowsProcessTree(1200, 20, snapshot, query);
    await new Promise(resolve => setTimeout(resolve, 2));
    alive = false;
    await expect(pending).resolves.toBeUndefined();
    expect(query).toHaveBeenCalled();
  });

  test("default Windows proof fails closed when owned descendants remain past its bounded deadline", async () => {
    const root = { pid: 1300, parentPid: 1, creationDate: "root" };
    const descendant = { pid: 1301, parentPid: 1300, creationDate: "descendant" };
    await expect(verifyWindowsProcessTree(1300, 5, [root, descendant], async () => [descendant])).rejects.toThrow(/did not terminate|remains alive|deadline/i);
  });

  test("fails immediately when Godot exits before connecting", async () => {
    const child = new EventEmitter() as EventEmitter & { exitCode: number | null };
    child.exitCode = null;
    const started = Date.now();
    const pending = waitForProcessConnection({ child, isConnected: () => false, diagnostics: () => "stdout: parse error", timeoutMs: 5_000 });
    child.exitCode = 1;
    child.emit("exit", 1);
    await expect(pending).rejects.toThrow("Godot exited with code 1 before connecting\nstdout: parse error");
    expect(Date.now() - started).toBeLessThan(500);
  });

  test("outer timeout budget includes TERM and KILL escalation for every retry and final cleanup", () => {
    const budget = liveTimeoutBudget({ attempts: 3, connectMs: 5_000, terminateMs: 7_000, killMs: 2_000, reconnectMs: 20_000, marginMs: 5_000 });
    expect(budget).toBe(76_000);
    expect(budget).toBe(3 * (5_000 + 7_000 + 2_000) + 20_000 + 7_000 + 2_000 + 5_000);
  });

  test("adds a distinct Windows taskkill tree-proof phase to every retry and final cleanup", () => {
    const budget = liveTimeoutBudget({ attempts: 3, connectMs: 5_000, terminateMs: 7_000, killMs: 2_000, proofMs: 7_000, reconnectMs: 20_000, marginMs: 5_000 });
    expect(budget).toBe(104_000);
    expect(budget).toBe(3 * (5_000 + 7_000 + 2_000 + 7_000) + 20_000 + 7_000 + 2_000 + 7_000 + 5_000);
  });
});
