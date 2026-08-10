import { describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { join, resolve } from "node:path";
import { RuntimeSessionCoordinator } from "../src/runtime/session.js";
import { resolveConfig } from "../src/config.js";
import { createRuntimeService } from "../src/index.js";
import { ProcessRunner } from "../src/runtime/process.js";
import { RuntimeBootstrap } from "../src/runtime/bootstrap.js";
import { RUNTIME_ADDON_FINGERPRINT, RUNTIME_CAPABILITIES } from "../src/runtime/contract.js";
import { toToolError } from "../src/errors.js";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";

const processView = (running = true) => ({ childId: "child", pid: 42, startedAt: 100, running, exit: undefined, output: vi.fn().mockReturnValue({ records: [], next: 0, lost: 0, truncated: false }) });
const options = { godotPath: "godot", projectPath: "game" };
const healthResponse = () => ({
  manifestVersion: 2,
  protocolVersion: 2,
  addonFingerprint: RUNTIME_ADDON_FINGERPRINT,
  engine: { major: 4, minor: 6, patch: 2, status: "stable" },
  capabilities: Object.fromEntries(RUNTIME_CAPABILITIES.map(capability => [capability, true])),
  physicsFrame: 1,
  renderFrame: 1,
});
const healthyBridge = (health: unknown = healthResponse()) => {
  const request = vi.fn().mockImplementation(async (_sessionId: string, method: string) => method === "runtime.health" ? health : { nodes: [], truncated: { nodes: false, depth: false, bytes: false, children: false } });
  return { request, close: vi.fn().mockResolvedValue(undefined) };
};

describe("RuntimeSessionCoordinator", () => {
  it("verifies runtime health and a shallow scene-tree probe before DAP attachment", async () => {
    const order: string[] = [];
    const bridge = healthyBridge();
    bridge.request.mockImplementation(async (_sessionId: string, method: string) => { order.push(method); return method === "runtime.health" ? healthResponse() : { nodes: [], truncated: { nodes: false, depth: false, bytes: false, children: false } }; });
    const dap = { status: { state: "disconnected" }, attach: vi.fn().mockImplementation(async () => { order.push("dap"); }), setBreakpoints: vi.fn(), continue: vi.fn(), step: vi.fn(), stack: vi.fn(), inspect: vi.fn(), close: vi.fn() };
    const runner = { start: vi.fn().mockResolvedValue(processView()), stop: vi.fn().mockResolvedValue({ childId: "child", graceful: true, forced: false }) };
    const prepared = { process: options, connect: vi.fn().mockResolvedValue({ attachment: bridge, root: "root", transport: "socket" }), close: vi.fn() };
    const coordinator = new RuntimeSessionCoordinator({ runner: runner as any, dapFactory: () => dap as any, sessionId: () => "v".repeat(32) });
    const session = await coordinator.integratedLaunch("debug", async () => prepared, { host: "127.0.0.1", port: 6006, timeoutMs: 1000 });
    expect(session.state).toBe("debug_ready");
    expect(order).toEqual(["runtime.health", "runtime.scene_tree", "dap"]);
    await coordinator.stop(session.id);
  });

  it.each([
    ["wrong fingerprint", { ...healthResponse(), addonFingerprint: "f".repeat(64) }],
    ["missing capabilities", { ...healthResponse(), capabilities: undefined }],
  ])("stops the exact child and does not return a running session when health verification fails (%s)", async (_name, health) => {
    const bridge = healthyBridge(health);
    const runner = { start: vi.fn().mockResolvedValue(processView()), stop: vi.fn().mockResolvedValue({ childId: "child", graceful: true, forced: false }) };
    const preparedClose = vi.fn().mockResolvedValue(undefined);
    const prepared = { process: options, connect: vi.fn().mockResolvedValue({ attachment: bridge, root: "root", transport: "socket" }), close: preparedClose };
    const coordinator = new RuntimeSessionCoordinator({ runner: runner as any, sessionId: () => "w".repeat(32) });
    await expect(coordinator.integratedLaunch("normal", async () => prepared)).rejects.toMatchObject({ code: "godot_error" });
    expect(runner.stop).toHaveBeenCalledWith("child");
    expect(bridge.close).toHaveBeenCalledOnce();
    expect(preparedClose).toHaveBeenCalledOnce();
    expect(coordinator.state).toBe("idle");
  });

  it("stops and cleans up after a runtime health timeout", async () => {
    const bridge = healthyBridge();
    bridge.request.mockRejectedValue(new Error("Runtime bridge request deadline exceeded."));
    const runner = { start: vi.fn().mockResolvedValue(processView()), stop: vi.fn().mockResolvedValue({ childId: "child", graceful: false, forced: true }) };
    const prepared = { process: options, connect: vi.fn().mockResolvedValue({ attachment: bridge, root: "root", transport: "socket" }), close: vi.fn().mockResolvedValue(undefined) };
    const coordinator = new RuntimeSessionCoordinator({ runner: runner as any, sessionId: () => "x".repeat(32) });
    await expect(coordinator.integratedLaunch("normal", async () => prepared)).rejects.toMatchObject({ code: "timeout" });
    expect(runner.stop).toHaveBeenCalledWith("child");
    expect(coordinator.state).toBe("idle");
  });
  it("optionally verifies health for a non-integrated launch with a pre-attached bridge", async () => {
    const bridge = healthyBridge();
    const runner = { start: vi.fn().mockResolvedValue(processView()), stop: vi.fn().mockResolvedValue({ childId: "child", graceful: true, forced: false }) };
    const coordinator = new RuntimeSessionCoordinator({ runner: runner as any, sessionId: () => "y".repeat(32) });
    const launch = coordinator.launch("normal", options, undefined, true);
    coordinator.attachBridge("y".repeat(32), bridge);
    const session = await launch;
    expect(session.state).toBe("running");
    expect(bridge.request).toHaveBeenCalledWith("y".repeat(32), "runtime.health", {}, 5000);
    await coordinator.stop(session.id);
  });

  it("reports unsupported engine versions as feature_disabled during health verification", async () => {
    const unsupportedHealth = { ...healthResponse(), engine: { major: 4, minor: 8, patch: 0, status: "stable" } };
    const bridge = healthyBridge(unsupportedHealth);
    const runner = { start: vi.fn().mockResolvedValue(processView()), stop: vi.fn().mockResolvedValue({ childId: "child", graceful: true, forced: false }) };
    const sessionId = "u".repeat(32);
    const coordinator = new RuntimeSessionCoordinator({ runner: runner as any, sessionId: () => sessionId });
    const launch = coordinator.launch("normal", options, undefined, true);
    coordinator.attachBridge(sessionId, bridge);
    await expect(launch).rejects.toMatchObject({
      code: "feature_disabled",
      data: { engine: { major: 4, minor: 8, patch: 0, status: "stable" } },
    });
    expect(runner.stop).toHaveBeenCalledWith("child");
    expect(coordinator.state).toBe("idle");
  });

  it.each(["prepare", "start", "connect"] as const)("enforces the shared debug deadline during %s and cleans a late resolution", async (stage) => {
    vi.useFakeTimers();
    let release!: (value: any) => void;
    const delayed = new Promise<any>(resolve => { release = resolve; });
    const latePreparedClose = vi.fn(); const lateBridgeClose = vi.fn();
    const managed = processView();
    const runner = {
      start: vi.fn().mockImplementation(() => stage === "start" ? delayed : Promise.resolve(managed)),
      stop: vi.fn().mockResolvedValue({ childId: "child", graceful: true, forced: false }),
      stopCurrent: vi.fn().mockResolvedValue(undefined),
    };
    const prepared = {
      process: options,
      connect: vi.fn().mockImplementation(() => stage === "connect" ? delayed : Promise.resolve({ attachment: { request: healthyBridge().request, close: lateBridgeClose }, root: "root", transport: "socket" })),
      close: latePreparedClose,
    };
    const sessionId = "deadline-" + stage;
    const coordinator = new RuntimeSessionCoordinator({ runner: runner as any, sessionId: () => sessionId });
    const launch = coordinator.integratedLaunch("debug", () => stage === "prepare" ? delayed : Promise.resolve(prepared), { host: "127.0.0.1", port: 6006, timeoutMs: 100 });
    const failure = expect(launch).rejects.toMatchObject({ code: "timeout" });
    await vi.advanceTimersByTimeAsync(100); await failure;
    if (stage === "prepare") release(prepared);
    else if (stage === "start") release(managed);
    else release({ attachment: { request: healthyBridge().request, close: lateBridgeClose }, root: "root", transport: "socket" });
    await vi.runAllTimersAsync(); await Promise.resolve();
    if (stage === "prepare") expect(latePreparedClose).toHaveBeenCalledOnce();
    if (stage === "start") expect(runner.stop).toHaveBeenCalledWith("child");
    if (stage === "connect") {
      expect(lateBridgeClose).toHaveBeenCalledOnce();
      expect(coordinator.state).toBe("failed");
      await coordinator.stop(sessionId);
      expect(coordinator.state).toBe("idle");
    } else expect(coordinator.state).toBe("idle");
    vi.useRealTimers();
  });

  it("retains a late prepared artifact whose cleanup fails and retries it before another launch", async () => {
    vi.useFakeTimers(); try {
      let release!: (value: any) => void; const delayed = new Promise<any>(resolve => { release = resolve; });
      const close = vi.fn().mockRejectedValueOnce(new Error("late artifacts busy")).mockResolvedValueOnce(undefined);
      const runner = { start: vi.fn(), stop: vi.fn(), stopCurrent: vi.fn() };
      const coordinator = new RuntimeSessionCoordinator({ runner: runner as any, sessionId: () => "c".repeat(32) });
      const launch = coordinator.integratedLaunch("debug", () => delayed, { host: "127.0.0.1", port: 6006, timeoutMs: 100 });
      const failure = expect(launch).rejects.toMatchObject({ code: "timeout" }); await vi.advanceTimersByTimeAsync(100); await failure;
      await expect(coordinator.launch("normal", options)).rejects.toMatchObject({ code: "godot_error" });
      release({ process: options, connect: vi.fn(), close }); await Promise.resolve(); await Promise.resolve();
      expect(coordinator.state).toBe("failed"); await expect(coordinator.stop("c".repeat(32))).resolves.toMatchObject({ sessionId: "c".repeat(32) }); expect(close).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it("releases failed-session launch blocking when late preparation rejects without artifacts", async () => {
    vi.useFakeTimers(); try {
      let rejectLate!: (error: Error) => void; const delayed = new Promise<any>((_, reject) => { rejectLate = reject; });
      const runner = { start: vi.fn().mockResolvedValue(processView()), stop: vi.fn(), stopCurrent: vi.fn().mockResolvedValue(undefined) };
      const coordinator = new RuntimeSessionCoordinator({ runner: runner as any, sessionId: () => "d".repeat(32) });
      const launch = coordinator.integratedLaunch("debug", () => delayed, { host: "127.0.0.1", port: 6006, timeoutMs: 100 });
      const failure = expect(launch).rejects.toMatchObject({ code: "timeout" }); await vi.advanceTimersByTimeAsync(100); await failure;
      await expect(coordinator.launch("normal", options)).rejects.toMatchObject({ code: "godot_error" });
      rejectLate(new Error("prepare rejected late")); await vi.runAllTimersAsync(); await Promise.resolve();
      expect(coordinator.state).toBe("idle"); const next = await coordinator.launch("normal", options); await coordinator.stop(next.id);
    } finally { vi.useRealTimers(); }
  });

  it("rejects a manual bridge race while integrated normal connection is pending without losing the service attachment", async () => {
    let release!: (value: any) => void;
    const connecting = new Promise<any>(resolve => { release = resolve; });
    const managed = processView();
    const serviceClose = vi.fn().mockResolvedValue(undefined);
    const manualClose = vi.fn().mockResolvedValue(undefined);
    const preparedClose = vi.fn().mockResolvedValue(undefined);
    const runner = { start: vi.fn().mockResolvedValue(managed), stop: vi.fn().mockResolvedValue({ childId: "child", alreadyStopped: true, graceful: false, forced: false }) };
    const prepared = { process: options, connect: vi.fn().mockReturnValue(connecting), close: preparedClose };
    const coordinator = new RuntimeSessionCoordinator({ runner: runner as any, sessionId: () => "h".repeat(32) });
    const launch = coordinator.integratedLaunch("normal", async () => prepared);

    await vi.waitFor(() => expect(prepared.connect).toHaveBeenCalledOnce());
    expect(() => coordinator.attachBridge("h".repeat(32), { request: vi.fn().mockImplementation(async (_sessionId: string, method: string) => method === "runtime.health" ? healthResponse() : { nodes: [], truncated: { nodes: false, depth: false, bytes: false, children: false } }), close: manualClose })).toThrowError(expect.objectContaining({ code: "godot_error" }));
    release({ attachment: { request: healthyBridge().request, close: serviceClose }, root: "root", transport: "socket" });

    const session = await launch;
    await coordinator.stop(session.id);
    expect(serviceClose).toHaveBeenCalledOnce();
    expect(preparedClose).toHaveBeenCalledOnce();
    expect(manualClose).not.toHaveBeenCalled();
  });

  it.each(["normal", "debug"] as const)("bounds integrated %s connection, stops the exact process promptly, and retries retained cleanup after a late resolution", async mode => {
    vi.useFakeTimers();
    try {
      let release!: (value: any) => void;
      const connecting = new Promise<any>(resolve => { release = resolve; });
      const bridgeClose = vi.fn().mockResolvedValue(undefined);
      const preparedClose = vi.fn().mockResolvedValue(undefined);
      const managed = processView();
      const runner = { start: vi.fn().mockResolvedValue(managed), stop: vi.fn().mockResolvedValue({ childId: "child", alreadyStopped: true, graceful: false, forced: false }) };
      const prepared = { process: options, connect: vi.fn().mockReturnValue(connecting), close: preparedClose };
      const sessionId = "i".repeat(32);
      const debugAttach = mode === "debug" ? { host: "127.0.0.1", port: 6006, timeoutMs: 25 } : undefined;
      const coordinator = new RuntimeSessionCoordinator({ runner: runner as any, sessionId: () => sessionId, ...(mode === "normal" ? { connectTimeoutMs: 25 } : {}) });
      const launch = coordinator.integratedLaunch(mode, async () => prepared, debugAttach);

      if (mode === "normal") await vi.waitFor(() => expect(prepared.connect).toHaveBeenCalledOnce());
      else { for (let attempt = 0; attempt < 8 && prepared.connect.mock.calls.length === 0; attempt++) await Promise.resolve(); expect(prepared.connect).toHaveBeenCalledOnce(); }
      await vi.advanceTimersByTimeAsync(25);
      expect(coordinator.state).toBe("failed");
      await expect(launch).rejects.toMatchObject({ code: "timeout" });

      const stopping = coordinator.stop(sessionId);
      await vi.advanceTimersByTimeAsync(0);
      expect(runner.stop).toHaveBeenCalledWith("child");
      const pending = Symbol("pending");
      const stopOutcome = Promise.race([stopping.then(() => "resolved", error => error), new Promise(resolve => setTimeout(() => resolve(pending), 1))]);
      await vi.advanceTimersByTimeAsync(1);
      const stopError = await stopOutcome;
      expect(stopError).not.toBe(pending);
      expect(stopError).toMatchObject({ code: "godot_error" });
      expect(coordinator.state).toBe("failed");
      expect(preparedClose).not.toHaveBeenCalled();
      expect(bridgeClose).not.toHaveBeenCalled();

      release({ attachment: { request: healthyBridge().request, close: bridgeClose }, root: "root", transport: "socket" });
      await vi.runAllTimersAsync(); await Promise.resolve(); await Promise.resolve();
      await expect(coordinator.stop(sessionId)).resolves.toMatchObject({ sessionId });
      expect(runner.stop).toHaveBeenCalledTimes(1);
      expect(bridgeClose).toHaveBeenCalledOnce();
      expect(preparedClose).toHaveBeenCalledOnce();
      expect(coordinator.state).toBe("idle");
    } finally { vi.useRealTimers(); }
  });

  it("bounds normal integrated connection cleanup when the late connection rejects and permits a safe retry", async () => {
    vi.useFakeTimers();
    try {
      let reject!: (error: Error) => void;
      const connecting = new Promise<any>((_, no) => { reject = no; });
      const preparedClose = vi.fn().mockResolvedValue(undefined);
      const managed = processView();
      const runner = { start: vi.fn().mockResolvedValue(managed), stop: vi.fn().mockResolvedValue({ childId: "child", alreadyStopped: true, graceful: false, forced: false }) };
      const prepared = { process: options, connect: vi.fn().mockReturnValue(connecting), close: preparedClose };
      const sessionId = "j".repeat(32);
      const coordinator = new RuntimeSessionCoordinator({ runner: runner as any, sessionId: () => sessionId, connectTimeoutMs: 25 });
      const launch = coordinator.integratedLaunch("normal", async () => prepared);

      await vi.waitFor(() => expect(prepared.connect).toHaveBeenCalledOnce());
      await vi.advanceTimersByTimeAsync(25);
      expect(coordinator.state).toBe("failed");
      await expect(launch).rejects.toMatchObject({ code: "timeout" });

      const stopping = coordinator.stop(sessionId);
      await vi.advanceTimersByTimeAsync(0);
      expect(runner.stop).toHaveBeenCalledWith("child");
      const pending = Symbol("pending");
      const stopOutcome = Promise.race([stopping.then(() => "resolved", error => error), new Promise(resolve => setTimeout(() => resolve(pending), 1))]);
      await vi.advanceTimersByTimeAsync(1);
      const stopError = await stopOutcome;
      expect(stopError).not.toBe(pending);
      expect(stopError).toMatchObject({ code: "godot_error" });
      expect(preparedClose).not.toHaveBeenCalled();

      reject(new Error("late normal connect rejected"));
      await vi.runAllTimersAsync(); await Promise.resolve(); await Promise.resolve();
      await expect(coordinator.stop(sessionId)).resolves.toMatchObject({ sessionId });
      expect(runner.stop).toHaveBeenCalledTimes(1);
      expect(preparedClose).toHaveBeenCalledOnce();
      expect(coordinator.state).toBe("idle");
    } finally { vi.useRealTimers(); }
  });

  it("owns a late bridge connection through failed cleanup and retries it before clearing", async () => {
    vi.useFakeTimers();
    try {
      let release!: (value: any) => void;
      const connecting = new Promise<any>(resolve => { release = resolve; });
      const bridgeClose = vi.fn().mockRejectedValueOnce(new Error("late bridge busy")).mockResolvedValueOnce(undefined);
      const managed = processView();
      const runner = { start: vi.fn().mockResolvedValue(managed), stop: vi.fn().mockResolvedValue({ childId: "child", alreadyStopped: true, graceful: false, forced: false }), stopCurrent: vi.fn() };
      const prepared = { process: options, connect: vi.fn().mockReturnValue(connecting), close: vi.fn().mockResolvedValue(undefined) };
      const bridge = { request: vi.fn().mockImplementation(async (_sessionId: string, method: string) => method === "runtime.health" ? healthResponse() : { nodes: [], truncated: { nodes: false, depth: false, bytes: false, children: false } }), close: bridgeClose };
      const sessionId = "l".repeat(32);
      const coordinator = new RuntimeSessionCoordinator({ runner: runner as any, sessionId: () => sessionId });
      const launch = coordinator.integratedLaunch("debug", async () => prepared, { host: "127.0.0.1", port: 6006, timeoutMs: 100 });

      await vi.advanceTimersByTimeAsync(100);
      await expect(launch).rejects.toMatchObject({ code: "timeout" });
      expect(coordinator.state).toBe("failed");
      await expect(coordinator.launch("normal", options)).rejects.toMatchObject({ code: "godot_error" });

      const stopping = coordinator.stop(sessionId);
      expect(bridgeClose).not.toHaveBeenCalled();
      await expect(stopping).rejects.toMatchObject({ code: "godot_error" });
      release({ attachment: bridge, root: "root", transport: "socket" });
      await vi.runAllTimersAsync(); await Promise.resolve(); await Promise.resolve();

      await expect(coordinator.stop(sessionId)).resolves.toMatchObject({ sessionId });
      expect(bridgeClose).toHaveBeenCalledTimes(2);
      expect(prepared.close).toHaveBeenCalledOnce();
      expect(runner.stop).toHaveBeenCalledWith("child");
      expect(coordinator.state).toBe("idle");
    } finally { vi.useRealTimers(); }
  });

  it("settles a late bridge rejection without an attachment and retains exact ownership until stop", async () => {
    vi.useFakeTimers();
    try {
      let reject!: (error: Error) => void;
      const connecting = new Promise<any>((_, no) => { reject = no; });
      const managed = processView();
      const runner = { start: vi.fn().mockResolvedValue(managed), stop: vi.fn().mockResolvedValue({ childId: "child", alreadyStopped: true, graceful: false, forced: false }), stopCurrent: vi.fn() };
      const prepared = { process: options, connect: vi.fn().mockReturnValue(connecting), close: vi.fn().mockResolvedValue(undefined) };
      const sessionId = "r".repeat(32);
      const coordinator = new RuntimeSessionCoordinator({ runner: runner as any, sessionId: () => sessionId });
      const launch = coordinator.integratedLaunch("debug", async () => prepared, { host: "127.0.0.1", port: 6006, timeoutMs: 100 });

      await vi.advanceTimersByTimeAsync(100);
      await expect(launch).rejects.toMatchObject({ code: "timeout" });
      expect(coordinator.state).toBe("failed");
      const stopping = coordinator.stop(sessionId);
      await expect(stopping).rejects.toMatchObject({ code: "godot_error" });
      reject(new Error("late connect rejected"));
      await vi.runAllTimersAsync(); await Promise.resolve(); await Promise.resolve();

      await expect(coordinator.stop(sessionId)).resolves.toMatchObject({ sessionId });
      expect(prepared.close).toHaveBeenCalledOnce();
      expect(runner.stop).toHaveBeenCalledWith("child");
      expect(coordinator.state).toBe("idle");
    } finally { vi.useRealTimers(); }
  });

  it("enforces the shared deadline during a DAP attach and closes its late resolution", async () => {
    vi.useFakeTimers(); let release!: () => void;
    const attaching = new Promise<void>(resolve => { release = resolve; });
    const dap = { status: { state: "disconnected" }, attach: vi.fn().mockReturnValue(attaching), setBreakpoints: vi.fn(), continue: vi.fn(), step: vi.fn(), stack: vi.fn(), inspect: vi.fn(), close: vi.fn() };
    const runner = { start: vi.fn().mockResolvedValue(processView()), stop: vi.fn().mockResolvedValue({ childId: "child", graceful: true, forced: false }), stopCurrent: vi.fn() };
    const prepared = { process: options, connect: vi.fn().mockResolvedValue({ attachment: { request: healthyBridge().request, close: vi.fn() }, root: "root", transport: "socket" }), close: vi.fn() };
    const coordinator = new RuntimeSessionCoordinator({ runner: runner as any, dapFactory: () => dap as any, projectPath: resolve("../tests/fixtures/godot_project") } as any);
    const launch = coordinator.integratedLaunch("debug", async () => prepared as any, { host: "127.0.0.1", port: 6006, timeoutMs: 100 });
    const failure = expect(launch).rejects.toMatchObject({ code: "timeout" });
    await vi.advanceTimersByTimeAsync(100); await failure; release(); await Promise.resolve();
    expect(dap.close).toHaveBeenCalled(); expect(runner.stop).toHaveBeenCalledWith("child"); expect(coordinator.state).toBe("idle");
    vi.useRealTimers();
  });

  it("keeps the process and bridge active when DAP attachment degrades", async () => {
    let status: any = { state: "disconnected", stoppedGeneration: 0 }; const dapClose = vi.fn();
    const dap = { get status() { return status; }, attach: vi.fn().mockImplementation(async () => { status = { state: "degraded", stoppedGeneration: 0, degradation: { mode: "process_plus_bridge", dapAvailable: false, reason: "capability unavailable" } }; throw new Error("capability unavailable"); }), setBreakpoints: vi.fn(), continue: vi.fn(), step: vi.fn(), stack: vi.fn(), inspect: vi.fn(), close: dapClose };
    const managed = processView(); const runner = { start: vi.fn().mockResolvedValue(managed), stop: vi.fn().mockResolvedValue({ childId: "child", graceful: true, forced: false }), stopCurrent: vi.fn() };
    const bridge = { request: vi.fn().mockImplementation(async (_sessionId: string, method: string) => method === "runtime.health" ? healthResponse() : { nodes: [], truncated: { nodes: false, depth: false, bytes: false, children: false } }), close: vi.fn() }; const prepared = { process: options, connect: vi.fn().mockResolvedValue({ attachment: bridge, root: "root", transport: "socket" }), close: vi.fn() };
    const coordinator = new RuntimeSessionCoordinator({ runner: runner as any, dapFactory: () => dap as any, sessionId: () => "e".repeat(32) });
    const failure = await coordinator.integratedLaunch("debug", async () => prepared, { host: "127.0.0.1", port: 6006, timeoutMs: 1000 }).catch(error => error);
    expect(failure).toMatchObject({ code: "not_connected", data: { sessionId: "e".repeat(32), state: "running", bridgeTransport: "socket", degradation: { mode: "process_plus_bridge", dapAvailable: false } } });
    expect(coordinator.state).toBe("running"); expect(runner.stop).not.toHaveBeenCalled(); expect(bridge.close).not.toHaveBeenCalled(); expect(dapClose).not.toHaveBeenCalled();
    await expect(coordinator.sceneTree("e".repeat(32), 8)).resolves.toMatchObject({ sessionId: "e".repeat(32), nodes: [] }); await expect(coordinator.debugStack("e".repeat(32))).rejects.toMatchObject({ code: "not_connected", data: { mode: "process_plus_bridge" } });
    await coordinator.stop("e".repeat(32)); expect(dapClose).toHaveBeenCalledOnce(); expect(bridge.close).toHaveBeenCalledOnce(); expect(runner.stop).toHaveBeenCalledWith("child");
  });

  it("retains a bridge that connects after natural exit for explicit retryable cleanup", async () => {
    vi.useFakeTimers();
    try {
      let release!: (value: any) => void; const connecting = new Promise<any>(resolve => { release = resolve; });
      const managed = processView(); const bridgeClose = vi.fn();
      const runner = { start: vi.fn().mockResolvedValue(managed), stop: vi.fn().mockResolvedValue({ childId: "child", alreadyStopped: true, graceful: false, forced: false }), stopCurrent: vi.fn() };
      const prepared = { process: options, connect: vi.fn().mockReturnValue(connecting), close: vi.fn() };
      const coordinator = new RuntimeSessionCoordinator({ runner: runner as any, monitorMs: 10 }); let activeId = "";
      const launch = coordinator.integratedLaunch("normal", async (sessionId) => { activeId = sessionId; return prepared as any; });
      await vi.waitFor(() => expect(prepared.connect).toHaveBeenCalledOnce());
      Reflect.defineProperty(managed, "running", { value: false }); await vi.advanceTimersByTimeAsync(10);
      await vi.waitFor(() => expect(coordinator.state).toBe("failed"));
      release({ attachment: { request: healthyBridge().request, close: bridgeClose }, root: "root", transport: "socket" });
      await expect(launch).rejects.toThrow(/ended|cancelled/i);
      expect(bridgeClose).not.toHaveBeenCalled(); await coordinator.stop(activeId); expect(bridgeClose).toHaveBeenCalledOnce(); expect(prepared.close).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it("launches the coordinator-owned process before attach and returns only at debug_ready", async () => {
    const order: string[] = []; const dap = { status: { state: "disconnected" }, attach: vi.fn().mockImplementation(async (value) => { order.push("dap"); expect(value.process.pid).toBe(42); return { state: "ready" }; }), setBreakpoints: vi.fn(), continue: vi.fn(), step: vi.fn(), stack: vi.fn(), inspect: vi.fn(), close: vi.fn() };
    const runner = { start: vi.fn().mockImplementation(async () => { order.push("process"); return processView(); }), stop: vi.fn().mockResolvedValue({ childId: "child", graceful: true, forced: false }), stopCurrent: vi.fn() };
    const coordinator = new RuntimeSessionCoordinator({ runner: runner as any, dapFactory: () => dap as any, projectPath: "C:/project" } as any);
    const result = await coordinator.debugLaunch(options, { host: "127.0.0.1", port: 6006, timeoutMs: 1000 });
    expect(order).toEqual(["process", "dap"]); expect(result.state).toBe("debug_ready"); expect(dap.attach.mock.calls[0][0].timeoutMs).toBeLessThanOrEqual(1000);
    await coordinator.stop(result.id);
  });

  it("direct debug launch forwards initial breakpoints into attach configuration", async () => {
    const dap = { status: { state: "ready", stoppedGeneration: 0, capabilities: { supportsConfigurationDoneRequest: true } }, attach: vi.fn().mockResolvedValue({ state: "ready" }), setBreakpoints: vi.fn(), continue: vi.fn(), step: vi.fn(), stack: vi.fn(), inspect: vi.fn(), close: vi.fn() };
    const runner = { start: vi.fn().mockResolvedValue(processView()), stop: vi.fn().mockResolvedValue({ childId: "child", graceful: true, forced: false }), stopCurrent: vi.fn() };
    const coordinator = new RuntimeSessionCoordinator({ runner: runner as any, dapFactory: () => dap as any, projectPath: resolve("../tests/fixtures/godot_project") } as any);
    const result = await coordinator.debugLaunch(options, { host: "127.0.0.1", port: 6006, timeoutMs: 1000, initialBreakpoints: [{ path: "phase5/runtime_fixture.gd", lines: [14] }] });
    expect(dap.attach).toHaveBeenCalledWith(expect.objectContaining({ initialBreakpoints: [{ source: { path: resolve("../tests/fixtures/godot_project/phase5/runtime_fixture.gd"), name: "runtime_fixture.gd", checksums: [] }, breakpoints: [{ line: 14 }] }] })); await coordinator.stop(result.id);
  });

  it("keeps integrated initial DAP breakpoints on canonical original paths while using the editor root for DAP", async () => {
    const originalRoot = await realpath(resolve("../tests/fixtures/godot_project"));
    const stagedRoot = await realpath(await mkdtemp(join(tmpdir(), "robogodot-dap-staged-initial-")));
    const originalPath = join(originalRoot, "phase5/runtime_fixture.gd");
    const sourceMap = {
      originalRoot,
      stagedRoot,
      toStaged: vi.fn((path: string) => path.replace(originalRoot, stagedRoot)),
      toOriginal: vi.fn((path: string) => path.replace(stagedRoot, originalRoot)),
    };
    const dap = { status: { state: "ready", stoppedGeneration: 0 }, attach: vi.fn().mockResolvedValue({ state: "ready" }), setBreakpoints: vi.fn(), continue: vi.fn(), step: vi.fn(), stack: vi.fn(), inspect: vi.fn(), close: vi.fn() };
    const dapFactory = vi.fn(() => dap as any);
    const runner = { start: vi.fn().mockResolvedValue(processView()), stop: vi.fn().mockResolvedValue({ childId: "child", graceful: true, forced: false }), stopCurrent: vi.fn() };
    const prepared = { process: options, stagedProjectPath: stagedRoot, sourceMap, connect: vi.fn().mockResolvedValue({ attachment: { request: healthyBridge().request, close: vi.fn() }, root: "root", transport: "socket" }), close: vi.fn() };
    const coordinator = new RuntimeSessionCoordinator({ runner: runner as any, dapFactory, projectPath: originalRoot } as any);
    try {
      const result = await coordinator.integratedLaunch("debug", async () => prepared, { host: "127.0.0.1", port: 6006, timeoutMs: 1000, initialBreakpoints: [{ path: "phase5/runtime_fixture.gd", lines: [14] }] });
      expect(dapFactory).toHaveBeenCalledWith();
      expect(dap.attach).toHaveBeenCalledWith(expect.objectContaining({ initialBreakpoints: [{ source: { path: originalPath, name: "runtime_fixture.gd", checksums: [] }, breakpoints: [{ line: 14 }] }] }));
      expect(sourceMap.toStaged).not.toHaveBeenCalled();
      await coordinator.stop(result.id);
    } finally {
      await rm(stagedRoot, { recursive: true, force: true });
    }
  });

  it("keeps later integrated DAP breakpoints on canonical original paths after staged debug attach", async () => {
    const originalRoot = await realpath(resolve("../tests/fixtures/godot_project"));
    const stagedRoot = await realpath(await mkdtemp(join(tmpdir(), "robogodot-dap-staged-later-")));
    const originalPath = join(originalRoot, "phase5/runtime_fixture.gd");
    const sourceMap = {
      originalRoot,
      stagedRoot,
      toStaged: vi.fn((path: string) => path.replace(originalRoot, stagedRoot)),
      toOriginal: vi.fn((path: string) => path.replace(stagedRoot, originalRoot)),
    };
    const dap = { status: { state: "ready", stoppedGeneration: 0 }, attach: vi.fn().mockResolvedValue({ state: "ready" }), setBreakpoints: vi.fn().mockResolvedValue({ breakpoints: [{ line: 14, verified: true }] }), continue: vi.fn(), step: vi.fn(), stack: vi.fn(), inspect: vi.fn(), close: vi.fn() };
    const dapFactory = vi.fn(() => dap as any);
    const runner = { start: vi.fn().mockResolvedValue(processView()), stop: vi.fn().mockResolvedValue({ childId: "child", graceful: true, forced: false }), stopCurrent: vi.fn() };
    const prepared = { process: options, stagedProjectPath: stagedRoot, sourceMap, connect: vi.fn().mockResolvedValue({ attachment: { request: healthyBridge().request, close: vi.fn() }, root: "root", transport: "socket" }), close: vi.fn() };
    const coordinator = new RuntimeSessionCoordinator({ runner: runner as any, dapFactory, projectPath: originalRoot } as any);
    try {
      const result = await coordinator.integratedLaunch("debug", async () => prepared, { host: "127.0.0.1", port: 6006, timeoutMs: 1000 });
      await coordinator.debugSetBreakpoints(result.id, "phase5/runtime_fixture.gd", [14]);
      expect(dapFactory).toHaveBeenCalledWith();
      expect(dap.setBreakpoints).toHaveBeenCalledWith({ path: originalPath, name: "runtime_fixture.gd", checksums: [] }, [{ line: 14 }]);
      expect(sourceMap.toStaged).not.toHaveBeenCalled();
      await coordinator.stop(result.id);
    } finally {
      await rm(stagedRoot, { recursive: true, force: true });
    }
  });

  it("bounds the attach stage of the direct debug launch and closes a late adapter", async () => {
    vi.useFakeTimers(); let release!: () => void;
    const attaching = new Promise<void>(resolve => { release = resolve; });
    const dap = { status: { state: "disconnected" }, attach: vi.fn().mockReturnValue(attaching), setBreakpoints: vi.fn(), continue: vi.fn(), step: vi.fn(), stack: vi.fn(), inspect: vi.fn(), close: vi.fn() };
    const runner = { start: vi.fn().mockResolvedValue(processView()), stop: vi.fn().mockResolvedValue({ childId: "child", graceful: true, forced: false }), stopCurrent: vi.fn() };
    const coordinator = new RuntimeSessionCoordinator({ runner: runner as any, dapFactory: () => dap as any } as any);
    const launch = coordinator.debugLaunch(options, { host: "127.0.0.1", port: 6006, timeoutMs: 100 });
    const failure = expect(launch).rejects.toMatchObject({ code: "timeout" }); await vi.advanceTimersByTimeAsync(100); await failure;
    release(); await Promise.resolve(); expect(dap.close).toHaveBeenCalled(); expect(runner.stop).toHaveBeenCalledWith("child");
    vi.useRealTimers();
  });

  it("contains breakpoint files and delegates stopped operations to the active DAP client", async () => {
    const dap = { status: { state: "stopped", stoppedGeneration: 1 }, attach: vi.fn().mockResolvedValue({ state: "ready" }), setBreakpoints: vi.fn().mockResolvedValue({ breakpoints: [{ line: 2, verified: true }] }), continue: vi.fn().mockResolvedValue({}), step: vi.fn().mockResolvedValue({}), stack: vi.fn().mockResolvedValue({ threads: [], frames: [], truncated: false }), inspect: vi.fn().mockResolvedValue({ scopes: [], truncated: false }), close: vi.fn() };
    const runner = { start: vi.fn().mockResolvedValue(processView()), stop: vi.fn().mockResolvedValue({ childId: "child", graceful: true, forced: false }), stopCurrent: vi.fn() };
    const coordinator = new RuntimeSessionCoordinator({ runner: runner as any, dapFactory: () => dap as any, projectPath: process.cwd() } as any);
    const result = await coordinator.debugLaunch(options, { host: "127.0.0.1", port: 6006, timeoutMs: 1000 });
    await expect(coordinator.debugSetBreakpoints(result.id, "../escape.gd", [2])).rejects.toMatchObject({ code: "invalid_args" });
    await coordinator.debugContinue(result.id, { runtimeSessionId: result.id, stoppedGeneration: 1, id: 1 });
    expect(dap.continue).toHaveBeenCalledOnce(); await coordinator.stop(result.id);
  });

  it("normalizes breakpoint responses to bounded reviewed own-data fields", async () => {
    const hostile: any = { verified: true, line: 2, message: "ok", source: { name: "main.gd", path: "C:/secret/main.gd" }, extra: "drop" };
    Object.defineProperty(hostile, "accessor", { enumerable: true, get() { throw new Error("must not read"); } });
    const dap = { status: { state: "stopped", stoppedGeneration: 1 }, attach: vi.fn().mockResolvedValue({}), setBreakpoints: vi.fn().mockResolvedValue({ breakpoints: [hostile] }), continue: vi.fn(), step: vi.fn(), stack: vi.fn(), inspect: vi.fn(), close: vi.fn() };
    const runner = { start: vi.fn().mockResolvedValue(processView()), stop: vi.fn().mockResolvedValue({ childId: "child", graceful: true, forced: false }), stopCurrent: vi.fn() };
    const coordinator = new RuntimeSessionCoordinator({ runner: runner as any, dapFactory: () => dap as any, projectPath: resolve(process.cwd(), "..", "tests", "fixtures", "godot_project") } as any);
    const result = await coordinator.debugLaunch(options, { host: "127.0.0.1", port: 6006, timeoutMs: 1000 });
    const output: any = await coordinator.debugSetBreakpoints(result.id, "phase5/runtime_fixture.gd", [2]);
    expect(output.breakpoints).toEqual([{ verified: true, line: 2, message: "ok" }]);
    expect(output.breakpoints[0]).not.toHaveProperty("source"); expect(output.breakpoints[0]).not.toHaveProperty("extra");
    dap.setBreakpoints.mockResolvedValueOnce({ breakpoints: Array.from({ length: 501 }, () => ({ verified: true })) });
    await expect(coordinator.debugSetBreakpoints(result.id, "phase5/runtime_fixture.gd", [2])).rejects.toMatchObject({ code: "godot_error" });
    await coordinator.stop(result.id);
  });
  it("carries an explicit resolved runtime port and replacement environment through the integrated process launch", async () => {
    const localEnvironment = { HOME: "/isolated/home", GODOT_MCP_TOKEN: "mcp-token-012345678901234567890123456789", GODOT_MCP_PORT: "45670", GODOT_RUNTIME_PORT: "45671" };
    const managed = processView(); const prepared = { process: { ...options, env: localEnvironment, inheritEnv: false }, connect: vi.fn().mockResolvedValue({ attachment: { request: healthyBridge().request, close: vi.fn() }, root: "root", transport: "socket" }), close: vi.fn() };
    const runner = { start: vi.fn().mockResolvedValue(managed), stop: vi.fn().mockResolvedValue({ childId: "child", graceful: true, forced: false }), stopCurrent: vi.fn() };
    const coordinator = new RuntimeSessionCoordinator({ runner: runner as any });
    const session = await coordinator.integratedLaunch("normal", async () => prepared as any);
    expect(runner.start).toHaveBeenCalledWith(expect.objectContaining({ env: expect.objectContaining(localEnvironment), inheritEnv: false }));
    await coordinator.stop(session.id);
  });

  it("wires the resolved config runtime port through the service bootstrap and ProcessRunner despite a conflicting ambient port", async () => {
    const previous = process.env.GODOT_RUNTIME_PORT;
    process.env.GODOT_RUNTIME_PORT = "49999";
    try {
      const config = resolveConfig({ GODOT_MCP_TOKEN: "service-token-012345678901234567890123456789", GODOT_PATH: "/fake/godot", GODOT_PROJECT_PATH: "/fake/project", GODOT_MCP_PORT: "42000" }, process.cwd(), process.platform);
      const managed = processView();
      const runner = { start: vi.fn().mockResolvedValue(managed), stop: vi.fn().mockResolvedValue({ childId: "child", graceful: true, forced: false }), stopCurrent: vi.fn() };
      const root = await mkdtemp(join(tmpdir(), "robogodot-runtime-port-")); const sessionRoot = join(root, "a"); const configPath = join(sessionRoot, "bridge-config-v1.json"); await mkdir(sessionRoot, { recursive: true }); await writeFile(configPath, "{}");
      const bootstrap = { prepare: vi.fn().mockResolvedValue({ sessionId: "a".repeat(32), userRoot: root, sessionRoot, configPath, manifestVersion: 1, launcherResource: "res://launcher.gd", bridgeResource: "res://bridge.gd", args: ["--runtime-config", configPath] }), cleanup: vi.fn() };
      const bridgeClient = { prepare: vi.fn(), connect: vi.fn().mockResolvedValue("socket"), request: vi.fn().mockImplementation(async (_sessionId: string, method: string) => method === "runtime.health" ? healthResponse() : { nodes: [], truncated: { nodes: false, depth: false, bytes: false, children: false } }), close: vi.fn() };
      const service = createRuntimeService(config, {} as any, { environment: { GODOT_RUNTIME_PORT: String(config.runtimePort) }, runner: runner as any, bootstrap: bootstrap as any, runtimeClientFactory: () => bridgeClient as any });
      const session = await service.launch("normal", {});
      expect(config.runtimePort).toBe(42001);
      expect(bootstrap.prepare).toHaveBeenCalledWith(expect.objectContaining({ preferredPort: 42001 }));
      expect(runner.start).toHaveBeenCalledWith(expect.objectContaining({ args: ["--runtime-config", expect.not.stringContaining(configPath)], env: expect.objectContaining({ GODOT_RUNTIME_PORT: "42001" }), inheritEnv: false }));
      await service.stop(session.id);
      await rm(root, { recursive: true, force: true });
    } finally { if (previous === undefined) delete process.env.GODOT_RUNTIME_PORT; else process.env.GODOT_RUNTIME_PORT = previous; }
  });

  it("overlays the resolved runtime port over ambient environment without an injected replacement environment", async () => {
    const previous = process.env.GODOT_RUNTIME_PORT;
    process.env.GODOT_RUNTIME_PORT = "49999";
    try {
      const config = resolveConfig({ GODOT_MCP_TOKEN: "service-token-012345678901234567890123456789", GODOT_PATH: "/fake/godot", GODOT_PROJECT_PATH: "/fake/project", GODOT_MCP_PORT: "42000" }, process.cwd(), process.platform);
      const child = new EventEmitter() as EventEmitter & { pid: number; stdout: EventEmitter; stderr: EventEmitter; kill: ReturnType<typeof vi.fn>; exitCode: number | null; signalCode: NodeJS.Signals | null };
      child.pid = 7777; child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = vi.fn(() => { child.exitCode = 0; child.emit("exit", 0, "SIGTERM"); child.stdout.emit("close"); child.stderr.emit("close"); return true; }); child.exitCode = null; child.signalCode = null;
      const spawn = vi.fn(() => child);
      const runner = new ProcessRunner({ spawn: spawn as any, validate: vi.fn().mockResolvedValue(undefined), verifyTree: vi.fn().mockResolvedValue(undefined) });
      const root = await mkdtemp(join(tmpdir(), "robogodot-runtime-spawn-")); const sessionRoot = join(root, "b"); const configPath = join(sessionRoot, "bridge-config-v1.json"); await mkdir(sessionRoot, { recursive: true }); await writeFile(configPath, "{}");
      const bootstrap = { prepare: vi.fn().mockResolvedValue({ sessionId: "b".repeat(32), userRoot: root, sessionRoot, configPath, manifestVersion: 1, launcherResource: "res://launcher.gd", bridgeResource: "res://bridge.gd", args: ["--runtime-config", configPath] }), cleanup: vi.fn() };
      const bridgeClient = { prepare: vi.fn(), connect: vi.fn().mockResolvedValue("socket"), request: vi.fn().mockImplementation(async (_sessionId: string, method: string) => method === "runtime.health" ? healthResponse() : { nodes: [], truncated: { nodes: false, depth: false, bytes: false, children: false } }), close: vi.fn() };
      const service = createRuntimeService(config, {} as any, { runner, bootstrap: bootstrap as any, runtimeClientFactory: () => bridgeClient as any });
      const launching = service.launch("normal", {});
      await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());
      child.emit("spawn");
      const session = await launching;
      expect(spawn.mock.calls[0]![2].env.GODOT_RUNTIME_PORT).toBe("42001");
      expect(spawn.mock.calls[0]![2].env.GODOT_RUNTIME_PORT).not.toBe("49999");
      await service.stop(session.id); await rm(root, { recursive: true, force: true });
    } finally { if (previous === undefined) delete process.env.GODOT_RUNTIME_PORT; else process.env.GODOT_RUNTIME_PORT = previous; }
  });

  it("isolates the default production runtime environment from ambient credentials and ports", async () => {
    const previous = { HOME: process.env.HOME, GODOT_RUNTIME_PORT: process.env.GODOT_RUNTIME_PORT, GODOT_AMBIENT_SENTINEL: process.env.GODOT_AMBIENT_SENTINEL, SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK };
    const stage = await mkdtemp(join(tmpdir(), "robogodot-default-runtime-env-"));
    try {
      process.env.HOME = "/ambient-secret-home";
      process.env.GODOT_RUNTIME_PORT = "49999";
      process.env.GODOT_AMBIENT_SENTINEL = "ambient-godot-secret";
      process.env.SSH_AUTH_SOCK = "/ambient/ssh-agent";
      const config = resolveConfig({ GODOT_MCP_TOKEN: "service-token-012345678901234567890123456789", GODOT_PATH: "/fake/godot", GODOT_PROJECT_PATH: "/fake/project", GODOT_MCP_PORT: "42000" }, process.cwd(), process.platform);
      const runner = { start: vi.fn().mockResolvedValue(processView()), stop: vi.fn().mockResolvedValue({ childId: "child", graceful: true, forced: false }), stopCurrent: vi.fn() };
      const configPath = join(stage, "bridge-config-v1.json"); await writeFile(configPath, "{}");
      const bootstrap = { prepare: vi.fn().mockResolvedValue({ sessionId: "c".repeat(32), userRoot: stage, sessionRoot: stage, configPath, manifestVersion: 1, launcherResource: "res://launcher.gd", bridgeResource: "res://bridge.gd", args: ["--runtime-config", configPath] }), cleanup: vi.fn() };
      const client = { prepare: vi.fn(), connect: vi.fn().mockResolvedValue("socket"), request: vi.fn().mockImplementation(async (_sessionId: string, method: string) => method === "runtime.health" ? healthResponse() : { nodes: [], truncated: { nodes: false, depth: false, bytes: false, children: false } }), close: vi.fn() };
      const service = createRuntimeService(config, {} as any, { runner: runner as any, bootstrap: bootstrap as any, runtimeClientFactory: () => client as any });
      const session = await service.launch("normal", {});
      const launched = runner.start.mock.calls[0]![0] as any;
      expect(launched.inheritEnv).toBe(false);
      expect(launched.env.GODOT_RUNTIME_PORT).toBe(String(config.runtimePort));
      expect(launched.env.GODOT_RUNTIME_PORT).not.toBe("49999");
      expect(launched.env.GODOT_RUNTIME_TOKEN).toMatch(/^[a-f0-9]{64}$/);
      expect(launched.env.GODOT_AMBIENT_SENTINEL).toBeUndefined();
      expect(launched.env.SSH_AUTH_SOCK).toBeUndefined();
      expect(launched.env.HOME).not.toBe("/ambient-secret-home");
      expect(launched.env.HOME).not.toBe("/ambient-secret-home");
      expect(launched.env.XDG_CONFIG_HOME).not.toBe("/ambient-secret-home");
      expect(launched.env.XDG_CACHE_HOME).not.toBe("/ambient-secret-home");
      expect(launched.env.XDG_DATA_HOME).not.toBe("/ambient-secret-home");
      expect(launched.env.TMPDIR).not.toBe("/ambient-secret-home");
      for (const key of ["HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "TMPDIR"]) await expect(lstat(launched.env[key])).resolves.toMatchObject({ isDirectory: expect.any(Function) });
      await service.stop(session.id);
    } finally {
      for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
      await rm(stage, { recursive: true, force: true });
    }
  });

  it("cancels a pending integrated preparation without global stopCurrent or late cleanup of a replacement", async () => {
    let rejectPreparation!: (error: Error) => void;
    const preparation = new Promise<any>((_, reject) => { rejectPreparation = reject; });
    const token = "z".repeat(64); const close = vi.fn();
    const runner = { start: vi.fn().mockResolvedValue(processView()), stop: vi.fn().mockResolvedValue({ childId: "child", graceful: true, forced: false }), stopCurrent: vi.fn() };
    const coordinator = new RuntimeSessionCoordinator({ runner: runner as any, secret: () => token, sessionId: () => "1".repeat(32) });
    const launch = coordinator.integratedLaunch("normal", () => preparation);
    const stopping = coordinator.stop("1".repeat(32));
    await expect(coordinator.launch("normal", options)).rejects.toMatchObject({ code: "godot_error" });
    rejectPreparation(new Error(`late preparation failure ${token}`));
    await expect(launch).rejects.toThrow("late preparation failure");
    await expect(stopping).resolves.toMatchObject({ sessionId: "1".repeat(32) });
    expect(runner.stopCurrent).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    const next = await coordinator.launch("normal", options);
    await coordinator.stop(next.id);
  });

  it("waits for a pending prepared owner to settle before exact cleanup and blocks replacement", async () => {
    let resolvePreparation!: (value: any) => void;
    const preparation = new Promise<any>(resolve => { resolvePreparation = resolve; });
    const close = vi.fn().mockResolvedValue(undefined);
    const runner = { start: vi.fn().mockResolvedValue(processView()), stop: vi.fn().mockResolvedValue({ childId: "child", graceful: true, forced: false }), stopCurrent: vi.fn() };
    const coordinator = new RuntimeSessionCoordinator({ runner: runner as any, sessionId: () => "2".repeat(32) });
    const launch = coordinator.integratedLaunch("normal", () => preparation);
    const stopping = coordinator.stop("2".repeat(32));
    expect(close).not.toHaveBeenCalled();
    await expect(coordinator.launch("normal", options)).rejects.toMatchObject({ code: "godot_error" });
    resolvePreparation({ process: options, connect: vi.fn(), close });
    await expect(launch).rejects.toThrow(/cancelled/);
    await expect(stopping).resolves.toMatchObject({ sessionId: "2".repeat(32) });
    expect(close).toHaveBeenCalledOnce();
    expect(runner.start).not.toHaveBeenCalled();
    const next = await coordinator.launch("normal", options);
    await coordinator.stop(next.id);
  });

  it("owns one opaque immutable session and rejects concurrent and stale calls", async () => {
    let resolve!: (value: any) => void; const pending = new Promise<any>((yes) => { resolve = yes; });
    const runner = { start: vi.fn().mockReturnValue(pending), stop: vi.fn(), stopCurrent: vi.fn() };
    const coordinator = new RuntimeSessionCoordinator({ runner: runner as any });
    const launch = coordinator.launch("normal", options);
    expect(coordinator.state).toBe("starting");
    await expect(coordinator.launch("normal", options)).rejects.toMatchObject({ code: "godot_error" });
    resolve(processView()); const session = await launch;
    expect(session).toMatchObject({ id: expect.stringMatching(/^[a-f0-9]{32}$/), mode: "normal", state: "running", pid: 42 });
    expect(Object.isFrozen(session)).toBe(true); expect(session).not.toHaveProperty("secret");
    expect(runner.start.mock.calls[0]![0].env.GODOT_RUNTIME_TOKEN).toMatch(/^[a-f0-9]{64}$/);
    await expect(coordinator.output("0".repeat(32), 0, 100)).rejects.toMatchObject({ code: "invalid_args" });
  });

  it("attaches debug seams and stops them in attempt-all order while preserving first error", async () => {
    const order: string[] = []; const managed = processView();
    const runner = { start: vi.fn().mockResolvedValue(managed), stop: vi.fn().mockImplementation(async () => { order.push("process"); return { graceful: true, forced: false }; }), stopCurrent: vi.fn() };
    const coordinator = new RuntimeSessionCoordinator({ runner: runner as any }); const session = await coordinator.launch("debug", options);
    const bridge = { close: vi.fn().mockImplementation(async () => { order.push("bridge"); throw new Error("bridge failed"); }) };
    const dap = { close: vi.fn().mockImplementation(async () => { order.push("dap"); throw new Error("dap failed"); }) };
    expect(coordinator.attachBridge(session.id, bridge)).toMatchObject({ state: "running" });
    expect(coordinator.attachDap(session.id, dap)).toMatchObject({ state: "debug_ready" });
    await expect(coordinator.stop(session.id)).rejects.toThrow("dap failed");
    expect(order).toEqual(["process", "dap", "bridge"]); expect(coordinator.state).toBe("failed");
  });

  it("locks the first bridge and screenshot containment authority for the active session", async () => {
    const order: string[] = []; const runner = { start: vi.fn().mockResolvedValue(processView()), stop: vi.fn().mockImplementation(async () => { order.push("process"); return { childId: "child", alreadyStopped: false, graceful: true, forced: false }; }), stopCurrent: vi.fn() };
    const coordinator = new RuntimeSessionCoordinator({ runner: runner as any }); const session = await coordinator.launch("normal", options);
    const original = { request: vi.fn().mockResolvedValue({ nodes: [], truncated: { nodes: false, depth: false, bytes: false, children: false } }), close: vi.fn().mockImplementation(() => { order.push("original"); }) };
    const replacement = { request: vi.fn().mockResolvedValue({ nodes: [], truncated: { nodes: false, depth: false, bytes: false, children: false } }), close: vi.fn().mockImplementation(() => { order.push("replacement"); }) };
    coordinator.attachBridge(session.id, original, "C:/original-authority");
    expect(() => coordinator.attachBridge(session.id, replacement, "C:/replacement-authority")).toThrowError(expect.objectContaining({ code: "godot_error" }));
    await coordinator.sceneTree(session.id, 8); expect(original.request).toHaveBeenCalledOnce(); expect(replacement.request).not.toHaveBeenCalled();
    await coordinator.stop(session.id); expect(order).toEqual(["process", "original"]); expect(replacement.close).not.toHaveBeenCalled();
  });

  it("cleans a failed start without a global stopCurrent fallback and close handles a launch in progress", async () => {
    let reject!: (error: Error) => void; const starting = new Promise<any>((_, no) => { reject = no; });
    const runner = { start: vi.fn().mockReturnValue(starting), stop: vi.fn(), stopCurrent: vi.fn().mockResolvedValue(undefined) };
    const coordinator = new RuntimeSessionCoordinator({ runner: runner as any }); const launched = coordinator.launch("normal", options);
    const closing = coordinator.close(); reject(new Error("spawn failed"));
    await expect(launched).rejects.toThrow("spawn failed"); await closing;
    expect(runner.stopCurrent).not.toHaveBeenCalled(); expect(coordinator.state).toBe("idle");
  });

  it("retains final output and exit metadata after natural exit until explicit stop", async () => {
    const managed = processView(); managed.output.mockImplementation((since: number) => since === 0 ? { records: [{ cursor: 0, stream: "stdout", at: 100, text: "final partial", truncated: false }], next: 1, lost: 0, truncated: false } : { records: [], next: 1, lost: 0, truncated: false }); const runner = { start: vi.fn().mockResolvedValue(managed), stop: vi.fn().mockResolvedValue({ childId: "child", alreadyStopped: true, graceful: false, forced: false, exit: { code: 7, signal: null, at: 101 } }), stopCurrent: vi.fn() };
    const coordinator = new RuntimeSessionCoordinator({ runner: runner as any }); const session = await coordinator.launch("normal", options);
    Reflect.defineProperty(managed, "running", { value: false }); Reflect.defineProperty(managed, "exit", { value: { code: 7, signal: null, at: 101 } });
    await expect(coordinator.output(session.id, 0, 100)).resolves.toMatchObject({ running: false, exit: { code: 7 }, records: [{ cursor: 0, text: "final partial" }], next: 1 });
    await expect(coordinator.output(session.id, 1, 100)).resolves.toMatchObject({ running: false, records: [], next: 1 });
    await expect(coordinator.sceneTree(session.id, 8)).rejects.toMatchObject({ code: "invalid_args" });
    await coordinator.stop(session.id); await expect(coordinator.output(session.id, 0, 100)).rejects.toMatchObject({ code: "invalid_args" });
  });

  it("retains one idempotent terminal stop result and rejects unrelated stale IDs", async () => {
    const runner = { start: vi.fn().mockResolvedValue(processView()), stop: vi.fn().mockResolvedValue({ childId: "child", alreadyStopped: false, graceful: true, forced: false }), stopCurrent: vi.fn() };
    const coordinator = new RuntimeSessionCoordinator({ runner: runner as any }); const first = await coordinator.launch("normal", options);
    const stopped = await coordinator.stop(first.id); expect(await coordinator.stop(first.id)).toEqual(stopped); expect(runner.stop).toHaveBeenCalledOnce();
    await expect(coordinator.stop("f".repeat(32))).rejects.toMatchObject({ code: "invalid_args" });
    const second = await coordinator.launch("normal", options); await expect(coordinator.stop(first.id)).rejects.toMatchObject({ code: "invalid_args" }); await coordinator.stop(second.id);
  });

  it("retains natural exit until explicit stop then tears down once", async () => {
    vi.useFakeTimers(); const order: string[] = []; const managed = processView();
    const runner = { start: vi.fn().mockResolvedValue(managed), stop: vi.fn().mockImplementation(async () => { order.push("process"); return { childId: "child", alreadyStopped: true, graceful: false, forced: false, exit: { code: 7, signal: null, at: 101 } }; }), stopCurrent: vi.fn() };
    const coordinator = new RuntimeSessionCoordinator({ runner: runner as any, monitorMs: 10 }); const session = await coordinator.launch("debug", options);
    coordinator.attachBridge(session.id, { close: async () => { order.push("bridge"); } }); coordinator.attachDap(session.id, { close: async () => { order.push("dap"); } });
    Reflect.defineProperty(managed, "running", { value: false }); Reflect.defineProperty(managed, "exit", { value: { code: 7, signal: null, at: 101 } });
    await vi.advanceTimersByTimeAsync(10); await vi.waitFor(() => expect(order).toEqual(["dap", "bridge"])); const raced = coordinator.stop(session.id); await expect(raced).resolves.toMatchObject({ sessionId: session.id, exit: { code: 7 } });
    expect(order).toEqual(["dap", "bridge", "process"]); expect(await coordinator.stop(session.id)).toEqual(await raced); vi.useRealTimers();
  });

  it("cleans attached starting seams in order, aggregates cleanup errors, and retains unconfirmed ownership", async () => {
    let reject!: (error: Error) => void; const pending = new Promise<any>((_, no) => { reject = no; }); const order: string[] = [];
    const stop = vi.fn().mockImplementation(async (childId: string) => { expect(childId).toBe("child"); order.push("process"); throw new Error("owned"); });
    const runner = { start: vi.fn().mockImplementation((launchOptions: any) => { launchOptions.onOwner?.("child"); return pending; }), stop, stopCurrent: vi.fn() };
    const coordinator = new RuntimeSessionCoordinator({ runner: runner as any, sessionId: () => "a".repeat(32) }); const launched = coordinator.launch("debug", options);
    coordinator.attachBridge("a".repeat(32), { close: async () => { order.push("bridge"); throw new Error("bridge"); } }); coordinator.attachDap("a".repeat(32), { close: async () => { order.push("dap"); throw new Error("dap"); } });
    reject(new Error("launch")); const error = await launched.catch(value => value); expect(error).toBeInstanceOf(AggregateError); expect(error.errors[0].message).toBe("launch"); expect(order).toEqual(["process", "dap", "bridge"]);
    expect(stop).toHaveBeenCalledWith("child"); expect(runner.stopCurrent).not.toHaveBeenCalled(); expect(coordinator.state).toBe("failed"); await expect(coordinator.launch("normal", options)).rejects.toMatchObject({ code: "godot_error" });
  });

  it("retains every unconfirmed normal stop in failed state and retries the same exact child", async () => {
    const managed = processView(); const runner = { start: vi.fn().mockResolvedValue(managed), stop: vi.fn().mockRejectedValueOnce(new Error("denied")).mockResolvedValueOnce({ childId: "child", alreadyStopped: false, graceful: false, forced: true }), stopCurrent: vi.fn() };
    const coordinator = new RuntimeSessionCoordinator({ runner: runner as any }); const session = await coordinator.launch("normal", options);
    await expect(coordinator.stop(session.id)).rejects.toThrow("denied"); expect(coordinator.state).toBe("failed");
    await expect(coordinator.launch("normal", options)).rejects.toMatchObject({ code: "godot_error" });
    await expect(coordinator.stop(session.id)).resolves.toMatchObject({ sessionId: session.id, forced: true }); expect(runner.stop).toHaveBeenCalledTimes(2); expect(runner.stop.mock.calls.every(call => call[0] === "child")).toBe(true);
  });

  it("retains bridge and bootstrap ownership independently and retries exact failed cleanup", async () => {
    const bridgeClose = vi.fn().mockRejectedValueOnce(new Error("bridge busy")).mockResolvedValueOnce(undefined);
    const artifactClose = vi.fn().mockRejectedValueOnce(new Error("artifacts busy")).mockResolvedValueOnce(undefined);
    const runner = { start: vi.fn().mockResolvedValue(processView()), stop: vi.fn().mockResolvedValue({ childId: "child", alreadyStopped: false, graceful: true, forced: false }), stopCurrent: vi.fn() };
    const prepared = { process: options, connect: vi.fn().mockResolvedValue({ attachment: { request: vi.fn().mockImplementation(async (_sessionId: string, method: string) => method === "runtime.health" ? healthResponse() : { nodes: [], truncated: { nodes: false, depth: false, bytes: false, children: false } }), close: bridgeClose }, root: "root", transport: "file" }), close: artifactClose };
    const coordinator = new RuntimeSessionCoordinator({ runner: runner as any }); let id = "";
    await coordinator.integratedLaunch("normal", async sessionId => { id = sessionId; return prepared as any; });
    await expect(coordinator.stop(id)).rejects.toThrow("bridge busy"); expect(coordinator.state).toBe("failed");
    await expect(coordinator.launch("normal", options)).rejects.toMatchObject({ code: "godot_error" });
    await expect(coordinator.stop(id)).rejects.toThrow("artifacts busy");
    await expect(coordinator.stop(id)).resolves.toMatchObject({ sessionId: id });
    expect(bridgeClose).toHaveBeenCalledTimes(2); expect(artifactClose).toHaveBeenCalledTimes(2); expect(runner.stop).toHaveBeenCalledTimes(1);
  });

  it("does not retry an exact process stop when bridge cleanup fails and gates prepared cleanup", async () => {
    const bridgeClose = vi.fn().mockRejectedValueOnce(new Error("bridge busy")).mockResolvedValueOnce(undefined);
    const preparedClose = vi.fn().mockResolvedValue(undefined);
    const runner = { start: vi.fn().mockResolvedValue(processView()), stop: vi.fn().mockResolvedValue({ childId: "child", alreadyStopped: false, graceful: true, forced: false, exit: { code: 9, signal: null, at: 101 } }) };
    const prepared = { process: options, connect: vi.fn().mockResolvedValue({ attachment: { request: vi.fn().mockImplementation(async (_sessionId: string, method: string) => method === "runtime.health" ? healthResponse() : { nodes: [], truncated: { nodes: false, depth: false, bytes: false, children: false } }), close: bridgeClose }, root: "root", transport: "socket" }), close: preparedClose };
    const coordinator = new RuntimeSessionCoordinator({ runner: runner as any, sessionId: () => "m".repeat(32) });
    const session = await coordinator.integratedLaunch("normal", async () => prepared);

    await expect(coordinator.stop(session.id)).rejects.toThrow("bridge busy");
    expect(runner.stop).toHaveBeenCalledTimes(1);
    expect(bridgeClose).toHaveBeenCalledOnce();
    expect(preparedClose).not.toHaveBeenCalled();
    await expect(coordinator.stop(session.id)).resolves.toMatchObject({ sessionId: session.id, exit: { code: 9 } });
    expect(runner.stop).toHaveBeenCalledTimes(1);
    expect(bridgeClose).toHaveBeenCalledTimes(2);
    expect(preparedClose).toHaveBeenCalledOnce();
  });

  it("retains a prepared owner that fails after the exact process stop without retrying the process", async () => {
    const preparedClose = vi.fn().mockRejectedValueOnce(new Error("prepared busy")).mockResolvedValueOnce(undefined);
    const runner = { start: vi.fn().mockResolvedValue(processView()), stop: vi.fn().mockResolvedValue({ childId: "child", alreadyStopped: false, graceful: true, forced: false }) };
    const prepared = { process: options, connect: vi.fn().mockResolvedValue({ attachment: { request: vi.fn().mockImplementation(async (_sessionId: string, method: string) => method === "runtime.health" ? healthResponse() : { nodes: [], truncated: { nodes: false, depth: false, bytes: false, children: false } }), close: vi.fn() }, root: "root", transport: "socket" }), close: preparedClose };
    const coordinator = new RuntimeSessionCoordinator({ runner: runner as any, sessionId: () => "n".repeat(32) });
    const session = await coordinator.integratedLaunch("normal", async () => prepared);

    await expect(coordinator.stop(session.id)).rejects.toThrow("prepared busy");
    expect(runner.stop).toHaveBeenCalledTimes(1);
    await expect(coordinator.stop(session.id)).resolves.toMatchObject({ sessionId: session.id });
    expect(runner.stop).toHaveBeenCalledTimes(1);
    expect(preparedClose).toHaveBeenCalledTimes(2);
  });

  it("proves the process before closing the actual RuntimeBootstrap staging owner and retries the same stage", async () => {
    const userRoot = await realpath(await mkdtemp(`${tmpdir()}/robogodot-session-stage-`));
    const bootstrap = new RuntimeBootstrap({ call: vi.fn().mockImplementation(async (_method, params: any) => {
      const sessionRootPath = join(userRoot, ".mcp", params.sessionId);
      await mkdir(sessionRootPath, { recursive: true });
      return { userRoot, sessionRoot: await realpath(sessionRootPath), manifestVersion: 2, addonFingerprint: RUNTIME_ADDON_FINGERPRINT, capabilities: RUNTIME_CAPABILITIES, launcherPath: resolve("../addons/godot_control_mcp/runtime/runtime_launcher.gd"), bridgePath: resolve("../addons/godot_control_mcp/runtime/bridge_manifest.gd"), scene: "res://main.tscn" };
    }) });
    const managed = processView();
    const stop = vi.fn()
      .mockRejectedValueOnce(new Error("process tree proof unavailable"))
      .mockImplementationOnce(async () => { Reflect.defineProperty(managed, "running", { value: false }); return { childId: "child", alreadyStopped: false, graceful: false, forced: true }; });
    const runner = { start: vi.fn().mockResolvedValue(managed), stop, stopCurrent: vi.fn() };
    const client = { prepare: vi.fn(), connect: vi.fn().mockResolvedValue("socket"), request: vi.fn().mockImplementation(async (_sessionId: string, method: string) => method === "runtime.health" ? healthResponse() : { nodes: [], truncated: { nodes: false, depth: false, bytes: false, children: false } }), close: vi.fn() };
    const config = resolveConfig({ GODOT_PATH: "/fake/godot", GODOT_PROJECT_PATH: "/fake/project", GODOT_MCP_TOKEN: "service-token-012345678901234567890123456789", GODOT_MCP_PORT: "42000" }, process.cwd(), process.platform);
    const service = createRuntimeService(config, {} as any, { runner: runner as any, bootstrap, runtimeClientFactory: () => client as any });
    const session = await service.launch("normal", {});
    const sessionRoot = await realpath(join(userRoot, ".mcp", session.id));
    const cleanup = vi.spyOn(bootstrap, "cleanup");
    await expect(service.stop(session.id)).rejects.toThrow("process tree proof unavailable");
    await expect(readFile(`${sessionRoot}/bridge-config-v2.json`, "utf8")).resolves.toContain(session.id);
    expect(cleanup).not.toHaveBeenCalled();

    await expect(service.stop(session.id)).resolves.toMatchObject({ forced: true });
    expect(cleanup).toHaveBeenCalledOnce();
    await expect(readFile(`${sessionRoot}/bridge-config-v2.json`, "utf8")).rejects.toThrow();
    await rm(userRoot, { recursive: true, force: true });
  });

  it("retains actual RuntimeBootstrap staging when async connect fails before process proof, then closes it on retry", async () => {
    const userRoot = await realpath(await mkdtemp(`${tmpdir()}/robogodot-session-connect-stage-`));
    let preparedSessionId = "";
    const bootstrap = new RuntimeBootstrap({ call: vi.fn().mockImplementation(async (_method, params: any) => {
      preparedSessionId = params.sessionId;
      const sessionRootPath = join(userRoot, ".mcp", preparedSessionId);
      await mkdir(sessionRootPath, { recursive: true });
      return { userRoot, sessionRoot: await realpath(sessionRootPath), manifestVersion: 2, addonFingerprint: RUNTIME_ADDON_FINGERPRINT, capabilities: RUNTIME_CAPABILITIES, launcherPath: resolve("../addons/godot_control_mcp/runtime/runtime_launcher.gd"), bridgePath: resolve("../addons/godot_control_mcp/runtime/bridge_manifest.gd"), scene: "res://main.tscn" };
    }) });
    const managed = processView();
    const stop = vi.fn().mockRejectedValueOnce(new Error("connect cleanup proof unavailable")).mockResolvedValueOnce({ childId: "child", alreadyStopped: false, graceful: false, forced: true });
    const client = { prepare: vi.fn(), connect: vi.fn().mockRejectedValue(new Error("safe async connect failure")), request: vi.fn().mockImplementation(async (_sessionId: string, method: string) => method === "runtime.health" ? healthResponse() : { nodes: [], truncated: { nodes: false, depth: false, bytes: false, children: false } }), close: vi.fn() };
    const config = resolveConfig({ GODOT_PATH: "/fake/godot", GODOT_PROJECT_PATH: "/fake/project", GODOT_MCP_TOKEN: "service-token-012345678901234567890123456789", GODOT_MCP_PORT: "42000" }, process.cwd(), process.platform);
    const service = createRuntimeService(config, {} as any, { runner: { start: vi.fn().mockResolvedValue(managed), stop, stopCurrent: vi.fn() } as any, bootstrap, runtimeClientFactory: () => client as any });
    await expect(service.launch("normal", {})).rejects.toThrow("safe async connect failure");
    const sessionRoot = await realpath(join(userRoot, ".mcp", preparedSessionId));
    await expect(readFile(`${sessionRoot}/bridge-config-v2.json`, "utf8")).resolves.toContain(preparedSessionId);
    await expect(service.stop(preparedSessionId)).resolves.toMatchObject({ forced: true });
    await expect(readFile(`${sessionRoot}/bridge-config-v2.json`, "utf8")).rejects.toThrow();
    await rm(userRoot, { recursive: true, force: true });
  });

  it("retains the same staged owner when the real ProcessRunner rejects an unproven failed start", async () => {
    vi.useFakeTimers();
    const userRoot = await realpath(await mkdtemp(`${tmpdir()}/robogodot-session-start-stage-`));
    try {
      const sessionId = "f".repeat(32);
      const sessionRootPath = join(userRoot, ".mcp", sessionId);
      await mkdir(sessionRootPath, { recursive: true });
      const token = "t".repeat(64);
      const bootstrap = new RuntimeBootstrap({ call: vi.fn().mockResolvedValue({
        userRoot, sessionRoot: await realpath(sessionRootPath), manifestVersion: 1,
        launcherPath: resolve("../addons/godot_control_mcp/runtime/runtime_launcher.gd"),
        bridgePath: resolve("../addons/godot_control_mcp/runtime/bridge_manifest.gd"), scene: "res://main.tscn",
      }) });
      const config = await bootstrap.prepare({ sessionId, token, protocolVersion: 1, preferredPort: 9301, scene: "res://main.tscn" });
      const cleanup = vi.fn(async () => bootstrap.cleanup(config));
      const child = new EventEmitter() as EventEmitter & { pid: number; stdout: EventEmitter; stderr: EventEmitter; kill: ReturnType<typeof vi.fn>; exitCode: number | null; signalCode: NodeJS.Signals | null };
      child.pid = 7890; child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = vi.fn().mockReturnValue(true); child.exitCode = null; child.signalCode = null;
      const terminateTree = vi.fn()
        .mockRejectedValueOnce(new Error("startup tree proof unavailable"))
        .mockRejectedValueOnce(new Error("coordinator tree proof unavailable"))
        .mockImplementationOnce(async (exact: any) => { exact.exitCode = 137; exact.emit("exit", null, "SIGKILL"); exact.stdout.emit("close"); exact.stderr.emit("close"); });
      const spawn = vi.fn().mockReturnValue(child);
      const runner = new ProcessRunner({
        spawn, terminateTree, verifyTree: vi.fn().mockResolvedValue(undefined),
        validate: vi.fn().mockResolvedValue(undefined), platform: "linux",
      });
      const coordinator = new RuntimeSessionCoordinator({ runner, sessionId: () => sessionId, secret: () => token });
      const prepared = { process: { godotPath: "godot", projectPath: "game" }, connect: vi.fn(), close: cleanup };
      const launch = coordinator.integratedLaunch("normal", async () => prepared);
      await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());
      await vi.waitFor(() => expect(child.listenerCount("error")).toBeGreaterThan(0));
      child.emit("error", new Error("startup failed"));
      const failedLaunch = launch.catch(error => error);
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(failedLaunch).resolves.toMatchObject({ message: expect.stringMatching(/startup failed|tree proof/) });

      await expect(readFile(join(sessionRootPath, "bridge-config-v1.json"), "utf8")).resolves.toContain(sessionId);
      expect(cleanup).not.toHaveBeenCalled();
      expect(terminateTree).toHaveBeenCalledTimes(2);
      await expect(coordinator.launch("normal", { godotPath: "godot", projectPath: "game" })).rejects.toMatchObject({ code: "godot_error" });

      const stopping = coordinator.stop(sessionId);
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(stopping).resolves.toMatchObject({ sessionId });
      expect(terminateTree).toHaveBeenCalledTimes(3);
      expect(cleanup).toHaveBeenCalledOnce();
      await expect(readFile(join(sessionRootPath, "bridge-config-v1.json"), "utf8")).rejects.toThrow();
    } finally {
      await rm(userRoot, { recursive: true, force: true });
      vi.useRealTimers();
    }
  });

  it("redacts a token-bearing asynchronous runtime connect failure before serialization", async () => {
    const token = "runtime-connect-token-012345678901234567890123";
    const runner = { start: vi.fn().mockResolvedValue(processView()), stop: vi.fn().mockResolvedValue({ childId: "child", alreadyStopped: true, graceful: false, forced: false }), stopCurrent: vi.fn() };
    const prepared = { process: options, connect: vi.fn().mockRejectedValue(new Error(`safe connect failure: ${token}`)), close: vi.fn() };
    const coordinator = new RuntimeSessionCoordinator({ runner: runner as any, secret: () => token });
    const error = await coordinator.integratedLaunch("normal", async () => prepared as any).catch(value => value);
    const serialized = toToolError(error).content[0]!.text;
    expect(serialized).toContain("safe connect failure");
    expect(serialized).not.toContain(token);
  });

  it("retains unconfirmed ownership through close and permits later exact-session retry", async () => {
    const runner = { start: vi.fn().mockResolvedValue(processView()), stop: vi.fn().mockRejectedValueOnce(new Error("close denied")).mockResolvedValueOnce({ childId: "child", alreadyStopped: false, graceful: true, forced: false }), stopCurrent: vi.fn() };
    const coordinator = new RuntimeSessionCoordinator({ runner: runner as any }); const session = await coordinator.launch("normal", options);
    await expect(coordinator.close()).rejects.toThrow("close denied"); expect(coordinator.state).toBe("failed"); await expect(coordinator.stop(session.id)).resolves.toMatchObject({ graceful: true });
  });

  it("rejects every debug operation immediately after exact process exit before monitor polling", async () => {
    const managed = processView(); const dap = { status: { state: "stopped", stoppedGeneration: 1, capabilities: { supportsConfigurationDoneRequest: true } }, attach: vi.fn().mockResolvedValue({}), setBreakpoints: vi.fn(), continue: vi.fn(), step: vi.fn(), stack: vi.fn(), inspect: vi.fn(), close: vi.fn() };
    const runner = { start: vi.fn().mockResolvedValue(managed), stop: vi.fn().mockResolvedValue({ childId: "child", alreadyStopped: true, graceful: false, forced: false }), stopCurrent: vi.fn() };
    const coordinator = new RuntimeSessionCoordinator({ runner: runner as any, dapFactory: () => dap as any, projectPath: resolve("../tests/fixtures/godot_project"), monitorMs: 10_000 } as any); const session = await coordinator.debugLaunch(options, { host: "127.0.0.1", port: 6006, timeoutMs: 1000 });
    Reflect.defineProperty(managed, "running", { value: false }); const ref = { runtimeSessionId: session.id, stoppedGeneration: 1, id: 1 };
    for (const make of [() => coordinator.debugSetBreakpoints(session.id, "phase5/runtime_fixture.gd", [14]), () => coordinator.debugContinue(session.id, ref), () => coordinator.debugStep(session.id, ref, "over"), () => coordinator.debugStack(session.id), () => coordinator.debugInspect(session.id, ref)]) await expect(make()).rejects.toMatchObject({ code: "invalid_args" });
    expect(dap.setBreakpoints).not.toHaveBeenCalled(); expect(dap.continue).not.toHaveBeenCalled(); expect(dap.step).not.toHaveBeenCalled(); expect(dap.stack).not.toHaveBeenCalled(); expect(dap.inspect).not.toHaveBeenCalled(); await coordinator.stop(session.id);
  });

  it("cleans prepared artifacts after a settled start rejection with no published child owner", async () => {
    const close = vi.fn().mockResolvedValue(undefined);
    const runner = { start: vi.fn().mockRejectedValueOnce(new Error("validation rejected")).mockResolvedValue(processView()), stop: vi.fn().mockResolvedValue({ childId: "child", graceful: true, forced: false }), stopCurrent: vi.fn() };
    const prepared = { process: options, connect: vi.fn(), close };
    const coordinator = new RuntimeSessionCoordinator({ runner: runner as any, sessionId: () => "b".repeat(32) });

    await expect(coordinator.integratedLaunch("normal", async () => prepared)).rejects.toThrow("validation rejected");
    expect(close).toHaveBeenCalledOnce();
    expect(runner.stop).not.toHaveBeenCalled();
    expect(runner.stopCurrent).not.toHaveBeenCalled();
    expect(coordinator.state).toBe("idle");

    const next = await coordinator.launch("normal", options);
    await coordinator.stop(next.id);
  });

  it("clears late start rejection state after exact owner stop and prepared cleanup", async () => {
    vi.useFakeTimers();
    try {
      let rejectStart!: (error: Error) => void;
      const start = new Promise<any>((_, reject) => { rejectStart = reject; });
      const close = vi.fn().mockResolvedValue(undefined);
      const runner = {
        start: vi.fn().mockImplementationOnce((launchOptions: any) => { launchOptions.onOwner?.("late-child"); return start; }).mockResolvedValue(processView()),
        stop: vi.fn().mockResolvedValue({ childId: "late-child", alreadyStopped: false, graceful: false, forced: true }),
        stopCurrent: vi.fn(),
      };
      const prepared = { process: options, connect: vi.fn(), close };
      const coordinator = new RuntimeSessionCoordinator({ runner: runner as any, sessionId: () => "c".repeat(32) });
      const launch = coordinator.integratedLaunch("debug", async () => prepared, { host: "127.0.0.1", port: 6006, timeoutMs: 100 });

      await Promise.resolve(); await Promise.resolve();
      const failure = expect(launch).rejects.toMatchObject({ code: "timeout" });
      await vi.advanceTimersByTimeAsync(100);
      await failure;
      rejectStart(new Error("late start rejection"));
      await vi.runAllTimersAsync(); await Promise.resolve(); await Promise.resolve();

      expect(runner.stop).toHaveBeenCalledWith("late-child");
      expect(close).toHaveBeenCalledOnce();
      expect(coordinator.state).toBe("idle");
      const next = await coordinator.launch("normal", options);
      await coordinator.stop(next.id);
    } finally { vi.useRealTimers(); }
  });

  it("retains an early integrated cleanup owner when preparation rejects and retries failed cleanup", async () => {
    const close = vi.fn().mockRejectedValueOnce(new Error("cleanup busy")).mockResolvedValueOnce(undefined);
    const runner = { start: vi.fn(), stop: vi.fn(), stopCurrent: vi.fn() };
    const coordinator = new RuntimeSessionCoordinator({ runner: runner as any, sessionId: () => "d".repeat(32) });

    const launch = coordinator.integratedLaunch("normal", (async (_sessionId: string, _token: string, register: (owner: { close(): Promise<void> }) => void) => {
      register({ close });
      throw new Error("preparation failed after allocation");
    }) as any);
    await expect(launch).rejects.toThrow("preparation failed after allocation");
    expect(close).toHaveBeenCalledOnce();
    expect(coordinator.state).toBe("failed");
    await expect(coordinator.stop("d".repeat(32))).resolves.toMatchObject({ sessionId: "d".repeat(32) });
    expect(close).toHaveBeenCalledTimes(2);
    expect(coordinator.state).toBe("idle");
  });

  it("attempts environment cleanup after bootstrap cleanup fails and does not double-close an attached client", async () => {
    const root = await mkdtemp(join(tmpdir(), "robogodot-independent-artifact-cleanup-"));
    try {
      const sessionRoot = join(root, "session"); const configPath = join(sessionRoot, "bridge-config-v1.json");
      await mkdir(sessionRoot, { recursive: true }); await writeFile(configPath, "{}");
      const bootstrap = { prepare: vi.fn().mockResolvedValue({ sessionId: "e".repeat(32), userRoot: root, sessionRoot, configPath, manifestVersion: 1, launcherResource: "res://launcher.gd", bridgeResource: "res://bridge.gd", args: ["--runtime-config", configPath] }), cleanup: vi.fn().mockRejectedValueOnce(new Error("bootstrap busy")).mockResolvedValueOnce(undefined) };
      const client = { prepare: vi.fn(), connect: vi.fn().mockResolvedValue("socket"), request: vi.fn().mockImplementation(async (_sessionId: string, method: string) => method === "runtime.health" ? healthResponse() : { nodes: [], truncated: { nodes: false, depth: false, bytes: false, children: false } }), close: vi.fn().mockResolvedValue(undefined) };
      const managed = processView(); const runner = { start: vi.fn().mockResolvedValue(managed), stop: vi.fn().mockResolvedValue({ childId: "child", alreadyStopped: false, graceful: true, forced: false }), stopCurrent: vi.fn() };
      const config = resolveConfig({ GODOT_PATH: "/fake/godot", GODOT_PROJECT_PATH: "/fake/project", GODOT_MCP_TOKEN: "service-token-012345678901234567890123456789", GODOT_MCP_PORT: "42000" }, process.cwd(), process.platform);
      const service = createRuntimeService(config, {} as any, { runner: runner as any, bootstrap: bootstrap as any, runtimeClientFactory: () => client as any });
      const session = await service.launch("normal", {});
      const environmentRoot = resolve((runner.start.mock.calls[0]![0] as any).env.TMPDIR, "..");

      await expect(service.stop(session.id)).rejects.toThrow("bootstrap busy");
      await expect(lstat(environmentRoot)).rejects.toThrow();
      expect(client.close).toHaveBeenCalledOnce();
      await expect(service.stop(session.id)).resolves.toMatchObject({ sessionId: session.id });
      expect(client.close).toHaveBeenCalledOnce();
      expect(bootstrap.cleanup).toHaveBeenCalledTimes(2);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("retains runtime artifacts when the attached bridge close fails and cleans them after retry", async () => {
    const root = await mkdtemp(join(tmpdir(), "robogodot-attached-bridge-close-failure-"));
    try {
      const sessionRoot = join(root, "session"); const configPath = join(sessionRoot, "bridge-config-v1.json");
      await mkdir(sessionRoot, { recursive: true }); await writeFile(configPath, "{}");
      const bootstrap = { prepare: vi.fn().mockResolvedValue({ sessionId: "k".repeat(32), userRoot: root, sessionRoot, configPath, manifestVersion: 1, launcherResource: "res://launcher.gd", bridgeResource: "res://bridge.gd", args: ["--runtime-config", configPath] }), cleanup: vi.fn().mockResolvedValue(undefined) };
      const client = { prepare: vi.fn(), connect: vi.fn().mockResolvedValue("socket"), request: vi.fn().mockImplementation(async (_sessionId: string, method: string) => method === "runtime.health" ? healthResponse() : { nodes: [], truncated: { nodes: false, depth: false, bytes: false, children: false } }), close: vi.fn().mockRejectedValueOnce(new Error("attached bridge busy")).mockResolvedValueOnce(undefined) };
      const runner = { start: vi.fn().mockResolvedValue(processView()), stop: vi.fn().mockResolvedValue({ childId: "child", alreadyStopped: false, graceful: true, forced: false }), stopCurrent: vi.fn() };
      const config = resolveConfig({ GODOT_PATH: "/fake/godot", GODOT_PROJECT_PATH: "/fake/project", GODOT_MCP_TOKEN: "service-token-012345678901234567890123456789", GODOT_MCP_PORT: "42000" }, process.cwd(), process.platform);
      const service = createRuntimeService(config, {} as any, { runner: runner as any, bootstrap: bootstrap as any, runtimeClientFactory: () => client as any });
      const session = await service.launch("normal", {});
      const environmentRoot = resolve((runner.start.mock.calls[0]![0] as any).env.TMPDIR, "..");

      await expect(service.stop(session.id)).rejects.toThrow("attached bridge busy");
      await expect(lstat(environmentRoot)).resolves.toMatchObject({ isDirectory: expect.any(Function) });
      expect(bootstrap.cleanup).not.toHaveBeenCalled();
      await expect(service.stop(session.id)).resolves.toMatchObject({ sessionId: session.id });
      await expect(lstat(environmentRoot)).rejects.toThrow();
      expect(client.close).toHaveBeenCalledTimes(2);
      expect(bootstrap.cleanup).toHaveBeenCalledOnce();
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("closes the runtime client once when connection fails before a bridge attachment exists", async () => {
    const root = await mkdtemp(join(tmpdir(), "robogodot-pre-connect-client-close-"));
    try {
      const sessionRoot = join(root, "session"); const configPath = join(sessionRoot, "bridge-config-v1.json");
      await mkdir(sessionRoot, { recursive: true }); await writeFile(configPath, "{}");
      const bootstrap = { prepare: vi.fn().mockResolvedValue({ sessionId: "f".repeat(32), userRoot: root, sessionRoot, configPath, manifestVersion: 1, launcherResource: "res://launcher.gd", bridgeResource: "res://bridge.gd", args: ["--runtime-config", configPath] }), cleanup: vi.fn().mockResolvedValue(undefined) };
      const client = { prepare: vi.fn(), connect: vi.fn().mockRejectedValue(new Error("connect failed")), request: vi.fn().mockImplementation(async (_sessionId: string, method: string) => method === "runtime.health" ? healthResponse() : { nodes: [], truncated: { nodes: false, depth: false, bytes: false, children: false } }), close: vi.fn().mockResolvedValue(undefined) };
      const runner = { start: vi.fn().mockResolvedValue(processView()), stop: vi.fn().mockResolvedValue({ childId: "child", alreadyStopped: true, graceful: false, forced: false }), stopCurrent: vi.fn() };
      const config = resolveConfig({ GODOT_PATH: "/fake/godot", GODOT_PROJECT_PATH: "/fake/project", GODOT_MCP_TOKEN: "service-token-012345678901234567890123456789", GODOT_MCP_PORT: "42000" }, process.cwd(), process.platform);
      const service = createRuntimeService(config, {} as any, { runner: runner as any, bootstrap: bootstrap as any, runtimeClientFactory: () => client as any });

      await expect(service.launch("normal", {})).rejects.toThrow("connect failed");
      expect(client.close).toHaveBeenCalledOnce();
      expect(bootstrap.cleanup).toHaveBeenCalledOnce();
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("does not invoke global stopCurrent when close has no exact owned session", async () => {
    const runner = { start: vi.fn(), stop: vi.fn(), stopCurrent: vi.fn().mockResolvedValue(undefined) };
    const coordinator = new RuntimeSessionCoordinator({ runner: runner as any });

    await coordinator.close();

    expect(runner.stopCurrent).not.toHaveBeenCalled();
  });

  it("waits for late preparation cleanup and closes a registered owner exactly once when stop races its resolution", async () => {
    vi.useFakeTimers();
    try {
      let resolvePreparation!: (value: any) => void;
      const preparation = new Promise<any>(resolve => { resolvePreparation = resolve; });
      const close = vi.fn().mockResolvedValue(undefined);
      const prepared = { process: options, connect: vi.fn(), close };
      const runner = { start: vi.fn(), stop: vi.fn(), stopCurrent: vi.fn() };
      const coordinator = new RuntimeSessionCoordinator({ runner: runner as any, sessionId: () => "g".repeat(32) });
      const launch = coordinator.integratedLaunch("debug", async (_sessionId, _token, register) => {
        register(prepared);
        return preparation;
      }, { host: "127.0.0.1", port: 6006, timeoutMs: 100 });

      await vi.advanceTimersByTimeAsync(100);
      await expect(launch).rejects.toMatchObject({ code: "timeout" });
      const stopping = coordinator.stop("g".repeat(32));
      resolvePreparation(prepared);

      await expect(stopping).resolves.toMatchObject({ sessionId: "g".repeat(32) });
      expect(close).toHaveBeenCalledOnce();
      expect(coordinator.state).toBe("idle");
    } finally { vi.useRealTimers(); }
  });

  it("retains distinct early and returned prepared owners after a deadline and closes both once", async () => {
    vi.useFakeTimers();
    try {
      let release!: (value: any) => void;
      const delayed = new Promise<any>(resolve => { release = resolve; });
      const closeEarly = vi.fn().mockResolvedValue(undefined);
      const closeReturned = vi.fn().mockResolvedValue(undefined);
      const early = { close: closeEarly };
      const returned = { process: options, connect: vi.fn(), close: closeReturned };
      const runner = { start: vi.fn(), stop: vi.fn(), stopCurrent: vi.fn() };
      const sessionId = "o".repeat(32);
      const coordinator = new RuntimeSessionCoordinator({ runner: runner as any, sessionId: () => sessionId });
      const launch = coordinator.integratedLaunch("debug", async (_id, _token, register) => {
        register(early);
        return delayed;
      }, { host: "127.0.0.1", port: 6006, timeoutMs: 100 });

      await vi.advanceTimersByTimeAsync(100);
      await expect(launch).rejects.toMatchObject({ code: "timeout" });
      release(returned);
      await vi.runAllTimersAsync(); await Promise.resolve(); await Promise.resolve();

      expect(closeEarly).toHaveBeenCalledOnce();
      expect(closeReturned).toHaveBeenCalledOnce();
      expect(coordinator.state).toBe("idle");
    } finally { vi.useRealTimers(); }
  });

  it("reconciles only an expired canonical owner whose recorded process is proven dead", async () => {
    const userRoot = await realpath(await mkdtemp(join(tmpdir(), "robogodot-runtime-reconcile-")));
    const sessionId = "a".repeat(32); const sessionRoot = join(userRoot, ".mcp", sessionId); await mkdir(sessionRoot, { recursive: true });
    await writeFile(join(sessionRoot, ".owner.json"), JSON.stringify({ sessionId, pid: 987654, expiresAt: 900, startIdentity: { startedAt: 1 } }));
    const bootstrap = new RuntimeBootstrap({ call: vi.fn().mockResolvedValue({
      userRoot, sessionRoot: await realpath(sessionRoot), manifestVersion: 1,
      launcherPath: resolve("../addons/godot_control_mcp/runtime/runtime_launcher.gd"),
      bridgePath: resolve("../addons/godot_control_mcp/runtime/bridge_manifest.gd"), scene: "res://main.tscn",
    }) }, { now: () => 1000, isProcessAlive: vi.fn().mockResolvedValue(false) });
    const config = await bootstrap.prepare({ sessionId, token: "t".repeat(64), protocolVersion: 1, preferredPort: 9301, scene: "res://main.tscn" });
    await expect(readFile(config.configPath, "utf8")).resolves.toContain(sessionId);
    await expect(readFile(join(sessionRoot, ".owner.json"), "utf8")).rejects.toThrow();
    await bootstrap.cleanup(config);
    await rm(userRoot, { recursive: true, force: true });
  });

  it("retains an active or mismatched owner instead of reconciling it", async () => {
    const userRoot = await realpath(await mkdtemp(join(tmpdir(), "robogodot-runtime-owner-")));
    const sessionId = "b".repeat(32); const sessionRoot = join(userRoot, ".mcp", sessionId); await mkdir(sessionRoot, { recursive: true });
    const ownerPath = join(sessionRoot, ".owner.json"); await writeFile(ownerPath, JSON.stringify({ sessionId, pid: 987654, expiresAt: 900, startIdentity: "start" }));
    const bootstrap = new RuntimeBootstrap({ call: vi.fn().mockResolvedValue({
      userRoot, sessionRoot: await realpath(sessionRoot), manifestVersion: 1,
      launcherPath: resolve("../addons/godot_control_mcp/runtime/runtime_launcher.gd"),
      bridgePath: resolve("../addons/godot_control_mcp/runtime/bridge_manifest.gd"), scene: "res://main.tscn",
    }) }, { now: () => 1000, isProcessAlive: vi.fn().mockResolvedValue(true) });
    const config = await bootstrap.prepare({ sessionId, token: "t".repeat(64), protocolVersion: 1, preferredPort: 9302, scene: "res://main.tscn" });
    await expect(readFile(ownerPath, "utf8")).resolves.toContain(sessionId);
    await bootstrap.cleanup(config);
    await rm(userRoot, { recursive: true, force: true });
  });

  it("cancels bridge work before closing the bridge during session stop", async () => {
    let rejectRequest!: (error: Error) => void;
    const pendingRequest = new Promise<unknown>((_, reject) => { rejectRequest = reject; });
    const managed = processView();
    const order: string[] = [];
    const bridge = {
      request: vi.fn().mockReturnValue(pendingRequest),
      cancelPending: vi.fn().mockImplementation(() => { order.push("cancel"); rejectRequest(new Error("Runtime session stopping.")); }),
      close: vi.fn().mockImplementation(() => { order.push("close"); }),
    };
    const runner = { start: vi.fn().mockResolvedValue(managed), stop: vi.fn().mockResolvedValue({ childId: "child", graceful: true, forced: false }) };
    const coordinator = new RuntimeSessionCoordinator({ runner: runner as any, sessionId: () => "p".repeat(32) });
    const session = await coordinator.launch("normal", options);
    coordinator.attachBridge(session.id, bridge as any);
    const request = coordinator.waitPhysics(session.id, 1); void request.catch(() => undefined);
    await vi.waitFor(() => expect(bridge.request).toHaveBeenCalledOnce());
    await coordinator.stop(session.id);
    expect(order).toEqual(["cancel", "close"]);
    await expect(request).rejects.toThrow(/stopping|bridge/i);
  });

  it("closes attached bridge and DAP on natural child exit while retaining bounded diagnostics", async () => {
    const managed = processView();
    const bridgeClose = vi.fn().mockResolvedValue(undefined);
    const dapClose = vi.fn().mockResolvedValue(undefined);
    const runner = { start: vi.fn().mockResolvedValue(managed), stop: vi.fn().mockResolvedValue({ childId: "child", alreadyStopped: true, graceful: false, forced: false }) };
    const coordinator = new RuntimeSessionCoordinator({ runner: runner as any, monitorMs: 5, sessionId: () => "q".repeat(32) });
    const session = await coordinator.launch("normal", options);
    coordinator.attachBridge(session.id, { request: vi.fn(), close: bridgeClose } as any);
    coordinator.attachDap(session.id, { close: dapClose } as any);
    Reflect.defineProperty(managed, "running", { value: false });
    await vi.waitFor(() => expect(coordinator.state).toBe("failed"));
    await vi.waitFor(() => expect(bridgeClose).toHaveBeenCalledOnce());
    expect(dapClose).toHaveBeenCalledOnce();
    expect(coordinator.diagnostics(session.id, 0, 10).events).toEqual(expect.arrayContaining([expect.objectContaining({ component: "process", code: "natural_exit" })]));
    await coordinator.stop(session.id);
  });
});
