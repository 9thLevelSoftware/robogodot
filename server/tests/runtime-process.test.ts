import { EventEmitter } from "node:events";
import { spawn as nodeSpawn } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { captureWindowsProcessTree, parseWindowsProcessTable, ProcessRunner, verifyWindowsProcessTree } from "../src/runtime/process.js";

function deferred<T = void>() { let resolve!: (value: T) => void; let reject!: (error: unknown) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
function child(pid = 1234) {
  const value = new EventEmitter() as EventEmitter & { pid: number; stdout: EventEmitter; stderr: EventEmitter; kill: ReturnType<typeof vi.fn>; exitCode: number | null; signalCode: NodeJS.Signals | null };
  value.pid = pid; value.stdout = new EventEmitter(); value.stderr = new EventEmitter(); value.kill = vi.fn().mockReturnValue(true); value.exitCode = null; value.signalCode = null;
  return value;
}

function childWithoutPipes(pid = 1234) { const value = child(pid); Reflect.set(value, "stdout", null); Reflect.set(value, "stderr", null); return value; }
function childWithoutPid() { const value = child(); Reflect.deleteProperty(value, "pid"); return value; }
function fixture(overrides: Record<string, unknown> = {}) {
  const owned = child(); const spawn = vi.fn().mockReturnValue(owned); const terminateTree = vi.fn().mockResolvedValue(undefined);
  const runner = new ProcessRunner({ spawn, terminateTree, validate: vi.fn().mockResolvedValue(undefined), now: vi.fn().mockReturnValue(100), ...overrides } as any);
  return { runner, owned, spawn, terminateTree };
}
async function started(value = fixture()) { const pending = value.runner.start({ godotPath: "C:\\Godot\\godot.exe", projectPath: "C:\\game", scene: "res://phase5/main.tscn" }); await vi.waitFor(() => expect(value.spawn).toHaveBeenCalled()); value.owned.emit("spawn"); return { ...value, managed: await pending }; }

describe("ProcessRunner", () => {
  it("spawns shell-free with exact argv and hides credentials", async () => {
    const { managed, spawn } = await started();
    expect(spawn).toHaveBeenCalledWith("C:\\Godot\\godot.exe", ["--path", "C:\\game", "res://phase5/main.tscn"], {
      cwd: "C:\\game", env: expect.any(Object), shell: false, windowsHide: true, detached: true, stdio: ["ignore", "pipe", "pipe"],
    });
    expect(managed).toMatchObject({ pid: 1234, startedAt: 100, running: true });
    expect(managed).not.toHaveProperty("child"); expect(managed).not.toHaveProperty("token");
  });

  it("uses an explicitly replaced environment without ambient parent variables", async () => {
    const value = fixture();
    const env = { PATH: "/isolated/bin", HOME: "/isolated/home", GODOT_MCP_TOKEN: "mcp-token-012345678901234567890123456789", GODOT_RUNTIME_PORT: "45678" };
    const pending = value.runner.start({ godotPath: "godot", projectPath: "game", env, inheritEnv: false } as any);
    await vi.waitFor(() => expect(value.spawn).toHaveBeenCalled()); value.owned.emit("spawn"); await pending;
    expect(value.spawn.mock.calls[0]![2].env).toEqual(env);
  });

  it("redacts editor and runtime tokens from managed output", async () => {
    const value = fixture();
    const editorToken = "editor-token-012345678901234567890123";
    const runtimeToken = "runtime-token-012345678901234567890123";
    const pending = value.runner.start({ godotPath: "godot", projectPath: "game", env: { GODOT_MCP_TOKEN: editorToken, GODOT_RUNTIME_TOKEN: runtimeToken } });
    await vi.waitFor(() => expect(value.spawn).toHaveBeenCalled()); value.owned.emit("spawn"); const managed = await pending;
    value.owned.stdout.emit("data", Buffer.from(`${editorToken} ${runtimeToken}\n`)); value.owned.exitCode = 0; value.owned.emit("exit", 0, null); value.owned.stdout.emit("close"); value.owned.stderr.emit("close");
    const output = managed.output(0, 10); expect(output.records[0]?.text).toBe("[redacted] [redacted]"); expect(JSON.stringify(output)).not.toContain(editorToken); expect(JSON.stringify(output)).not.toContain(runtimeToken);
  });

  it("registers cleanup ownership before rejecting a child with missing diagnostic pipes", async () => {
    const owned = childWithoutPipes(4321);
    const terminateTree = vi.fn().mockImplementation(async (exact: any) => { exact.exitCode = 137; exact.emit("exit", null, "SIGKILL"); });
    const spawn = vi.fn().mockReturnValue(owned);
    const runner = new ProcessRunner({ spawn, terminateTree, validate: vi.fn().mockResolvedValue(undefined) } as any);
    const pending = runner.start({ godotPath: "godot", projectPath: "game" });
    const rejection = expect(pending).rejects.toThrow(/diagnostic pipes/i);
    await vi.waitFor(() => expect(spawn).toHaveBeenCalled()); owned.emit("spawn");
    await rejection;
    expect(terminateTree).toHaveBeenCalledWith(owned, expect.any(Number));
  });

  it("validates before spawning and rejects simultaneous starts", async () => {
    const validation = deferred(); const { runner, spawn } = fixture({ validate: vi.fn().mockReturnValue(validation.promise) });
    const first = runner.start({ godotPath: "godot", projectPath: "game" });
    await expect(runner.start({ godotPath: "godot", projectPath: "game" })).rejects.toThrow(/already/);
    validation.reject(new Error("bad scene")); await expect(first).rejects.toThrow("bad scene"); expect(spawn).not.toHaveBeenCalled();
  });

  it("handles spawn throws, asynchronous errors, exits, and startup timeout", async () => {
    const thrown = fixture({ spawn: vi.fn(() => { throw new Error("boom"); }) });
    await expect(thrown.runner.start({ godotPath: "g", projectPath: "p" })).rejects.toThrow("boom");
    const errored = fixture({ terminateTree: vi.fn().mockImplementation(async (exact) => { exact.emit("exit", null, null); exact.stdout.emit("close"); exact.stderr.emit("close"); }) }); const p1 = errored.runner.start({ godotPath: "g", projectPath: "p" }); await vi.waitFor(() => expect(errored.spawn).toHaveBeenCalled()); errored.owned.emit("error", new Error("ENOENT")); await expect(p1).rejects.toThrow("ENOENT");
    const exited = fixture(); const p2 = exited.runner.start({ godotPath: "g", projectPath: "p" }); await vi.waitFor(() => expect(exited.spawn).toHaveBeenCalled()); exited.owned.emit("exit", 2, null); await expect(p2).rejects.toThrow(/exited.*2/i);
    vi.useFakeTimers(); const stalled = fixture({ terminateTree: vi.fn().mockImplementation(async (exact) => { exact.emit("exit", null, null); exact.stdout.emit("close"); exact.stderr.emit("close"); }) }); const p3 = stalled.runner.start({ godotPath: "g", projectPath: "p" }); const rejected = expect(p3).rejects.toThrow(/15 seconds/);
    await vi.advanceTimersByTimeAsync(15_000); await rejected; vi.useRealTimers();
  });

  it("captures output and final partial lines on natural exit, then clears identity", async () => {
    const { runner, owned, managed, terminateTree } = await started();
    owned.stdout.emit("data", Buffer.from("hello\npartial")); owned.stderr.emit("data", Buffer.from("oops"));
    owned.exitCode = 0; owned.emit("exit", 0, null);
    expect(managed).toMatchObject({ running: false, exit: { code: 0, signal: null, at: 100 } });
    owned.stdout.emit("close"); owned.stderr.emit("close");
    expect(managed.output(0, 10).records.map((r) => r.text)).toEqual(["hello", "partial", "oops"]);
    await expect(runner.stop(managed.childId)).resolves.toMatchObject({ alreadyStopped: true, forced: false });
    expect(owned.kill).not.toHaveBeenCalled(); expect(terminateTree).not.toHaveBeenCalled();
  });

  it("stops gracefully and is idempotent", async () => {
    const { runner, owned, managed, terminateTree } = await started();
    owned.kill.mockImplementation(() => { owned.exitCode = 0; queueMicrotask(() => { owned.emit("exit", 0, "SIGTERM"); owned.stdout.emit("close"); owned.stderr.emit("close"); }); return true; });
    await expect(runner.stop(managed.childId)).resolves.toMatchObject({ alreadyStopped: false, graceful: true, forced: false });
    await expect(runner.stop(managed.childId)).resolves.toMatchObject({ alreadyStopped: true });
    expect(owned.kill).toHaveBeenCalledOnce(); expect(owned.kill).toHaveBeenCalledWith("SIGTERM"); expect(terminateTree).not.toHaveBeenCalled();
  });

  it("proves a real POSIX descendant before accepting a graceful leader exit", async () => {
    if (process.platform === "win32") return;
    const descendant = "process.on('SIGTERM', () => setTimeout(() => process.exit(0), 50)); setInterval(() => {}, 1000);";
    const leader = `const { spawn } = require('node:child_process'); spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}], { stdio: 'ignore' }); process.stdout.write('ready\\n'); process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000);`;
    let childProcess: ReturnType<typeof nodeSpawn> | undefined; const ready = deferred<void>();
    const spawn = vi.fn((_command: string, _args: string[], spawnOptions: any) => { childProcess = nodeSpawn(process.execPath, ["-e", leader], spawnOptions); childProcess.stdout?.on("data", chunk => { if (String(chunk).includes("ready")) ready.resolve(); }); return childProcess as any; });
    const runner = new ProcessRunner({ spawn: spawn as any, validate: vi.fn().mockResolvedValue(undefined) });
    const launch = runner.start({ godotPath: process.execPath, projectPath: process.cwd() });
    const managed = await launch;
    await ready.promise;
    try {
      const result = await runner.stop(managed.childId);
      expect(result).toMatchObject({ graceful: false, forced: true });
      expect(childProcess?.exitCode).not.toBeNull();
    } finally { if (childProcess?.exitCode === null) childProcess.kill("SIGKILL"); }
  });

  it("does not accept a graceful leader exit while the owned process tree is still alive", async () => {
    const verifyTree = vi.fn().mockRejectedValueOnce(new Error("descendant survived")).mockResolvedValueOnce(undefined);
    const value = await started(fixture({ verifyTree }));
    value.owned.kill.mockImplementation(() => {
      value.owned.exitCode = 0;
      queueMicrotask(() => { value.owned.emit("exit", 0, "SIGTERM"); value.owned.stdout.emit("close"); value.owned.stderr.emit("close"); });
      return true;
    });
    await expect(value.runner.stop(value.managed.childId)).resolves.toMatchObject({ graceful: false, forced: true });
    expect(verifyTree).toHaveBeenCalledTimes(2);
    expect(value.terminateTree).toHaveBeenCalledOnce();
  });

  it("retains ownership after failed tree proof and retries escalation only after proof", async () => {
    vi.useFakeTimers();
    const verifyTree = vi.fn().mockRejectedValueOnce(new Error("descendant survived")).mockRejectedValueOnce(new Error("tree proof still unavailable")).mockResolvedValueOnce(undefined);
    const terminateTree = vi.fn().mockRejectedValueOnce(new Error("force unavailable")).mockResolvedValueOnce(undefined);
    const value = await started(fixture({ verifyTree, terminateTree }));
    value.owned.kill.mockImplementation(() => { value.owned.exitCode = 0; queueMicrotask(() => { value.owned.emit("exit", 0, "SIGTERM"); value.owned.stdout.emit("close"); value.owned.stderr.emit("close"); }); return true; });
    const first = value.runner.stop(value.managed.childId); await vi.advanceTimersByTimeAsync(5_000); await expect(first).rejects.toThrow(/tree cleanup remained unproven|force unavailable/);
    const retry = value.runner.stop(value.managed.childId); await vi.advanceTimersByTimeAsync(5_000); await expect(retry).resolves.toMatchObject({ forced: true });
    expect(terminateTree).toHaveBeenCalledTimes(2); vi.useRealTimers();
  });

  it("gives the force helper one absolute budget for both POSIX termination phases", async () => {
    vi.useFakeTimers();
    try {
      const terminateTree = vi.fn().mockImplementation(async (exact) => {
        await new Promise<void>(resolve => setTimeout(resolve, 12_000));
        exact.exitCode = 137; exact.emit("exit", null, "SIGKILL"); exact.stdout.emit("close"); exact.stderr.emit("close");
      });
      const value = await started(fixture({ terminateTree, verifyTree: vi.fn().mockResolvedValue(undefined) }));
      const stopping = value.runner.stop(value.managed.childId);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(terminateTree).toHaveBeenCalledWith(value.owned, expect.any(Number));
      await vi.advanceTimersByTimeAsync(12_000);
      await expect(stopping).resolves.toMatchObject({ graceful: false, forced: true });
    } finally { vi.useRealTimers(); }
  });

  it("forces only the exact child after the graceful deadline", async () => {
    vi.useFakeTimers(); const value = await started(); const stopping = value.runner.stop(value.managed.childId);
    await vi.advanceTimersByTimeAsync(5_000); expect(value.terminateTree).toHaveBeenCalledWith(value.owned, 7_000);
    value.owned.exitCode = 137; value.owned.emit("exit", null, "SIGKILL"); value.owned.stdout.emit("close"); value.owned.stderr.emit("close");
    await expect(stopping).resolves.toMatchObject({ graceful: false, forced: true }); vi.useRealTimers();
  });

  it("does not signal a reused PID after natural exit", async () => {
    const first = await started(); first.owned.exitCode = 0; first.owned.emit("exit", 0, null); first.owned.stdout.emit("close"); first.owned.stderr.emit("close");
    const replacement = child(1234); (first.spawn as any).mockReturnValue(replacement);
    const pending = first.runner.start({ godotPath: "g", projectPath: "p" }); await vi.waitFor(() => expect(first.spawn).toHaveBeenCalledTimes(2)); replacement.emit("spawn"); const second = await pending;
    await first.runner.stop(first.managed.childId);
    expect(replacement.kill).not.toHaveBeenCalled(); expect(second.running).toBe(true);
  });

  it("bounds force-helper stalls, preserves helper errors, and cleans listeners", async () => {
    vi.useFakeTimers(); const force = deferred(); const value = await started(fixture({ terminateTree: vi.fn().mockReturnValue(force.promise) }));
    const stopping = value.runner.stop(value.managed.childId); const stalledRejection = expect(stopping).rejects.toThrow(/force termination.*owned process tree/i); await vi.advanceTimersByTimeAsync(20_000);
    await stalledRejection;
    expect(value.owned.listenerCount("error")).toBe(1); expect(value.owned.listenerCount("exit")).toBe(1);
    expect(value.owned.stdout.listenerCount("data")).toBe(1); expect(value.owned.stderr.listenerCount("data")).toBe(1); vi.useRealTimers();
    vi.useFakeTimers(); const failed = await started(fixture({ terminateTree: vi.fn().mockRejectedValue(new Error("taskkill failed")) }));
    const failedStop = failed.runner.stop(failed.managed.childId); const failedRejection = expect(failedStop).rejects.toThrow("taskkill failed"); await vi.advanceTimersByTimeAsync(5_000);
    await failedRejection; vi.useRealTimers();
  }, 10_000);

  it("retains one public stop ownership operation while a timed-out helper is still unresolved", async () => {
    vi.useFakeTimers();
    try {
      const force = deferred();
      const terminateTree = vi.fn().mockReturnValue(force.promise);
      const value = await started(fixture({ terminateTree }));
      const first = value.runner.stop(value.managed.childId);
      await vi.advanceTimersByTimeAsync(20_000);
      await expect(first).rejects.toThrow(/force termination.*owned process tree/i);
      const retry = value.runner.stop(value.managed.childId);
      expect(terminateTree).toHaveBeenCalledOnce();
      force.resolve();
      await vi.advanceTimersByTimeAsync(20_000);
      await expect(retry).rejects.toThrow(/force termination.*owned process tree/i);
      expect(value.managed.running).toBe(true);
      expect(value.managed.exit).toBeUndefined();
    } finally { vi.useRealTimers(); }
  });

  it("handles a child error installed before missing-PID validation", async () => {
    const owned = childWithoutPid();
    owned.kill.mockImplementation(() => { queueMicrotask(() => owned.emit("error", new Error("late spawn failure"))); return true; });
    const spawn = vi.fn().mockReturnValue(owned); const runner = new ProcessRunner({ spawn, validate: vi.fn().mockResolvedValue(undefined) } as any);
    await expect(runner.start({ godotPath: "g", projectPath: "p" })).rejects.toThrow(/PID/);
    await new Promise((resolve) => setImmediate(resolve));
    expect(owned.listenerCount("error")).toBe(1); expect(owned.stdout.listenerCount("error")).toBe(1); expect(owned.stderr.listenerCount("error")).toBe(1);
  });

  it("retains a missing-PID failed start until bounded cleanup can prove the same child", async () => {
    vi.useFakeTimers();
    try {
      const owned = childWithoutPid();
      const terminateTree = vi.fn()
        .mockRejectedValueOnce(new Error("missing PID cleanup unproven"))
        .mockImplementationOnce(async (exact: any) => {
          exact.exitCode = 137;
          exact.emit("exit", null, "SIGKILL");
          exact.stdout.emit("close");
          exact.stderr.emit("close");
        });
      const verifyTree = vi.fn().mockResolvedValue(undefined);
      const runner = new ProcessRunner({ spawn: vi.fn().mockReturnValue(owned), terminateTree, verifyTree, validate: vi.fn().mockResolvedValue(undefined) } as any);
      await expect(runner.start({ godotPath: "g", projectPath: "p" })).rejects.toThrow(/missing PID cleanup unproven|PID/);
      await expect(runner.start({ godotPath: "g", projectPath: "p" })).rejects.toThrow(/already/);
      const retry = runner.stopCurrent();
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(retry).resolves.toMatchObject({ forced: true });
      expect(terminateTree).toHaveBeenCalledTimes(2);
      expect(terminateTree.mock.calls[0]![0]).toBe(owned);
      expect(terminateTree.mock.calls[1]![0]).toBe(owned);
      expect(verifyTree).toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it("keeps stopCurrent ownership after a natural leader exit until tree proof succeeds", async () => {
    const verifyTree = vi.fn().mockRejectedValueOnce(new Error("descendant still alive")).mockResolvedValueOnce(undefined);
    const terminateTree = vi.fn().mockResolvedValue(undefined);
    const value = await started(fixture({ verifyTree, terminateTree }));
    value.owned.exitCode = 0;
    value.owned.emit("exit", 0, null);
    value.owned.stdout.emit("close");
    value.owned.stderr.emit("close");

    await expect(value.runner.stopCurrent()).resolves.toMatchObject({ forced: true });
    expect(verifyTree).toHaveBeenCalledTimes(2);
    expect(terminateTree).toHaveBeenCalledWith(value.owned, expect.any(Number));
  });

  it("retains an asynchronously failed missing-PID child until the same child can be proven", async () => {
    vi.useFakeTimers();
    try {
      const owned = childWithoutPid();
      const verifyTree = vi.fn().mockRejectedValueOnce(new Error("missing-PID proof unavailable")).mockResolvedValueOnce(undefined);
      owned.kill.mockImplementation(() => { queueMicrotask(() => owned.emit("error", new Error("async missing-PID failure"))); return true; });
      const runner = new ProcessRunner({ spawn: vi.fn().mockReturnValue(owned), verifyTree, validate: vi.fn().mockResolvedValue(undefined) } as any);
      const starting = runner.start({ godotPath: "g", projectPath: "p" });
      const rejection = expect(starting).rejects.toThrow(/missing-PID proof unavailable|PID/);
      await vi.waitFor(() => expect(owned.listenerCount("error")).toBe(1));
      owned.stdout.emit("close");
      owned.stderr.emit("close");
      await rejection;

      await expect(runner.stopCurrent()).resolves.toMatchObject({ alreadyStopped: true });
      expect(verifyTree).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it("uses the default Windows ProcessRunner composition for owned descendants and taskkill proof", async () => {
    const root = { pid: 1234, parentPid: 1, creationDate: "root" };
    const descendant = { pid: 1235, parentPid: 1234, creationDate: "descendant" };
    let alive = true;
    const query = vi.fn(async () => alive ? [root, descendant] : []);
    const owned = child();
    const spawn = vi.fn().mockReturnValue(owned);
    const taskkill = vi.fn(async () => {
      alive = false;
      owned.exitCode = 0;
      queueMicrotask(() => { owned.emit("exit", 0, "SIGKILL"); owned.stdout.emit("close"); owned.stderr.emit("close"); });
    });
    const value = { runner: new ProcessRunner({ spawn, validate: vi.fn().mockResolvedValue(undefined), platform: "win32", windowsProcessQuery: query, terminateWindowsProcessTree: taskkill } as any), owned, spawn, terminateTree: vi.fn() };
    const startedValue = await started(value);
    startedValue.owned.kill.mockImplementation(() => {
      startedValue.owned.exitCode = 0;
      queueMicrotask(() => { startedValue.owned.emit("exit", 0, "SIGTERM"); startedValue.owned.stdout.emit("close"); startedValue.owned.stderr.emit("close"); });
      return true;
    });

    await expect(startedValue.runner.stop(startedValue.managed.childId)).resolves.toMatchObject({ forced: true });
    expect(taskkill).toHaveBeenCalledWith(1234, expect.any(Number));
    expect(query).toHaveBeenCalled();
  });

  it("does not treat leader disappearance as proof when a descendant appears after the initial Windows snapshot", async () => {
    const root = { pid: 1234, parentPid: 1, creationDate: "root" };
    const lateDescendant = { pid: 1236, parentPid: 1234, creationDate: "late-descendant" };
    let taskkillStarted = false;
    let postTaskkillQueries = 0;
    const query = vi.fn(async () => {
      if (!taskkillStarted) return [root];
      postTaskkillQueries += 1;
      return postTaskkillQueries === 1 ? [lateDescendant] : [];
    });
    const owned = child();
    const spawn = vi.fn().mockReturnValue(owned);
    const taskkill = vi.fn(async () => {
      taskkillStarted = true;
      owned.exitCode = 0;
      queueMicrotask(() => { owned.emit("exit", 0, "SIGKILL"); owned.stdout.emit("close"); owned.stderr.emit("close"); });
    });
    const value = await started({ runner: new ProcessRunner({ spawn, validate: vi.fn().mockResolvedValue(undefined), platform: "win32", windowsProcessQuery: query, terminateWindowsProcessTree: taskkill } as any), owned, spawn, terminateTree: vi.fn() });

    await expect(value.runner.stop(value.managed.childId)).resolves.toMatchObject({ forced: true });
    expect(postTaskkillQueries).toBeGreaterThanOrEqual(2);
    expect(taskkill).toHaveBeenCalledWith(1234, expect.any(Number));
  });

  it("retains the default Windows ProcessRunner owner when taskkill times out before proof", async () => {
    vi.useFakeTimers();
    try {
      const root = { pid: 1234, parentPid: 1, creationDate: "root" };
      const descendant = { pid: 1235, parentPid: 1234, creationDate: "descendant" };
      const query = vi.fn(async () => [root, descendant]);
      const taskkill = vi.fn(() => new Promise<void>(() => {}));
      const owned = child();
      const spawn = vi.fn().mockReturnValue(owned);
      const value = await started({ runner: new ProcessRunner({ spawn, validate: vi.fn().mockResolvedValue(undefined), platform: "win32", windowsProcessQuery: query, terminateWindowsProcessTree: taskkill } as any), owned, spawn, terminateTree: vi.fn() });

      const stopping = value.runner.stop(value.managed.childId);
      await vi.advanceTimersByTimeAsync(20_000);
      await expect(stopping).rejects.toThrow(/Windows process-tree cleanup remained unproven|taskkill timed out|exact-child exit|taskkill/i);
      expect(value.managed.running).toBe(true);
      await expect(value.runner.start({ godotPath: "g", projectPath: "p" })).rejects.toThrow(/already/);
      expect(taskkill).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it("fails closed when a reused root PID has a mismatched creation identity", async () => {
    const snapshot = [{ pid: 1234, parentPid: 1, creationDate: "original" }];
    await expect(verifyWindowsProcessTree(1234, 20, snapshot, async () => [{ pid: 1234, parentPid: 1, creationDate: "reused" }])).rejects.toThrow(/identity|creation/i);
  });

  it.each([
    [{ pid: Number.NaN, parentPid: 1, creationDate: "root" }],
    [{ pid: 1.5, parentPid: 1, creationDate: "root" }],
    [{ pid: -1, parentPid: 1, creationDate: "root" }],
    [{ pid: 1, parentPid: 0, creationDate: "root" }],
    [{ pid: 1, parentPid: 1, creationDate: "" }],
  ])("rejects malformed Windows process identity records %#", async (record) => {
    await expect(captureWindowsProcessTree(1, 20, async () => [record as any])).rejects.toThrow(/identity|record|valid/i);
  });

  it("turns malformed PowerShell JSON into a predictable parser rejection", () => {
    expect(() => parseWindowsProcessTable("{not-json", "")).toThrow(/invalid JSON/i);
    expect(() => parseWindowsProcessTable(JSON.stringify({ ProcessId: 1234, ParentProcessId: 1, CreationDate: "" }), "")).toThrow(/identity|record/i);
  });

  it("clears process ownership at exit but drains split trailing UTF-8 before stop settles", async () => {
    const first = await started(); const utf8 = Buffer.from("tail-€");
    first.owned.emit("exit", 0, null);
    first.owned.stdout.emit("data", utf8.subarray(0, utf8.length - 1));
    first.owned.stdout.emit("data", utf8.subarray(utf8.length - 1));
    const replacement = child(5678); first.spawn.mockReturnValue(replacement);
    const starting = first.runner.start({ godotPath: "g", projectPath: "p" }); await vi.waitFor(() => expect(first.spawn).toHaveBeenCalledTimes(2)); replacement.emit("spawn");
    await expect(starting).resolves.toMatchObject({ pid: 5678 });
    expect(first.managed.output(0, 10).records).toEqual([]);
    first.owned.stdout.emit("end"); first.owned.stderr.emit("close");
    await expect(first.runner.stop(first.managed.childId)).resolves.toMatchObject({ alreadyStopped: true });
    expect(first.managed.output(0, 10).records).toEqual([expect.objectContaining({ text: "tail-€" })]);
    expect(replacement.kill).not.toHaveBeenCalled();
  });

  it("handles stream errors and finalizes each partial stream only once", async () => {
    const { owned, managed } = await started();
    owned.stdout.emit("data", Buffer.from("out")); owned.stderr.emit("data", Buffer.from("err")); owned.emit("exit", 1, null);
    expect(() => owned.stdout.emit("error", new Error("read failed"))).not.toThrow();
    owned.stdout.emit("close"); owned.stderr.emit("end"); owned.stderr.emit("close");
    expect(managed.output(0, 10).records.map((record) => record.text)).toEqual(["out", "err"]);
    expect(owned.stdout.listenerCount("data")).toBe(0); expect(owned.stdout.listenerCount("error")).toBe(0);
    expect(owned.stderr.listenerCount("end")).toBe(0); expect(owned.stderr.listenerCount("close")).toBe(0);
  });

  it("keeps exact-child exit ownership after both streams close first", async () => {
    const { owned, managed } = await started();
    owned.stdout.emit("end"); owned.stderr.emit("close");
    expect(owned.listenerCount("exit")).toBe(1); expect(managed.running).toBe(true);
    owned.emit("exit", 0, null);
    expect(managed.running).toBe(false); expect(owned.listenerCount("exit")).toBe(0);
  });

  it("preserves ownership after failed force termination and permits an exact-child retry", async () => {
    vi.useFakeTimers(); const terminateTree = vi.fn().mockRejectedValueOnce(new Error("taskkill denied")).mockImplementationOnce(async (exact) => { exact.emit("exit", null, "SIGKILL"); exact.stdout.emit("close"); exact.stderr.emit("close"); });
    const value = await started(fixture({ terminateTree }));
    const firstStop = value.runner.stop(value.managed.childId); const firstRejection = expect(firstStop).rejects.toThrow("taskkill denied"); await vi.advanceTimersByTimeAsync(5_000); await firstRejection;
    expect(value.managed.running).toBe(true);
    await expect(value.runner.start({ godotPath: "g", projectPath: "p" })).rejects.toThrow(/already/);
    const retry = value.runner.stop(value.managed.childId); await vi.advanceTimersByTimeAsync(5_000); await expect(retry).resolves.toMatchObject({ forced: true });
    expect(terminateTree).toHaveBeenCalledTimes(2); expect(terminateTree.mock.calls[0]![0]).toBe(value.owned); expect(terminateTree.mock.calls[1]![0]).toBe(value.owned); vi.useRealTimers();
  });

  it("retains failed-start ownership when force cleanup fails and retries the same child", async () => {
    vi.useFakeTimers(); const owned = child();
    const terminateTree = vi.fn().mockRejectedValueOnce(new Error("startup taskkill denied")).mockImplementationOnce(async (exact) => { exact.emit("exit", null, "SIGKILL"); exact.stdout.emit("close"); exact.stderr.emit("close"); });
    const spawn = vi.fn().mockReturnValue(owned); const runner = new ProcessRunner({ spawn, terminateTree, validate: vi.fn().mockResolvedValue(undefined) } as any);
    const starting = runner.start({ godotPath: "g", projectPath: "p" }); await vi.waitFor(() => expect(spawn).toHaveBeenCalled()); owned.emit("error", new Error("spawn failed"));
    await expect(starting).rejects.toThrow(/spawn failed/);
    await expect(runner.start({ godotPath: "g", projectPath: "p" })).rejects.toThrow(/already/);
    const retry = runner.stopCurrent(); await vi.advanceTimersByTimeAsync(5_000); await expect(retry).resolves.toMatchObject({ forced: true });
    expect(terminateTree).toHaveBeenCalledTimes(2); expect(terminateTree.mock.calls[0]![0]).toBe(owned); expect(terminateTree.mock.calls[1]![0]).toBe(owned); vi.useRealTimers();
  });

  it("keeps no-throw stream error and close listeners after end without double flush", async () => {
    const { owned, managed } = await started();
    owned.stdout.emit("data", Buffer.from("tail")); owned.emit("exit", 0, null); owned.stdout.emit("end");
    expect(owned.stdout.listenerCount("error")).toBe(1); expect(owned.stdout.listenerCount("close")).toBe(1);
    expect(() => owned.stdout.emit("error", new Error("late read error"))).not.toThrow(); owned.stdout.emit("close"); owned.stderr.emit("close");
    expect(managed.output(0, 10).records.map((record) => record.text)).toEqual(["tail"]);
    expect(owned.stdout.listenerCount("error")).toBe(0); expect(owned.stdout.listenerCount("close")).toBe(0);
  });
});
