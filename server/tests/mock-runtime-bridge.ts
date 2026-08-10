import { readFile, readdir, unlink, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { createHmac, randomBytes } from "node:crypto";
import { encodeFrame, FrameDecoder, computeResponseProof } from "../src/runtime/bridge-protocol.js";
import { RUNTIME_ADDON_FINGERPRINT, RUNTIME_CAPABILITIES } from "../src/runtime/contract.js";

interface Options {
  sessionId: string;
  token: string;
  protocolVersion?: 1 | 2;
  hold?: boolean;
  sessionRoot?: string;
  forgedAck?: boolean;
  ackDelayMs?: number;
  readyDelayMs?: number;
  omitReady?: boolean;
  loseReadyAfterSend?: boolean;
  loseSocketAfterRequest?: boolean;
  health?: Record<string, any>;
  healthDelayMs?: number;
  responseDelayMs?: number;
  invalidResponseHmac?: boolean;
  missingResponseHmac?: boolean;
  duplicateResponse?: boolean;
  interruptFilePublicationMs?: number;
}

export class MockRuntimeBridge {
  port = 0;
  connections = 0;
  confirmations = 0;
  readinessWrites = 0;
  requests: Record<string, any>[] = [];
  ids: number[] = [];
  beforeResponse?: (request: Record<string, any>) => Record<string, any>[];
  private server?: Server;
  private sockets = new Set<Socket>();
  private timer?: NodeJS.Timeout;
  private socketLocked = false;
  private polling = false;

  private constructor(private options: Options) {}
  static async socket(options: Options) { const self = new MockRuntimeBridge(options); await self.listen(); return self; }
  static async file(options: Options) { const self = new MockRuntimeBridge(options); self.poll(); return self; }
  async close() { if (this.timer) clearInterval(this.timer); for (const s of this.sockets) s.destroy(); await new Promise<void>(r => this.server ? this.server.close(() => r()) : r()); }

  private async listen() {
    if (this.options.sessionRoot) this.poll();
    this.server = createServer(socket => {
      this.connections++;
      this.sockets.add(socket);
      const d = new FrameDecoder();
      let authenticated = false;
      let clientNonce = "";
      let serverNonce = "";
      const version = this.options.protocolVersion ?? 1;
      socket.on("data", chunk => {
        for (const frame of d.push(Buffer.from(chunk))) {
          const v = frame.parsed as Record<string, any>;
          if (!authenticated && v.type === "hello") {
            const expected = proof(this.options.token, "robogodot-client-v1", this.options.sessionId, version, v.clientNonce);
            if (v.version === version && v.sessionId === this.options.sessionId && v.clientProof === expected) {
              clientNonce = v.clientNonce;
              serverNonce = randomBytes(32).toString("hex");
              const serverProof = this.options.forgedAck ? "0".repeat(64) : proof(this.options.token, "robogodot-server-v1", this.options.sessionId, version, clientNonce, serverNonce);
              setTimeout(() => { if (!socket.destroyed) socket.write(encodeFrame({ type: "hello_ack", version, sessionId: this.options.sessionId, clientNonce, serverNonce, serverProof })); }, this.options.ackDelayMs ?? 0);
            } else socket.destroy();
            continue;
          }
          if (!authenticated && v.type === "hello_confirm") {
            if (v.clientNonce === clientNonce && v.serverNonce === serverNonce && v.confirmation === proof(this.options.token, "robogodot-confirm-v1", this.options.sessionId, version, clientNonce, serverNonce)) {
              this.confirmations++;
              if (!this.options.omitReady) setTimeout(() => {
                if (!socket.destroyed) {
                  authenticated = true;
                  this.readinessWrites++;
                  if (!this.options.loseReadyAfterSend) socket.write(encodeFrame({ type: "hello_ready", version, sessionId: this.options.sessionId, clientNonce, serverNonce, readyProof: proof(this.options.token, "robogodot-ready-v1", this.options.sessionId, version, clientNonce, serverNonce) }));
                }
              }, this.options.readyDelayMs ?? 0);
            } else socket.destroy();
            continue;
          }
          if (authenticated) {
            this.socketLocked = true;
            void this.respond(v, x => {
              if (this.options.loseSocketAfterRequest) { socket.destroy(); return; }
              socket.write(encodeFrame(x));
            });
          }
        }
      });
    });
    await new Promise<void>(r => this.server!.listen(0, "127.0.0.1", r));
    this.port = (this.server.address() as any).port;
  }

  private poll() {
    this.timer = setInterval(async () => {
      if (this.polling || this.socketLocked) return;
      this.polling = true;
      try {
        for (const name of await readdir(this.options.sessionRoot!)) if (/^req-\d+\.json$/.test(name)) {
          const path = `${this.options.sessionRoot}/${name}`;
          const v = JSON.parse(await readFile(path, "utf8"));
          await unlink(path);
          await this.respond(v, async x => {
            const path = `${this.options.sessionRoot}/resp-${v.id}.json`;
            const text = JSON.stringify(x);
            if (this.options.interruptFilePublicationMs && this.options.interruptFilePublicationMs > 0) {
              const split = Math.max(1, Math.floor(text.length / 2));
              await writeFile(path, text.slice(0, split));
              await new Promise(resolve => setTimeout(resolve, this.options.interruptFilePublicationMs));
            }
            await writeFile(path, text);
          });
        }
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      finally { this.polling = false; }
    }, 5);
  }

  private async respond(v: Record<string, any>, send: (value: object) => any) {
    const version = this.options.protocolVersion ?? 1;
    const requestLabel = version === 2 ? "robogodot-request-v2" : "robogodot-request-v1";
    const expected = proof(this.options.token, requestLabel, this.options.sessionId, version, String(v.id), v.method, v.requestNonce, v.paramsJson);
    if (v.token !== undefined || v.sessionId !== this.options.sessionId || v.version !== version || v.requestProof !== expected) return;
    this.requests.push(v); this.ids.push(v.id); if (this.options.hold) return;
    for (const extra of this.beforeResponse?.(v) ?? []) await send(extra);
    const responseDelay = v.method === "runtime.health" ? this.options.healthDelayMs : this.options.responseDelayMs;
    if (responseDelay) await new Promise(resolve => setTimeout(resolve, responseDelay));
    const data = v.method === "runtime.health" ? (this.options.health ?? defaultHealth()) : { ok: true };
    if (version === 2) {
      const responseNonce = randomBytes(32).toString("hex");
      const result = { status: "ok", data };
      const response: Record<string, any> = { type: "response", version, sessionId: this.options.sessionId, id: v.id, responseNonce, responseProof: computeResponseProof(this.options.token, this.options.sessionId, v.id, responseNonce, JSON.stringify(result)), result };
      if (this.options.missingResponseHmac) delete response.responseProof;
      else if (this.options.invalidResponseHmac) response.responseProof = "0".repeat(64);
      await send(response);
      if (this.options.duplicateResponse) await send(response);
    } else await send({ type: "response", version, sessionId: this.options.sessionId, id: v.id, result: data });
  }
}

function defaultHealth() {
  return {
    manifestVersion: 2,
    protocolVersion: 2,
    addonFingerprint: RUNTIME_ADDON_FINGERPRINT,
    engine: { major: 4, minor: 5, patch: 0, status: "stable" },
    capabilities: Object.fromEntries(RUNTIME_CAPABILITIES.map(capability => [capability, true])),
    physicsFrame: 1,
    renderFrame: 1,
  };
}

function proof(token: string, label: string, session: string, version: number, ...fields: string[]) { return createHmac("sha256", token).update([label, session, String(version), ...fields].join("\n")).digest("hex"); }
