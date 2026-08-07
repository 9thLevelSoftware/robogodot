import { spawn, type ChildProcess } from "node:child_process";
import { cp, mkdir, realpath, rm } from "node:fs/promises";
import { resolve, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { JsonRpcClient } from "../src/bridge/ws-client.js";
import { resolveConfig } from "../src/config.js";
import { createRuntimeService } from "../src/index.js";
import { createLogger } from "../src/logger.js";
import { createServer } from "../src/server.js";
import { terminateWindowsProcessTree } from "../src/lsp/host.js";
import { acquireWithCleanup, allocateLoopbackPort, createIsolatedGodotProject, runCleanupSteps, waitForPidExit, waitForProcessExit } from "./live-support.js";

interface LaunchResult { sessionId: string; mode: "normal"; pid: number; startedAt: number; bridgeTransport?: "socket" | "file" }
interface TreeNode { path: string; name: string; type: string; depth: number }
interface TreeResult { sessionId: string; nodes: TreeNode[]; truncated: { nodes: boolean; depth: boolean } }

const godotPath = process.env.GODOT_PATH;
const consumerProjectInput = process.env.GODOT_CONSUMER_PROJECT_PATH;
const consumerScene = process.env.GODOT_CONSUMER_SCENE;
const consumerExpectedRoot = process.env.GODOT_CONSUMER_EXPECT_ROOT ?? ".";
const consumerInputsPresent = [consumerProjectInput, consumerScene, process.env.GODOT_CONSUMER_EXPECT_ROOT].some(value => value !== undefined);
const consumerDescribe = godotPath && consumerInputsPresent ? describe : describe.skip;
const repository = resolve("..");
const token = "consumer-live-token-0123456789abcdef";
let projectPath: string | undefined;
let isolatedProjectPath: string | undefined;
let editor: ChildProcess | undefined;
let editorPort = 0;

consumerDescribe("consumer runtime scene-tree regression", () => {
  beforeAll(async () => {
    if (!consumerProjectInput || !consumerScene) throw new Error("GODOT_CONSUMER_PROJECT_PATH and GODOT_CONSUMER_SCENE must be set together.");
    if (!consumerScene.startsWith("res://") || consumerScene.includes("\\") || consumerScene.slice(6).split("/").some(part => part === "" || part === "." || part === "..")) throw new Error("GODOT_CONSUMER_SCENE must be a contained res:// path.");
    const sourceProject = resolve(consumerProjectInput);
    isolatedProjectPath = await createIsolatedGodotProject(sourceProject);
    projectPath = await realpath(isolatedProjectPath);
    await mkdir(join(projectPath, "addons"), { recursive: true });
    await cp(join(repository, "addons", "godot_control_mcp"), join(projectPath, "addons", "godot_control_mcp"), { recursive: true });
    editorPort = await allocateLoopbackPort();
    editor = spawn(godotPath!, ["--editor", "--headless", "--path", projectPath], { env: { ...process.env, GODOT_MCP_TOKEN: token, GODOT_MCP_PORT: String(editorPort) }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  }, 30_000);

  afterAll(async () => {
    let failure: unknown;
    await runCleanupSteps(failure, [
      async () => {
        if (!editor) return;
        if (process.platform === "win32" && editor.pid) await terminateWindowsProcessTree(editor.pid, 7_000).catch(() => editor!.kill("SIGTERM"));
        else if (editor.exitCode === null) editor.kill("SIGTERM");
        await waitForProcessExit(editor, 7_000);
        if (editor.pid) await waitForPidExit(editor.pid, 7_000);
      },
      async () => { if (isolatedProjectPath) await rm(isolatedProjectPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); },
    ]);
  });

  async function harness() {
    return acquireWithCleanup(async owner => {
      if (!projectPath) throw new Error("Consumer project was not prepared.");
      const runtimePort = await allocateLoopbackPort();
      const hadRuntime = Object.hasOwn(process.env, "GODOT_RUNTIME_PORT");
      const oldRuntime = process.env.GODOT_RUNTIME_PORT;
      owner.defer(async () => { hadRuntime ? process.env.GODOT_RUNTIME_PORT = oldRuntime! : delete process.env.GODOT_RUNTIME_PORT; });
      process.env.GODOT_RUNTIME_PORT = String(runtimePort);
      const bridge = new JsonRpcClient({ url: `ws://127.0.0.1:${editorPort}`, token, logger: createLogger("error"), heartbeatIntervalMs: 250, heartbeatTimeoutMs: 250 });
      owner.defer(async () => { await bridge.stop(); });
      bridge.start();
      await expect.poll(() => bridge.getStatus().state, { timeout: 20_000, interval: 50 }).toBe("connected");
      const config = resolveConfig({ ...process.env, GODOT_MCP_TOKEN: token, GODOT_PATH: godotPath, GODOT_PROJECT_PATH: projectPath, GODOT_MCP_PORT: String(editorPort), GODOT_RUNTIME_PORT: String(runtimePort) }, projectPath, process.platform);
      const runtime = createRuntimeService(config, bridge);
      owner.defer(() => runtime.close());
      const server = createServer({ bridge, runtime, debug: runtime });
      owner.defer(() => server.close());
      const client = new Client({ name: "runtime-consumer-live", version: "1" });
      owner.defer(() => client.close());
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      return { client, close: () => owner.close() };
    });
  }

  async function call<T>(client: Client, name: string, args: Record<string, unknown>): Promise<T> {
    const result = await client.callTool({ name, arguments: args });
    if (result.isError) {
      const first = Array.isArray(result.content) ? result.content[0] : undefined;
      const message = first && typeof first === "object" && "text" in first && typeof first.text === "string" ? first.text : JSON.stringify(result.structuredContent);
      throw new Error(message);
    }
    if (result.structuredContent === undefined) throw new Error(`MCP tool ${name} returned no structured content.`);
    return result.structuredContent as T;
  }

  test("launches the configured consumer scene through the public MCP path", async () => {
    const h = await harness();
    let sessionId: string | undefined;
    let pid: number | undefined;
    let primary: unknown;
    try {
      const launch = await call<LaunchResult>(h.client, "godot_run_project", { scene: consumerScene });
      sessionId = launch.sessionId;
      pid = launch.pid;
      expect(launch.mode).toBe("normal");
      expect(pid).toBeGreaterThan(0);
    } catch (error) {
      primary = error;
      throw error;
    } finally {
      await runCleanupSteps(primary, [
        async () => { if (sessionId) await call(h.client, "godot_stop_project", { sessionId }); },
        () => h.close(),
        async () => { if (pid) await waitForPidExit(pid, 7_000); },
      ]);
    }
  }, 45_000);

  test.fails("records the current invalid scene-tree response before accepting consumer evidence", async () => {
    const h = await harness();
    let sessionId: string | undefined;
    let pid: number | undefined;
    let primary: unknown;
    try {
      const launch = await call<LaunchResult>(h.client, "godot_run_project", { scene: consumerScene });
      sessionId = launch.sessionId;
      pid = launch.pid;
      let tree: TreeResult | undefined;
      let treeFailure: unknown;
      try {
        tree = await call<TreeResult>(h.client, "godot_runtime_scene_tree", { sessionId, maxDepth: 8 });
      } catch (error) {
        treeFailure = error;
      }
      if (treeFailure !== undefined) {
        expect(treeFailure).toBeInstanceOf(Error);
        expect((treeFailure as Error).message).toContain("Runtime bridge returned an invalid response");
        throw treeFailure;
      }
      expect(tree?.nodes.some(node => node.path === consumerExpectedRoot)).toBe(true);
    } catch (error) {
      primary = error;
      throw error;
    } finally {
      await runCleanupSteps(primary, [
        async () => { if (sessionId) await call(h.client, "godot_stop_project", { sessionId }); },
        () => h.close(),
        async () => { if (pid) await waitForPidExit(pid, 7_000); },
      ]);
    }
  }, 45_000);
  // Task 5 must convert this expected failure into a normal full-contract assertion.
});
