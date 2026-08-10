import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { GodotMcpError } from "../errors.js";
import { registerTool, type ToolDefinition } from "../registry.js";
import type { RuntimeMode, RuntimeOutput, RuntimePhysicsProbe, RuntimeSessionSnapshot, RuntimeSnapshotNodeInput, RuntimeStopResult } from "../runtime/session.js";
import type { DiagnosticPage } from "../runtime/diagnostics.js";
import { validateHealthResponse, type RuntimeHealthResponse } from "../runtime/contract.js";

export interface RuntimeLaunchOptions { scene?: string; args?: string[] }
export interface RuntimeToolService {
  redactError?(error: unknown): unknown;
  launch(mode: RuntimeMode, options: RuntimeLaunchOptions): Promise<RuntimeSessionSnapshot>;
  stop(sessionId: string): Promise<RuntimeStopResult>;
  output(sessionId: string, since: number, limit: number): Promise<RuntimeOutput>;
  diagnostics(sessionId: string, since: number, limit: number): Promise<DiagnosticPage> | DiagnosticPage;
  healthCheck(sessionId: string): Promise<RuntimeHealthResponse>;
  sceneTree?(sessionId: string, maxDepth: number): Promise<unknown>;
  viewports?(sessionId: string): Promise<unknown>;
  getNode?(sessionId: string, path: string, properties: string[]): Promise<unknown>;
  snapshot?(sessionId: string, nodes: readonly RuntimeSnapshotNodeInput[]): Promise<unknown>;
  physicsProbe?(sessionId: string, probe: RuntimePhysicsProbe): Promise<unknown>;
  input?(sessionId: string, input: RuntimeInput): Promise<unknown>;
  inputObserve?(sessionId: string, input: RuntimeInput, waitPhysicsFrames: number, snapshotNodes: readonly RuntimeSnapshotNodeInput[]): Promise<unknown>;
  waitPhysics?(sessionId: string, frames: number): Promise<unknown>;
  screenshot?(sessionId: string, name?: string, viewportPath?: string, afterRenderFrames?: number): Promise<unknown>;
}
export type RuntimeInput = { kind: "action"; action: string; mode: "press" | "release" | "press_release"; holdMs?: number; holdPhysicsFrames?: number } | { kind: "key"; keycode: number; pressed: boolean; holdMs?: number; holdPhysicsFrames?: number } | { kind: "mouse_button"; button: number; pressed: boolean; holdMs?: number; holdPhysicsFrames?: number };

const utf8 = (maximum: number) => z.string().refine(value => Buffer.byteLength(value, "utf8") <= maximum, `Must be at most ${maximum} UTF-8 bytes.`);
const scene = utf8(4096).refine(value => value.startsWith("res://") && !value.slice(6).split("/").some(part => part === ".." || part === ""), "Must be a contained res:// path.");
const argument = utf8(1024);
const argumentsList = z.array(argument).max(32).refine(values => Buffer.byteLength(values.join(""), "utf8") <= 8192, "Arguments must total at most 8192 UTF-8 bytes.");
const sessionId = z.string().regex(/^[a-f0-9]{32}$/);
const runInput = z.object({ scene: scene.optional(), arguments: argumentsList.optional() }).strict();
const stopInput = z.object({ sessionId }).strict();
const outputInput = z.object({ sessionId, since: z.number().int().safe().min(0).default(0), limit: z.number().int().min(1).max(500).default(100) }).strict();
const exitSchema = z.object({ code: z.number().int().nullable(), signal: z.string().nullable(), at: z.number(), error: z.string().optional() }).strict();
const runOutput = z.object({ sessionId, mode: z.literal("normal"), pid: z.number().int().positive(), bridgeTransport: z.enum(["socket", "file"]).optional(), startedAt: z.number() }).strict();
const stopOutput = z.object({ sessionId, alreadyStopped: z.boolean(), graceful: z.boolean(), forced: z.boolean(), exit: exitSchema.optional() }).strict();
const recordSchema = z.object({ cursor: z.number().int().safe().min(0), stream: z.enum(["stdout", "stderr"]), at: z.number(), text: z.string(), truncated: z.boolean() }).strict();
const pageOutput = z.object({ sessionId, running: z.boolean(), exit: exitSchema.optional(), records: z.array(recordSchema), next: z.number().int().safe().min(0), lost: z.number().int().safe().min(0), truncated: z.boolean() }).strict();
const bridgeSessionId = utf8(128).min(1);
const diagnosticEventSchema = z.object({ cursor: z.number().int().safe().min(0), at: z.number(), severity: z.enum(["error", "warning", "info"]), component: z.enum(["bridge", "session", "transport", "process"]), operation: utf8(128).min(1), code: utf8(128).min(1), transport: z.enum(["socket", "file"]).optional(), requestId: z.number().int().safe().min(0).optional(), retryable: z.boolean().optional() }).strict();
const diagnosticsOutput = z.object({ events: z.array(diagnosticEventSchema).max(500), next: z.number().int().safe().min(0), lost: z.number().int().safe().min(0), truncated: z.boolean() }).strict();
const nodePath = utf8(1024).min(1);
const snapshotPath = nodePath.refine(value => value === "." || (!value.startsWith("/") && !value.includes("\\") && !value.includes(":") && value.split("/").every(part => part.length > 0 && part !== "." && part !== "..")), "Must be a relative descendant path.");
const propertyName = utf8(256).min(1);
const snapshotField = utf8(256).min(1);
const actionName = utf8(256).min(1);
const bridgeBase = { sessionId: bridgeSessionId };
const diagnosticsInput = z.object({ sessionId: bridgeSessionId, since: z.number().int().safe().min(0).default(0), limit: z.number().int().min(1).max(500).default(100) }).strict();
const sceneTreeInput = z.object({ ...bridgeBase, maxDepth: z.number().int().min(1).max(32).default(8) }).strict();
const nodeInput = z.object({ ...bridgeBase, path: nodePath, properties: z.array(propertyName).max(64).default([]) }).strict();
const snapshotInput = z.object({ ...bridgeBase, nodes: z.array(z.object({ path: snapshotPath, fields: z.array(snapshotField).max(16) }).strict()).max(16) }).strict();
const inputFields = { kind: z.enum(["action", "key", "mouse_button"]), action: actionName.optional(), mode: z.enum(["press", "release", "press_release"]).optional(), keycode: z.number().int().min(0).max(0x7fffffff).optional(), button: z.number().int().min(1).max(5).optional(), pressed: z.boolean().optional(), holdMs: z.number().int().min(0).max(2000).default(0), holdPhysicsFrames: z.number().int().min(0).max(240).optional() };
const validateInputShape = (value: any, context: z.RefinementCtx) => {
  const present = (key: string) => Object.prototype.hasOwnProperty.call(value, key);
  const exact = value.kind === "action" ? present("action") && present("mode") && !present("keycode") && !present("button") && !present("pressed") : value.kind === "key" ? present("keycode") && present("pressed") && !present("action") && !present("mode") && !present("button") : present("button") && present("pressed") && !present("action") && !present("mode") && !present("keycode");
  if (!exact) context.addIssue({ code: "custom", message: "Provide exactly one action, key, or mouse-button input." });
  if (value.holdMs > 0 && value.holdPhysicsFrames !== undefined) context.addIssue({ code: "custom", message: "Choose holdMs or holdPhysicsFrames, not both." });
};
const inputPayloadSchema = z.object(inputFields).strict().superRefine(validateInputShape);
const inputSchema = z.object({ ...bridgeBase, ...inputFields }).strict().superRefine(validateInputShape);
const inputObserveInput = z.object({ ...bridgeBase, input: inputPayloadSchema, waitPhysicsFrames: z.number().int().min(1).max(240).default(1), snapshotNodes: z.array(z.object({ path: snapshotPath, fields: z.array(snapshotField).max(16) }).strict()).max(16) }).strict();
const waitPhysicsInput = z.object({ ...bridgeBase, frames: z.number().int().min(1).max(240) }).strict();
const screenshotInput = z.object({ ...bridgeBase, name: utf8(256).regex(/^(?!.*\.\.)(?!.*[\\/])[^\\/]+\.png$/).optional(), viewportPath: snapshotPath.optional(), afterRenderFrames: z.number().int().min(0).max(3).default(1) }).strict();
const physicsVector3 = z.object({ type: z.literal("Vector3"), x: z.number().finite(), y: z.number().finite(), z: z.number().finite() }).strict();
const physicsTransform3d = z.object({ type: z.literal("Transform3D"), basis: z.object({ x: physicsVector3, y: physicsVector3, z: physicsVector3 }).strict(), origin: physicsVector3 }).strict();
const physicsCollisionMask = z.number().int().min(0).max(0xffffffff).default(0xffffffff);
const physicsProbeInput = z.object({ ...bridgeBase, type: z.enum(["ray", "overlap_box", "body_state"]), from: physicsVector3.optional(), to: physicsVector3.optional(), collision_mask: physicsCollisionMask.optional(), exclude: z.array(snapshotPath).max(32).optional(), transform: physicsTransform3d.optional(), half_extents: physicsVector3.optional(), path: snapshotPath.optional() }).strict();
const nodeRecord = z.object({ path: nodePath, name: utf8(256), type: utf8(256), depth: z.number().int().min(0).max(32) }).strict();
const truncationSchema = z.object({ nodes: z.boolean(), depth: z.boolean(), bytes: z.boolean(), children: z.boolean() }).strict();
const treeOutput = z.object({ sessionId: bridgeSessionId, nodes: z.array(nodeRecord).max(1000), truncated: truncationSchema }).strict();
const nodeOutput = z.object({ sessionId: bridgeSessionId, path: nodePath, type: utf8(256), properties: z.record(z.string(), z.json()), omittedProperties: z.array(propertyName).max(64) }).strict();
const snapshotVector3 = z.object({ type: z.literal("Vector3"), x: z.number().finite(), y: z.number().finite(), z: z.number().finite() }).strict();
const snapshotTransform3d = z.object({ type: z.literal("Transform3D"), basis: z.object({ x: snapshotVector3, y: snapshotVector3, z: snapshotVector3 }).strict(), origin: snapshotVector3 }).strict();
const snapshotValue = z.union([z.number().finite(), z.boolean(), z.null(), snapshotVector3, snapshotTransform3d]);
const snapshotOutput = z.object({ sessionId: bridgeSessionId, nodes: z.array(z.object({ path: snapshotPath, class: utf8(256).min(1), values: z.record(z.string(), snapshotValue) }).strict()).max(16), physicsFrame: z.number().int().nonnegative().safe(), renderFrame: z.number().int().nonnegative().safe() }).strict();
const inputReceiptOutput = z.object({ sessionId: bridgeSessionId, accepted: z.literal(true), inputSequence: z.number().int().safe().min(1), acceptedPhysicsFrame: z.number().int().safe().min(0), releasePhysicsFrame: z.number().int().safe().min(0).optional(), actionState: z.boolean() }).strict();
const inputOutput = inputReceiptOutput;
const waitPhysicsOutput = z.object({ sessionId: bridgeSessionId, waitedFrames: z.number().int().safe().min(1).max(240), physicsFrame: z.number().int().safe().min(0), renderFrame: z.number().int().safe().min(0) }).strict();
const inputObserveOutput = z.object({ sessionId: bridgeSessionId, receipt: inputReceiptOutput, before: snapshotOutput, after: snapshotOutput, waitedPhysicsFrames: z.number().int().safe().min(1).max(240) }).strict();
const viewportOutput = z.object({ path: snapshotPath, width: z.number().int().nonnegative(), height: z.number().int().nonnegative(), renderTargetEnabled: z.boolean(), activeCamera: snapshotPath.optional() }).strict();
const viewportsOutput = z.object({ sessionId: bridgeSessionId, viewports: z.array(viewportOutput).max(32) }).strict();
const screenshotOutput = z.object({ sessionId: bridgeSessionId, path: utf8(4096), absolutePath: utf8(4096), width: z.number().int().positive(), height: z.number().int().positive(), bytes: z.number().int().positive().max(16 * 1024 * 1024), renderFrame: z.number().int().nonnegative(), sha256: z.string().regex(/^[a-f0-9]{64}$/), format: z.literal("png"), viewportPath: snapshotPath, activeCamera: snapshotPath.optional() }).strict();
const physicsCollider = z.object({ collider_path: snapshotPath.optional(), collider_class: utf8(256).min(1), collider_instance_id: z.number().int().safe().positive() }).strict();
const physicsShape = z.object({ shape_type: utf8(256).min(1), disabled: z.boolean(), transform: physicsTransform3d.optional() }).strict();
const physicsProbeOutput = z.object({ sessionId: bridgeSessionId, hit: z.boolean().optional(), point: physicsVector3.optional(), normal: physicsVector3.optional(), collider_path: snapshotPath.optional(), collider_class: utf8(256).min(1).optional(), collider_instance_id: z.number().int().safe().positive().optional(), shape_index: z.number().int().safe().min(0).optional(), results: z.array(physicsCollider).max(32).optional(), collision_layer: z.number().int().safe().min(0).max(0xffffffff).optional(), collision_mask: z.number().int().safe().min(0).max(0xffffffff).optional(), shapes: z.array(physicsShape).max(32).optional() }).strict();
const healthCapabilities = z.object({ scene_tree: z.literal(true), get_node: z.literal(true), input: z.literal(true), input_observe: z.literal(true), wait_physics: z.literal(true), screenshot: z.literal(true), snapshot: z.literal(true), physics_probe: z.literal(true), viewports: z.literal(true) }).strict();
const healthOutput = z.object({ sessionId: bridgeSessionId, ready: z.literal(true), manifestVersion: z.literal(2), protocolVersion: z.literal(2), addonFingerprint: z.string().regex(/^[a-f0-9]{64}$/), engine: z.object({ major: z.number().int().nonnegative(), minor: z.number().int().nonnegative(), patch: z.number().int().nonnegative(), status: utf8(128).min(1) }).strict(), capabilities: healthCapabilities, physicsFrame: z.number().int().nonnegative().safe(), renderFrame: z.number().int().nonnegative().safe() }).strict();

const unavailable = (): never => { throw new GodotMcpError("not_connected", "The runtime process service is not configured.", "Configure Godot and the runtime session coordinator before using process tools."); };
export const disconnectedRuntime: RuntimeToolService = { launch: async () => unavailable(), stop: async () => unavailable(), output: async () => unavailable(), diagnostics: async () => unavailable(), healthCheck: async () => unavailable() };

export function registerRuntimeTools(server: McpServer, service: RuntimeToolService): void {
  const registerRuntimeTool = <Input extends Record<string, unknown>, Output extends Record<string, unknown>>(definition: ToolDefinition<Input, Output>) => registerTool(server, definition, service.redactError?.bind(service));
  registerRuntimeTool({ name: "godot_run_project", description: "Launch one managed Godot project runtime session.", inputSchema: runInput, outputSchema: runOutput,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    handler: async (input: { scene?: string; arguments?: string[] }) => {
      validateArguments(input.arguments);
      const value = await service.launch("normal", { ...(input.scene ? { scene: input.scene } : {}), ...(input.arguments ? { args: input.arguments } : {}) });
      return normalizeLaunch(value);
    } });
  registerRuntimeTool({ name: "godot_stop_project", description: "Stop the exact managed runtime session and all attached runtime channels.", inputSchema: stopInput, outputSchema: stopOutput,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true }, handler: async (input: { sessionId: string }) => normalizeStop(await service.stop(input.sessionId)) });
  registerRuntimeTool({ name: "godot_run_output", description: "Read a bounded cursor page of normalized managed-process output.", inputSchema: outputInput, outputSchema: pageOutput,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true }, handler: async (input: { sessionId: string; since: number; limit: number }) => normalizePage(await service.output(input.sessionId, input.since, input.limit)) });
  registerRuntimeTool({ name: "godot_runtime_status", description: "Verify the authenticated runtime contract, engine, capabilities, and shallow scene-tree probe.", inputSchema: stopInput, outputSchema: healthOutput,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }, handler: async (input: { sessionId: string }) => normalizeHealth(input.sessionId, await service.healthCheck(input.sessionId)) });
  registerRuntimeTool({ name: "godot_runtime_viewports", description: "Enumerate the launched scene root viewport and contained SubViewport render targets.", inputSchema: stopInput, outputSchema: viewportsOutput,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }, handler: async (input: { sessionId: string }) => normalizeViewports(await bridgeOperation(service, service.viewports)(input.sessionId)) });
  registerRuntimeTool({ name: "godot_runtime_scene_tree", description: "Read a bounded live runtime scene hierarchy.", inputSchema: sceneTreeInput, outputSchema: treeOutput,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }, handler: async (input: { sessionId: string; maxDepth: number }) => normalizeTree(await bridgeOperation(service, service.sceneTree)(input.sessionId, input.maxDepth)) });
  registerRuntimeTool({ name: "godot_runtime_get_node", description: "Read allowlisted properties from one live runtime node.", inputSchema: nodeInput, outputSchema: nodeOutput,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }, handler: async (input: { sessionId: string; path: string; properties: string[] }) => normalizeNode(await bridgeOperation(service, service.getNode)(input.sessionId, input.path, input.properties)) });
  registerRuntimeTool({ name: "godot_runtime_snapshot", description: "Read bounded typed built-in runtime observations without executing project code.", inputSchema: snapshotInput, outputSchema: snapshotOutput,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }, handler: async (input: { sessionId: string; nodes: RuntimeSnapshotNodeInput[] }) => normalizeSnapshot(await bridgeOperation(service, service.snapshot)(input.sessionId, input.nodes)) });
  registerRuntimeTool({ name: "godot_runtime_physics_probe", description: "Run one bounded collision ray, box-overlap, or collision-body-state probe on the next physics tick.", inputSchema: physicsProbeInput, outputSchema: physicsProbeOutput,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true }, handler: async (input: any) => normalizePhysicsProbe(await bridgeOperation(service, service.physicsProbe)(input.sessionId, validatePhysicsToolInput(input))) });
  registerRuntimeTool({ name: "godot_runtime_input", description: "Inject one bounded named action, key, or mouse-button operation with a deterministic physics-frame receipt.", inputSchema, outputSchema: inputOutput,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }, handler: async (value: any) => normalizeInput(await bridgeOperation(service, service.input)(value.sessionId, inputPayload(value))) });
  registerRuntimeTool({ name: "godot_runtime_input_observe", description: "Inject one bounded input and observe before/after runtime snapshots across a bounded physics-frame receipt.", inputSchema: inputObserveInput, outputSchema: inputObserveOutput,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }, handler: async (value: any) => normalizeInputObserve(await inputObserveOperation(service, value.sessionId, inputPayload(value.input), value.waitPhysicsFrames, value.snapshotNodes)) });
  registerRuntimeTool({ name: "godot_runtime_wait_physics", description: "Wait for a bounded number of Godot physics frames and return exact frame counters.", inputSchema: waitPhysicsInput, outputSchema: waitPhysicsOutput,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true }, handler: async (value: { sessionId: string; frames: number }) => normalizeWaitPhysics(await bridgeOperation(service, service.waitPhysics)(value.sessionId, value.frames)) });
  registerRuntimeTool({ name: "godot_runtime_screenshot", description: "Capture and verify one contained runtime viewport PNG.", inputSchema: screenshotInput, outputSchema: screenshotOutput,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }, handler: async (input: { sessionId: string; name?: string; viewportPath?: string; afterRenderFrames: number }) => normalizeScreenshot(await bridgeOperation(service, service.screenshot)(input.sessionId, input.name, input.viewportPath, input.afterRenderFrames)) });
  registerRuntimeTool({ name: "godot_runtime_events", description: "Read a bounded cursor page of safe runtime diagnostic events.", inputSchema: diagnosticsInput, outputSchema: diagnosticsOutput,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true }, handler: async (input: { sessionId: string; since: number; limit: number }) => normalizeDiagnostics(await service.diagnostics(input.sessionId, input.since, input.limit)) });
}

function own(value: unknown, key: string): unknown {
  if ((typeof value !== "object" && typeof value !== "function") || value === null) throw malformed();
  let descriptor: PropertyDescriptor | undefined; try { descriptor = Object.getOwnPropertyDescriptor(value, key); } catch { throw malformed(); }
  if (!descriptor || !("value" in descriptor)) throw malformed();
  return descriptor.value;
}
function parsed<T>(schema: z.ZodType<T>, value: unknown): T { const result = schema.safeParse(value); if (!result.success) throw malformed(); return result.data; }
function normalizeExit(value: unknown) { return parsed(exitSchema, { code: own(value, "code"), signal: own(value, "signal"), at: own(value, "at"), ...(Object.getOwnPropertyDescriptor(value as object, "error")?.value !== undefined ? { error: own(value, "error") } : {}) }); }
function normalizeLaunch(value: unknown) { const bridgeTransport = optionalOwn(value, "bridgeTransport"); return parsed(runOutput, { sessionId: own(value, "id"), mode: own(value, "mode"), pid: own(value, "pid"), ...(bridgeTransport === undefined ? {} : { bridgeTransport }), startedAt: own(value, "startedAt") }); }
function normalizeStop(value: unknown) { const exit = optionalOwn(value, "exit"); return parsed(stopOutput, { sessionId: own(value, "sessionId"), alreadyStopped: own(value, "alreadyStopped"), graceful: own(value, "graceful"), forced: own(value, "forced"), ...(exit === undefined ? {} : { exit: normalizeExit(exit) }) }); }
function normalizePage(value: unknown) { const records = own(value, "records"); if (!Array.isArray(records)) throw malformed(); const exit = optionalOwn(value, "exit"); return parsed(pageOutput, { sessionId: own(value, "sessionId"), running: own(value, "running"), ...(exit === undefined ? {} : { exit: normalizeExit(exit) }), records: records.map(item => parsed(recordSchema, { cursor: own(item, "cursor"), stream: own(item, "stream"), at: own(item, "at"), text: own(item, "text"), truncated: own(item, "truncated") })), next: own(value, "next"), lost: own(value, "lost"), truncated: own(value, "truncated") }); }
function normalizeDiagnostics(value: unknown) {
  const events = dataArray(own(value, "events"), 500).map(item => {
    const transport = optionalOwn(item, "transport");
    const requestId = optionalOwn(item, "requestId");
    const retryable = optionalOwn(item, "retryable");
    return parsed(diagnosticEventSchema, {
      cursor: own(item, "cursor"),
      at: own(item, "at"),
      severity: own(item, "severity"),
      component: own(item, "component"),
      operation: own(item, "operation"),
      code: own(item, "code"),
      ...(transport === undefined ? {} : { transport }),
      ...(requestId === undefined ? {} : { requestId }),
      ...(retryable === undefined ? {} : { retryable }),
    });
  });
  return parsed(diagnosticsOutput, { events, next: own(value, "next"), lost: own(value, "lost"), truncated: own(value, "truncated") });
}
function normalizeTree(value: unknown) { const nodes = dataArray(own(value, "nodes"), 1000); const truncation = own(value, "truncated"); return parsed(treeOutput, { sessionId: own(value, "sessionId"), nodes: nodes.map(item => ({ path: own(item, "path"), name: own(item, "name"), type: own(item, "type"), depth: own(item, "depth") })), truncated: { nodes: own(truncation, "nodes"), depth: own(truncation, "depth"), bytes: own(truncation, "bytes"), children: own(truncation, "children") } }); }
function normalizeViewports(value: unknown) { const viewports = dataArray(own(value, "viewports"), 32); return parsed(viewportsOutput, { sessionId: own(value, "sessionId"), viewports: viewports.map(item => { const activeCamera = optionalOwn(item, "activeCamera"); return { path: own(item, "path"), width: own(item, "width"), height: own(item, "height"), renderTargetEnabled: own(item, "renderTargetEnabled"), ...(activeCamera === undefined ? {} : { activeCamera }) }; }) }); }
function normalizeNode(value: unknown) { const properties = own(value, "properties"); const omitted = dataArray(own(value, "omittedProperties"), 64); return parsed(nodeOutput, { sessionId: own(value, "sessionId"), path: own(value, "path"), type: own(value, "type"), properties: copyJsonObject(properties, new Set(), 0), omittedProperties: omitted }); }
function normalizeSnapshot(value: unknown) { const nodes = dataArray(own(value, "nodes"), 16); return parsed(snapshotOutput, { sessionId: own(value, "sessionId"), nodes: nodes.map(item => ({ path: own(item, "path"), class: own(item, "class"), values: copyJsonObject(own(item, "values"), new Set(), 0) })), physicsFrame: own(value, "physicsFrame"), renderFrame: own(value, "renderFrame") }); }
function normalizePhysicsProbe(value: unknown): Record<string, unknown> {
  const hit = optionalOwn(value, "hit");
  if (hit !== undefined) {
    const point = optionalOwn(value, "point"); const normal = optionalOwn(value, "normal"); const colliderPath = optionalOwn(value, "collider_path"); const colliderClass = optionalOwn(value, "collider_class"); const colliderId = optionalOwn(value, "collider_instance_id"); const shapeIndex = optionalOwn(value, "shape_index");
    return parsed(physicsProbeOutput, { sessionId: own(value, "sessionId"), hit: own(value, "hit"), ...(point === undefined ? {} : { point: normalizePhysicsVector(point) }), ...(normal === undefined ? {} : { normal: normalizePhysicsVector(normal) }), ...(colliderPath === undefined ? {} : { collider_path: colliderPath }), ...(colliderClass === undefined ? {} : { collider_class: colliderClass }), ...(colliderId === undefined ? {} : { collider_instance_id: colliderId }), ...(shapeIndex === undefined ? {} : { shape_index: shapeIndex }) });
  }
  const results = optionalOwn(value, "results");
  if (results !== undefined) return parsed(physicsProbeOutput, { sessionId: own(value, "sessionId"), results: dataArray(results, 1000).slice(0, 32).map(normalizePhysicsCollider) });
  const shapes = dataArray(own(value, "shapes"), 1000).slice(0, 32).map(item => { const transform = optionalOwn(item, "transform"); return { shape_type: own(item, "shape_type"), disabled: own(item, "disabled"), ...(transform === undefined ? {} : { transform: normalizePhysicsTransform(transform) }) }; });
  return parsed(physicsProbeOutput, { sessionId: own(value, "sessionId"), collision_layer: own(value, "collision_layer"), collision_mask: own(value, "collision_mask"), shapes });
}
function normalizePhysicsVector(value: unknown) { if (!value || typeof value !== "object" || Array.isArray(value) || optionalOwn(value, "type") !== "Vector3") throw malformed(); return { type: "Vector3" as const, x: finiteNumber(value, "x"), y: finiteNumber(value, "y"), z: finiteNumber(value, "z") }; }
function normalizePhysicsTransform(value: unknown) { if (!value || typeof value !== "object" || Array.isArray(value) || optionalOwn(value, "type") !== "Transform3D") throw malformed(); const basis = own(value, "basis"); return { type: "Transform3D" as const, basis: { x: normalizePhysicsVector(own(basis, "x")), y: normalizePhysicsVector(own(basis, "y")), z: normalizePhysicsVector(own(basis, "z")) }, origin: normalizePhysicsVector(own(value, "origin")) }; }
function normalizePhysicsCollider(value: unknown) { const path = optionalOwn(value, "collider_path"); return { ...(path === undefined ? {} : { collider_path: path }), collider_class: own(value, "collider_class"), collider_instance_id: own(value, "collider_instance_id") }; }
function finiteNumber(value: unknown, key: string): number { const result = own(value, key); if (typeof result !== "number" || !Number.isFinite(result)) throw malformed(); return result; }
function validatePhysicsToolInput(value: any): RuntimePhysicsProbe {
  const probe = physicsPayload(value) as any;
  if (probe.type === "ray") {
    if (!probe.from || !probe.to || Math.hypot(probe.to.x - probe.from.x, probe.to.y - probe.from.y, probe.to.z - probe.from.z) > 10_000) throw new GodotMcpError("invalid_args", "Runtime physics probe request is invalid.", "Keep a ray within 10000 units.");
    if (probe.exclude && (!Array.isArray(probe.exclude) || probe.exclude.some((path: unknown) => typeof path !== "string" || !isPhysicsRelativePath(path)))) throw new GodotMcpError("invalid_args", "Runtime physics probe request is invalid.", "Pass only contained relative exclude paths.");
    return probe as RuntimePhysicsProbe;
  }
  if (probe.type === "overlap_box") {
    const half = probe.half_extents;
    if (!half || [half.x, half.y, half.z].some((component: unknown) => typeof component !== "number" || !Number.isFinite(component) || component < 0.01 || component > 1000)) throw new GodotMcpError("invalid_args", "Runtime physics probe request is invalid.", "Keep every overlap half extent between 0.01 and 1000.");
    return probe as RuntimePhysicsProbe;
  }
  if (probe.type === "body_state" && typeof probe.path === "string" && isPhysicsRelativePath(probe.path)) return probe as RuntimePhysicsProbe;
  throw new GodotMcpError("invalid_args", "Runtime physics probe request is invalid.", "Pass a ray, overlap_box, or body_state query.");
}
function isPhysicsRelativePath(value: string): boolean { return value.length > 0 && Buffer.byteLength(value, "utf8") <= 1024 && value !== "." ? !value.startsWith("/") && !value.includes("\\") && !value.includes(":") && value.split("/").every(part => part.length > 0 && part !== "." && part !== "..") : value === "."; }
function normalizeInput(value: unknown) {
  const releasePhysicsFrame = optionalOwn(value, "releasePhysicsFrame");
  return parsed(inputOutput, { sessionId: own(value, "sessionId"), accepted: own(value, "accepted"), inputSequence: own(value, "inputSequence"), acceptedPhysicsFrame: own(value, "acceptedPhysicsFrame"), ...(releasePhysicsFrame === undefined ? {} : { releasePhysicsFrame }), actionState: own(value, "actionState") });
}
function normalizeWaitPhysics(value: unknown) { return parsed(waitPhysicsOutput, { sessionId: own(value, "sessionId"), waitedFrames: own(value, "waitedFrames"), physicsFrame: own(value, "physicsFrame"), renderFrame: own(value, "renderFrame") }); }
function normalizeInputObserve(value: unknown) { return parsed(inputObserveOutput, { sessionId: own(value, "sessionId"), receipt: normalizeInput(own(value, "receipt")), before: normalizeSnapshot(own(value, "before")), after: normalizeSnapshot(own(value, "after")), waitedPhysicsFrames: own(value, "waitedPhysicsFrames") }); }
function normalizeHealth(sessionId: string, value: unknown) {
  const health = validateHealthResponse(value);
  return parsed(healthOutput, { sessionId, ready: true, ...health });
}
function normalizeScreenshot(value: unknown) { const activeCamera = optionalOwn(value, "activeCamera"); return parsed(screenshotOutput, { sessionId: own(value, "sessionId"), path: own(value, "path"), absolutePath: own(value, "absolutePath"), width: own(value, "width"), height: own(value, "height"), bytes: own(value, "bytes"), renderFrame: own(value, "renderFrame"), sha256: own(value, "sha256"), format: own(value, "format"), viewportPath: own(value, "viewportPath"), ...(activeCamera === undefined ? {} : { activeCamera }) }); }
function physicsPayload(value: any): RuntimePhysicsProbe { const { sessionId: _sessionId, ...probe } = value; return probe as RuntimePhysicsProbe; }
function optionalOwn(value: unknown, key: string): unknown { let descriptor: PropertyDescriptor | undefined; try { descriptor = (typeof value === "object" && value !== null) ? Object.getOwnPropertyDescriptor(value, key) : undefined; } catch { throw malformed(); } if (!descriptor) return undefined; if (!("value" in descriptor)) throw malformed(); return descriptor.value; }
function malformed() { return new GodotMcpError("godot_error", "Runtime service returned an invalid response.", "Check that the runtime coordinator and MCP server versions are compatible."); }
function bridgeOperation<T extends (...args: any[]) => Promise<unknown>>(owner: RuntimeToolService, operation: T | undefined): T { if (!operation) throw new GodotMcpError("not_connected", "The runtime bridge is not configured.", "Launch a runtime session with an attached bridge before using runtime bridge tools."); return operation.bind(owner) as T; }
async function inputObserveOperation(service: RuntimeToolService, sessionId: string, input: RuntimeInput, waitPhysicsFrames: number, snapshotNodes: readonly RuntimeSnapshotNodeInput[]): Promise<unknown> {
  if (service.inputObserve) return service.inputObserve(sessionId, input, waitPhysicsFrames, snapshotNodes);
  const before = await bridgeOperation(service, service.snapshot)(sessionId, snapshotNodes);
  const receipt = await bridgeOperation(service, service.input)(sessionId, input);
  const waited = await bridgeOperation(service, service.waitPhysics)(sessionId, waitPhysicsFrames);
  const after = await bridgeOperation(service, service.snapshot)(sessionId, snapshotNodes);
  return { sessionId, receipt, before, after, waitedPhysicsFrames: own(waited, "waitedFrames") };
}
function copyJsonObject(value: unknown, seen: Set<object>, depth: number): Record<string, z.infer<ReturnType<typeof z.json>>> { if (!value || typeof value !== "object") throw malformed(); let descriptors: PropertyDescriptorMap; try { if (Array.isArray(value)) throw malformed(); descriptors = Object.getOwnPropertyDescriptors(value); } catch { throw malformed(); } if (seen.has(value)) throw malformed(); seen.add(value); try { const output: Record<string, any> = Object.create(null); for (const [key, descriptor] of Object.entries(descriptors)) { if (descriptor.enumerable) { if (!("value" in descriptor)) throw malformed(); output[key] = copyJson(descriptor.value, seen, depth + 1); } } return output; } finally { seen.delete(value); } }
function copyJson(value: unknown, seen: Set<object>, depth: number): any { if (depth > 32) throw malformed(); if (value === null || typeof value === "boolean" || typeof value === "string") return value; if (typeof value === "number" && Number.isFinite(value)) return value; if (typeof value !== "object") throw malformed(); let array = false; try { array = Array.isArray(value); } catch { throw malformed(); } if (array) { if (seen.has(value)) throw malformed(); seen.add(value); try { return dataArray(value, 500).map(item => copyJson(item, seen, depth + 1)); } finally { seen.delete(value); } } return copyJsonObject(value, seen, depth); }
function dataArray(value: unknown, maximum: number): unknown[] { let descriptors: Record<string, PropertyDescriptor>; try { if (!Array.isArray(value)) throw malformed(); descriptors = Object.getOwnPropertyDescriptors(value) as Record<string, PropertyDescriptor>; } catch { throw malformed(); } const length = descriptors.length; if (!length || !("value" in length) || !Number.isInteger(length.value) || length.value < 0 || length.value > maximum) throw malformed(); const output: unknown[] = []; for (let index = 0; index < length.value; index++) { const descriptor = descriptors[String(index)]; if (!descriptor || !("value" in descriptor)) throw malformed(); output.push(descriptor.value); } return output; }

function validateArguments(values: string[] | undefined): void {
  if (values && Buffer.byteLength(values.join(""), "utf8") > 8192) throw new GodotMcpError("invalid_args", "Runtime arguments exceed 8192 total UTF-8 bytes.", "Reduce the number or size of runtime arguments.");
}
function inputPayload(value: any): RuntimeInput {
  const hold = value.holdMs === undefined ? {} : { holdMs: value.holdMs };
  const physics = value.holdPhysicsFrames === undefined ? {} : { holdPhysicsFrames: value.holdPhysicsFrames };
  if (value.kind === "action") return { kind: value.kind, action: value.action, mode: value.mode, ...hold, ...physics };
  if (value.kind === "key") return { kind: value.kind, keycode: value.keycode, pressed: value.pressed, ...hold, ...physics };
  return { kind: value.kind, button: value.button, pressed: value.pressed, ...hold, ...physics };
}
