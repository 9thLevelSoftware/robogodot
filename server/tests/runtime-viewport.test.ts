import { describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/server.js";
import { GodotMcpError } from "../src/errors.js";

const SESSION = "e".repeat(32);
const viewportList = {
  sessionId: SESSION,
  viewports: [
    { path: ".", width: 640, height: 360, renderTargetEnabled: true, activeCamera: "Camera3D" },
    { path: "SubViewport", width: 320, height: 180, renderTargetEnabled: true, activeCamera: "SubViewport/Camera3D" },
  ],
};
const screenshot = (viewportPath = "SubViewport", afterRenderFrames = 1) => ({
  sessionId: SESSION,
  path: "shots/frame.png",
  absolutePath: "/tmp/runtime/frame.png",
  width: viewportPath === "SubViewport" ? 320 : 640,
  height: viewportPath === "SubViewport" ? 180 : 360,
  bytes: 24,
  sha256: "a".repeat(64),
  format: "png" as const,
  viewportPath,
  activeCamera: viewportPath === "SubViewport" ? "SubViewport/Camera3D" : "Camera3D",
  afterRenderFrames,
  renderFrame: 100,
});

async function harness(runtime: any) {
  const server = createServer({ runtime });
  const client = new Client({ name: "runtime-viewport", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, close: async () => { await client.close(); await server.close(); } };
}

function base() {
  return { launch: vi.fn(), stop: vi.fn(), output: vi.fn(), diagnostics: vi.fn(), healthCheck: vi.fn() };
}

function errorPayload(result: any) {
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toBeUndefined();
  return JSON.parse(result.content[0].text);
}

describe("viewport-aware runtime tools", () => {
  it("enumerates the root viewport and a SubViewport with active camera paths", async () => {
    const runtime = { ...base(), viewports: vi.fn().mockResolvedValue(viewportList) };
    const h = await harness(runtime);
    try {
      const result = await h.client.callTool({ name: "godot_runtime_viewports", arguments: { sessionId: SESSION } });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toEqual(viewportList);
      expect(runtime.viewports).toHaveBeenCalledWith(SESSION);
    } finally { await h.close(); }
  });

  it("dispatches a screenshot for a specific viewport and preserves render-barrier parameters", async () => {
    const runtime = { ...base(), screenshot: vi.fn().mockImplementation(async (_session: string, _name: string, path: string, frames: number) => screenshot(path, frames)) };
    const h = await harness(runtime);
    try {
      for (const frames of [0, 1, 3]) {
        const result = await h.client.callTool({ name: "godot_runtime_screenshot", arguments: { sessionId: SESSION, name: `frame-${frames}.png`, viewportPath: "SubViewport", afterRenderFrames: frames } });
        expect(result.isError).not.toBe(true);
        expect(result.structuredContent).toMatchObject({ sessionId: SESSION, viewportPath: "SubViewport", width: 320, height: 180, activeCamera: "SubViewport/Camera3D" });
      }
      expect(runtime.screenshot).toHaveBeenNthCalledWith(1, SESSION, "frame-0.png", "SubViewport", 0);
      expect(runtime.screenshot).toHaveBeenNthCalledWith(2, SESSION, "frame-1.png", "SubViewport", 1);
      expect(runtime.screenshot).toHaveBeenNthCalledWith(3, SESSION, "frame-3.png", "SubViewport", 3);
    } finally { await h.close(); }
  });

  it("rejects invalid lexical viewport paths before dispatch", async () => {
    const runtime = { ...base(), screenshot: vi.fn() };
    const h = await harness(runtime);
    try {
      const result = await h.client.callTool({ name: "godot_runtime_screenshot", arguments: { sessionId: SESSION, viewportPath: "../outside" } });
      expect(result.isError).toBe(true);
      expect(runtime.screenshot).not.toHaveBeenCalled();
    } finally { await h.close(); }
  });

  it("maps a non-descendant viewport rejection to a safe structured error", async () => {
    const runtime = { ...base(), viewports: vi.fn(), screenshot: vi.fn().mockRejectedValue(new GodotMcpError("godot_error", "Runtime bridge operation failed.", "Retry with a contained viewport path.")) };
    const h = await harness(runtime);
    try {
      const result = await h.client.callTool({ name: "godot_runtime_screenshot", arguments: { sessionId: SESSION, viewportPath: "OtherViewport" } });
      expect(errorPayload(result)).toMatchObject({ code: "godot_error", message: "Runtime bridge operation failed." });
    } finally { await h.close(); }
  });

  it("accepts a camera path resolved relative to the launched scene root", async () => {
    const runtime = { ...base(), viewports: vi.fn().mockResolvedValue(viewportList), screenshot: vi.fn().mockResolvedValue(screenshot()) };
    const h = await harness(runtime);
    try {
      const viewports = await h.client.callTool({ name: "godot_runtime_viewports", arguments: { sessionId: SESSION } });
      const shot = await h.client.callTool({ name: "godot_runtime_screenshot", arguments: { sessionId: SESSION, viewportPath: "SubViewport", afterRenderFrames: 1 } });
      expect(viewports.structuredContent).toMatchObject({ viewports: [{ path: ".", activeCamera: "Camera3D" }, { path: "SubViewport", activeCamera: "SubViewport/Camera3D" }] });
      expect(shot.structuredContent).toMatchObject({ viewportPath: "SubViewport", activeCamera: "SubViewport/Camera3D" });
    } finally { await h.close(); }
  });
});
