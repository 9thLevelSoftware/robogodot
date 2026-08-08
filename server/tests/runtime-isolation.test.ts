import { chmod, mkdtemp, mkdir, readFile, realpath, readdir, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it, vi, afterEach } from "vitest";
import { createRuntimeEnvironment } from "../src/index.js";
import { copyRuntimeProject, RuntimeSourceStageError, type RuntimeSourceCopyRequest } from "../src/runtime/source-copy.js";
import { createRuntimeProjectStage, RuntimeProjectStageCreationError, type RuntimeProjectStage } from "../src/runtime/staging.js";
import { SandboxedProcessRunner, runSandboxProbe } from "../src/runtime/sandbox.js";
import { RuntimeSessionCoordinator } from "../src/runtime/session.js";

const TOKEN = "isolation-test-token-012345678901234567890123456789";
const roots: string[] = [];

async function projectFixture() {
  const root = await mkdtemp(join(tmpdir(), "robogodot-task1d-project-"));
  roots.push(root);
  await writeFile(join(root, "project.godot"), "[application]\nconfig/name=\"Task 1D\"\n");
  await mkdir(join(root, "scripts"), { recursive: true });
  await writeFile(join(root, "scripts", "main.gd"), "extends Node\n");
  await mkdir(join(root, ".godot"));
  await writeFile(join(root, ".godot", "stale"), "volatile\n");
  return root;
}

async function copyRequest(sourceRoot: string, stageProjectRoot: string): Promise<RuntimeSourceCopyRequest> {
  const sourceProject = join(sourceRoot, "project.godot");
  const stageParent = join(stageProjectRoot, "..");
  const [source, project, parent, stage] = await Promise.all([
    stat(sourceRoot, { bigint: true }),
    stat(sourceProject, { bigint: true }),
    stat(stageParent, { bigint: true }),
    stat(stageProjectRoot, { bigint: true }),
  ]);
  return {
    sourceRoot,
    stageProjectRoot,
    sourceRootIdentity: { dev: source.dev, ino: source.ino },
    sourceProjectIdentity: { dev: project.dev, ino: project.ino },
    stageParentIdentity: { dev: parent.dev, ino: parent.ino },
    stageProjectIdentity: { dev: stage.dev, ino: stage.ino },
  };
}

afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

describe("macOS runtime project staging", () => {
  it("derives the isolated Godot user-data root from staged project.godot config/name", async () => {
    const projectRoot = await realpath(await mkdtemp(join(tmpdir(), "robogodot-config-name-project-dir-")));
    const transientUserRoot = await realpath(await mkdtemp(join(tmpdir(), "robogodot-transient-user-root-")));
    const sessionRoot = await realpath(await mkdtemp(join(tmpdir(), "robogodot-config-name-session-")));
    const stageParentRoot = await realpath(await mkdtemp(join(tmpdir(), "robogodot-config-name-stage-")));
    roots.push(projectRoot, transientUserRoot, sessionRoot, stageParentRoot);
    const configuredName = "Staged Config Name";
    await writeFile(join(projectRoot, "project.godot"), `[application]\nconfig/name="${configuredName}"\n`);
    const configPath = join(sessionRoot, "bridge-config-v1.json");
    await writeFile(configPath, "{}");
    let childPath: string | undefined;
    const capability = {
      createChildDirectory: vi.fn(async (name: string) => {
        childPath = await realpath(await mkdtemp(join(stageParentRoot, `${name}-`)));
        return childPath;
      }),
      removeChildDirectory: vi.fn(async (path: string) => { await rm(path, { recursive: true, force: false }); }),
    } as unknown as RuntimeProjectStage;
    const environment = await createRuntimeEnvironment(transientUserRoot, sessionRoot, configPath, 42001, undefined, projectRoot, "darwin", capability);
    const environmentRoot = environment.environmentRoot;
    try {
      expect(capability.createChildDirectory).toHaveBeenCalledOnce();
      expect(environment.userRoot).toBe(join(environmentRoot, "home", "Library", "Application Support", "Godot", "app_userdata", configuredName));
      expect(environment.userRoot).not.toMatch(new RegExp(`/app_userdata/${basename(transientUserRoot)}$`));
      expect(childPath).toBe(environmentRoot);
    } finally {
      await environment.cleanup();
    }
    expect(capability.removeChildDirectory).toHaveBeenCalledWith(environmentRoot);
    await expect(realpath(environmentRoot)).rejects.toThrow();
  });

  it("keeps the transient user-root basename outside staged production", async () => {
    const transientUserRoot = await realpath(await mkdtemp(join(tmpdir(), "robogodot-transient-user-root-")));
    const sessionRoot = await realpath(await mkdtemp(join(tmpdir(), "robogodot-config-name-fallback-session-")));
    roots.push(transientUserRoot, sessionRoot);
    const configPath = join(sessionRoot, "bridge-config-v1.json");
    await writeFile(configPath, "{}");
    const environment = await createRuntimeEnvironment(transientUserRoot, sessionRoot, configPath, 42001, undefined, "/fake/project", "darwin");
    try {
      expect(environment.userRoot).toMatch(new RegExp(`/app_userdata/${basename(transientUserRoot)}$`));
    } finally {
      await environment.cleanup();
    }
  });

  it("copies the complete project without symlinks and maps original paths to staged paths", async () => {
    const source = await projectFixture();
    const stage = await createRuntimeProjectStage(source, { platform: "darwin" });
    roots.push(stage.parentRoot);
    expect(stage.projectRoot).not.toBe(source);
    await expect(readFile(join(stage.projectRoot, "project.godot"), "utf8")).resolves.toContain("Task 1D");
    await expect(readFile(join(stage.projectRoot, "scripts", "main.gd"), "utf8")).resolves.toContain("extends Node");
    await expect(readFile(join(stage.projectRoot, ".godot", "stale"), "utf8")).rejects.toThrow();
    const stagedFile = stage.sourceMap.toStaged(join(stage.sourceMap.originalRoot, "scripts", "main.gd"));
    expect(stagedFile).toBe(join(stage.projectRoot, "scripts", "main.gd"));
    expect(stage.sourceMap.toOriginal(stagedFile)).toBe(join(stage.sourceMap.originalRoot, "scripts", "main.gd"));
    await stage.close();
  });

  it("rejects source symlinks before copying and leaves the target untouched", async () => {
    const source = await projectFixture();
    const outside = await mkdtemp(join(tmpdir(), "robogodot-task1d-outside-"));
    roots.push(outside);
    await writeFile(join(outside, "sentinel"), "preserve");
    await symlink(outside, join(source, "external"), "dir");
    await expect(createRuntimeProjectStage(source, { platform: "darwin" })).rejects.toThrow(/source staging failed/i);
    await expect(readFile(join(outside, "sentinel"), "utf8")).resolves.toBe("preserve");
  });

  it("rejects a final source-file symlink and an ancestor source-directory symlink", async () => {
    const outside = await mkdtemp(join(tmpdir(), "robogodot-task1d-symlink-outside-"));
    roots.push(outside);
    await writeFile(join(outside, "linked.gd"), "extends Node\n");
    for (const kind of ["final", "ancestor"] as const) {
      const source = await projectFixture();
      if (kind === "final") {
        await symlink(join(outside, "linked.gd"), join(source, "scripts", "linked.gd"), "file");
      } else {
        await symlink(outside, join(source, "scripts", "linked"), "dir");
      }
      await expect(createRuntimeProjectStage(source, { platform: "darwin" })).rejects.toThrow(/source staging failed/i);
    }
  });

  it("fails closed with one typed error and no pathname-copy fallback when the helper is unavailable or untrusted", async () => {
    const source = await projectFixture();
    const parent = await realpath(await mkdtemp(join(tmpdir(), "robogodot-task1d-copy-stage-")));
    roots.push(parent);
    const destination = join(parent, "project");
    await mkdir(destination, { mode: 0o700 });
    const request = await copyRequest(source, destination);
    await expect(copyRuntimeProject(request, { platform: "darwin", helperPath: join(parent, "missing-helper") })).rejects.toBeInstanceOf(RuntimeSourceStageError);
    await expect(readdir(destination)).resolves.toEqual([]);

    const helper = join(parent, "helper");
    const untrusted = join(parent, "helper-link");
    await writeFile(helper, "not a native helper");
    await chmod(helper, 0o755);
    await symlink(helper, untrusted);
    await expect(copyRuntimeProject(request, { platform: "darwin", helperPath: untrusted })).rejects.toBeInstanceOf(RuntimeSourceStageError);
    await expect(readdir(destination)).resolves.toEqual([]);
  });

  it("rejects stage close before touching the project while any child directory remains", async () => {
    const source = await projectFixture();
    const stage = await createRuntimeProjectStage(source, { platform: "darwin" });
    roots.push(stage.parentRoot);
    const child = await stage.createChildDirectory("environment");

    await expect(stage.close()).rejects.toThrow(/children|parent.*empty/i);
    await expect(readFile(join(stage.projectRoot, "project.godot"), "utf8")).resolves.toContain("Task 1D");
    await expect(realpath(child)).resolves.toBe(child);
    await stage.removeChildDirectory(child);
    await stage.close();
  });

  it("does not touch a recreated path after its capability has successfully retired it", async () => {
    const source = await projectFixture();
    const stage = await createRuntimeProjectStage(source, { platform: "darwin" });
    roots.push(stage.parentRoot);
    const child = await stage.createChildDirectory("environment");
    await stage.removeChildDirectory(child);
    await mkdir(child, { mode: 0o700 });
    await writeFile(join(child, "must-survive"), "recreated");

    await expect(stage.removeChildDirectory(child)).resolves.toBeUndefined();
    await expect(readFile(join(child, "must-survive"), "utf8")).resolves.toBe("recreated");
    await rm(child, { recursive: true, force: false });
    await stage.close();
  });

  it("retains stage ownership when the parent cleanup is blocked and retries safely", async () => {
    const source = await projectFixture();
    const stage = await createRuntimeProjectStage(source, { platform: "darwin" });
    roots.push(stage.parentRoot);
    const blocker = join(stage.parentRoot, "unrelated-entry");
    await writeFile(blocker, "keep until retry");

    await expect(stage.close()).rejects.toThrow(/parent|empty|cleanup/i);
    await expect(readFile(blocker, "utf8")).resolves.toBe("keep until retry");
    await rm(blocker, { force: false });
    await expect(stage.close()).resolves.toBeUndefined();
    await expect(realpath(stage.parentRoot)).rejects.toThrow();
  });

  it("retains the quarantined project after a symlink validation failure and retries cleanup at that path", async () => {
    const source = await projectFixture();
    const outside = await mkdtemp(join(tmpdir(), "robogodot-stage-quarantine-outside-"));
    roots.push(outside);
    await writeFile(join(outside, "must-survive"), "outside");
    const stage = await createRuntimeProjectStage(source, { platform: "darwin" });
    roots.push(stage.parentRoot);
    await symlink(outside, join(stage.projectRoot, "escape"), "dir");

    await expect(stage.close()).rejects.toThrow(/symlink|tree|cleanup/i);
    const entries = await readdir(stage.parentRoot);
    const quarantineName = entries.find(name => name.startsWith(".project-quarantine-"));
    expect(quarantineName).toBeDefined();
    const quarantineRoot = join(stage.parentRoot, quarantineName!);
    await rm(join(quarantineRoot, "escape"), { force: false });

    await expect(stage.close()).resolves.toBeUndefined();
    await expect(readFile(join(outside, "must-survive"), "utf8")).resolves.toBe("outside");
    await expect(realpath(stage.parentRoot)).rejects.toThrow();
  });

  it("preserves a replacement parent when partial-stage cleanup loses the bound identity", async () => {
    const source = await projectFixture();
    let originalParent: string | undefined;
    let displacedParent: string | undefined;
    let replacementParent: string | undefined;
    const copy = vi.fn(async (request: any) => {
      const parent = join(request.stageProjectRoot, "..");
      originalParent = parent;
      displacedParent = `${parent}.displaced`;
      replacementParent = await mkdtemp(join(tmpdir(), "robogodot-stage-replacement-"));
      roots.push(replacementParent);
      await writeFile(join(replacementParent, "must-survive"), "replacement");
      await rename(parent, displacedParent);
      await symlink(replacementParent, parent);
      roots.push(originalParent!, displacedParent!);
      throw new Error("injected copy failure");
    });

    const failure = await createRuntimeProjectStage(source, { platform: "darwin", copy } as any).catch(error => error);
    expect(failure).toBeInstanceOf(AggregateError);
    expect(copy).toHaveBeenCalledOnce();
    await expect(readFile(join(replacementParent!, "must-survive"), "utf8")).resolves.toBe("replacement");
    await rm(originalParent!, { force: false });
    await rm(displacedParent!, { recursive: true, force: false });
  });

  it("retains a typed partial-stage cleanup owner after an injected symlink failure and retries the quarantine safely", async () => {
    const source = await projectFixture();
    const outside = await mkdtemp(join(tmpdir(), "robogodot-partial-stage-outside-"));
    roots.push(outside);
    await writeFile(join(outside, "sentinel"), "preserve");
    const copy = vi.fn(async (request: RuntimeSourceCopyRequest) => {
      await symlink(outside, join(request.stageProjectRoot, "escape"), "dir");
      throw new Error("injected copy failure");
    });

    const failure = await createRuntimeProjectStage(source, { platform: "darwin", copy }).catch(error => error);
    expect(failure).toBeInstanceOf(RuntimeProjectStageCreationError);
    const owner = (failure as RuntimeProjectStageCreationError).partialCleanup;
    expect(owner).toBeDefined();
    expect(owner!.currentPath).toMatch(/\.partial-quarantine-/);
    roots.push(owner!.currentPath);
    await expect(readFile(join(outside, "sentinel"), "utf8")).resolves.toBe("preserve");

    await rm(join(owner!.currentPath, "project", "escape"), { force: false });
    await expect(owner!.close()).resolves.toBeUndefined();
    await expect(realpath(owner!.currentPath)).rejects.toThrow();
    await expect(readFile(join(outside, "sentinel"), "utf8")).resolves.toBe("preserve");
  });
});

describe("sandbox policy adapter", () => {
  it("keeps the exact literal root-directory read capability required by macOS sandbox startup", async () => {
    await expect(readFile(new URL("../assets/runtime-sandbox.sb", import.meta.url), "utf8")).resolves.toContain('(allow file-read* (literal "/"))');
  });

  it("allows only the exact observed macOS GUI bootstrap compatibility rules", async () => {
    const profile = await readFile(new URL("../assets/runtime-sandbox.sb", import.meta.url), "utf8");
    const lines = profile.split(/\r?\n/);
    const rules = (prefix: string) => lines.filter(line => line.startsWith(prefix));
    const sorted = (values: string[]) => [...values].sort();

    expect(rules("(allow file-read-metadata ")).toEqual([
      '(allow file-read-metadata (subpath "/System"))',
      '(allow file-read-metadata (subpath "/Applications"))',
      '(allow file-read-metadata (subpath "/Library"))',
      '(allow file-read-metadata (literal "/etc"))',
      '(allow file-read-metadata (literal "/var"))',
      '(allow file-read-metadata (literal "/private"))',
    ]);
    expect(sorted(rules('(allow file-read* (literal "'))).toEqual(sorted([
      '(allow file-read* (literal "/"))',
      '(allow file-read* (literal "/private/var/db/dyld"))',
      '(allow file-read* (literal "/dev/null"))',
      '(allow file-read* (literal "/dev/zero"))',
      '(allow file-read* (literal "/dev/random"))',
      '(allow file-read* (literal "/dev/urandom"))',
      '(allow file-read* (literal "/dev/dtracehelper"))',
      '(allow file-read* (literal "/Library/Preferences/.GlobalPreferences.plist"))',
      '(allow file-read* (literal "/Library/Preferences/com.apple.security.plist"))',
      '(allow file-read* (literal "/System/iOSSupport/System/Library/ExtensionKit/ExtensionPoints"))',
    ]));
    const machLookupRules = rules("(allow mach-lookup ");
    expect(machLookupRules).toHaveLength(15);
    expect(machLookupRules).toEqual([
      '(allow mach-lookup (global-name "com.apple.coreservices.launchservicesd"))',
      '(allow mach-lookup (xpc-service-name "com.apple.hiservices-xpcservice"))',
      '(allow mach-lookup (xpc-service-name "com.apple.ViewBridgeAuxiliary"))',
      '(allow mach-lookup (xpc-service-name "com.apple.SafariPlatformSupport.Helper"))',
      '(allow mach-lookup (global-name "com.apple.system.opendirectoryd.libinfo"))',
      '(allow mach-lookup (global-name "com.apple.logd"))',
      '(allow mach-lookup (global-name "com.apple.windowserver.active"))',
      '(allow mach-lookup (global-name "com.apple.CoreServices.coreservicesd"))',
      '(allow mach-lookup (global-name "com.apple.DiskArbitration.diskarbitrationd"))',
      '(allow mach-lookup (global-name "com.apple.lsd.mapdb"))',
      '(allow mach-lookup (global-name "com.apple.lsd.modifydb"))',
      '(allow mach-lookup (global-name "com.apple.dock.server"))',
      '(allow mach-lookup (global-name "com.apple.system.opendirectoryd.membership"))',
      '(allow mach-lookup (global-name "com.apple.bsd.dirhelper"))',
      '(allow mach-lookup (global-name "com.apple.CARenderServer"))',
    ]);
    expect(machLookupRules.every(line => !line.includes("*") && !line.includes("prefix") && !line.includes("regex"))).toBe(true);
    expect(profile).not.toMatch(/allow default/i);
    expect(rules("(allow mach-register ")).toEqual([
      '(allow mach-register (global-name "com.apple.axserver"))',
      '(allow mach-register (global-name "com.apple.tsm.portname"))',
    ]);
    expect(rules("(allow user-preference-read ")).toEqual([
      '(allow user-preference-read (preference-domain "com.apple.hitoolbox"))',
    ]);
    expect(rules("(allow sysctl-read (sysctl-name ")).toEqual([
      '(allow sysctl-read (sysctl-name "security.mac.lockdown_mode_state"))',
      '(allow sysctl-read (sysctl-name "kern.bootargs"))',
      '(allow sysctl-read (sysctl-name "kern.osproductversion"))',
      '(allow sysctl-read (sysctl-name "kern.iossupportversion"))',
      '(allow sysctl-read (sysctl-name "kern.osvariant_status"))',
      '(allow sysctl-read (sysctl-name "hw.ephemeral_storage"))',
      '(allow sysctl-read (sysctl-name "hw.ncpu"))',
      '(allow sysctl-read (sysctl-name "hw.pagesize_compat"))',
      '(allow sysctl-read (sysctl-name "kern.willshutdown"))',
      '(allow sysctl-read (sysctl-name "kern.hv_vmm_present"))',
    ]);
    expect(rules('(allow sysctl-read (sysctl-name-prefix ')).toEqual([
      '(allow sysctl-read (sysctl-name-prefix "net.routetable."))',
    ]);
  });

  it("keeps only the canonical Godot bundle and approved system capabilities", async () => {
    const profile = await readFile(new URL("../assets/runtime-sandbox.sb", import.meta.url), "utf8");
    expect(profile).toContain('(allow file-read* (literal (param "GODOT_APP_ROOT")))');
    expect(profile).toContain('(allow file-read* (subpath (param "GODOT_BUNDLE_ROOT")))');
    expect(profile).toContain('(allow file-read* (subpath "/System/Library"))');
    expect(profile).toContain('(allow file-read* (subpath "/usr/lib"))');
    expect(profile).toContain('(allow sysctl-read (sysctl-name-prefix "net.routetable."))');
    expect(profile).not.toContain("/opt/homebrew");
    expect(profile).not.toContain("EXEC_LIB_ROOT");
    expect(profile).not.toContain("EXEC_ROOT");
    expect(profile).not.toContain("allow default");
    expect(profile).not.toContain('(subpath "/")');
  });

  it("fails closed on unsupported platforms before delegating to ProcessRunner", async () => {
    const spawn = vi.fn();
    const runner = new SandboxedProcessRunner({ platform: "linux", spawn: spawn as any });
    await expect(runner.start({ godotPath: "/bin/echo", projectPath: "/tmp/project" })).rejects.toMatchObject({ code: "blocked_by_policy" });
    expect(spawn).not.toHaveBeenCalled();
  });

  it("rejects launch arguments that could replace the staged path or launcher contract", async () => {
    const root = await mkdtemp(join(tmpdir(), "robogodot-task1d-stage-"));
    roots.push(root);
    await writeFile(join(root, "project.godot"), "[application]\n");
    const runner = new SandboxedProcessRunner({ platform: "darwin", spawn: vi.fn() as any });
    await expect(runner.start({ godotPath: "/bin/echo", projectPath: root, args: ["--path", "/tmp/escape"] })).rejects.toMatchObject({ code: "invalid_args" });
  });

  it("rejects explicit environment inheritance and forces the delegated launch to replace ambient env", async () => {
    const rejecting = new SandboxedProcessRunner({ platform: "darwin", spawn: vi.fn() as any });
    await expect(rejecting.start({ godotPath: "/missing/Godot.app/Contents/MacOS/Godot", projectPath: "/missing/project", inheritEnv: true })).rejects.toMatchObject({ code: "blocked_by_policy" });

    const root = await mkdtemp(join(tmpdir(), "robogodot-task1d-env-boundary-"));
    roots.push(root);
    const appRoot = join(root, "Godot.app"); const bundleRoot = join(appRoot, "Contents"); const godotPath = join(bundleRoot, "MacOS", "Godot");
    const stageRoot = join(root, "stage"); const environmentRoot = join(root, "environment"); const configPath = join(stageRoot, "bridge-config-v1.json");
    await mkdir(join(bundleRoot, "MacOS"), { recursive: true }); await writeFile(godotPath, "godot"); await chmod(godotPath, 0o755);
    await mkdir(stageRoot, { recursive: true }); await writeFile(join(stageRoot, "project.godot"), "[application]\n"); await writeFile(configPath, "{}"); await mkdir(environmentRoot);
    const canonicalConfigPath = await realpath(configPath);
    const managed = { childId: "child", pid: 42, startedAt: 1, running: true, exit: undefined, output: vi.fn() };
    const baseRunner = { start: vi.fn().mockResolvedValue(managed), stop: vi.fn(), stopCurrent: vi.fn() };
    const runner = new SandboxedProcessRunner({ platform: "darwin", baseRunner: baseRunner as any });
    await runner.start({ godotPath, projectPath: stageRoot, args: ["--script", "res://launcher.gd", "--", "--mcp-runtime-config", canonicalConfigPath], env: { PATH: "/isolated/bin" }, sandbox: { stageRoot, environmentRoot, configPath: canonicalConfigPath, bridgePort: 42001 } });
    expect(baseRunner.start).toHaveBeenCalledWith(expect.objectContaining({ inheritEnv: false, env: { PATH: "/isolated/bin" } }));
  });

  it.skipIf(!process.env.GODOT_PATH)("reaches sandbox-exec and proves staged/env/loopback authority while denying original and sibling authority", async () => {
    const godotPath = process.env.GODOT_PATH!;
    const source = await projectFixture();
    const stage = await createRuntimeProjectStage(source, { platform: "darwin" });
    roots.push(stage.parentRoot);
    const environmentRoot = await stage.createChildDirectory("probe-environment");
    const secretRoot = await mkdtemp(join(tmpdir(), "robogodot-task1d-secret-"));
    roots.push(secretRoot);
    await writeFile(join(secretRoot, "sentinel"), "host-secret");
    try {
      const result = await runSandboxProbe({ godotPath, stagedRoot: stage.projectRoot, environmentRoot, originalRoot: source, hostSecret: join(secretRoot, "sentinel"), bridgePort: 0, token: TOKEN });
      expect(result).toMatchObject({ sandboxExec: true, tokenLeaked: false, stageWritable: true, environmentWritable: true, originalReadable: false, secretReadable: false, siblingWritable: false, loopbackConnected: true });
      expect(JSON.stringify(result)).not.toContain(TOKEN);
      console.log("SANDBOX_PROBE_PASS");
    } finally {
      await stage.removeChildDirectory(environmentRoot);
    }
    await stage.close();
  });
});

describe("pending runtime start ownership", () => {
  it("does not call global stopCurrent while the exact ProcessRunner start is unresolved", async () => {
    let resolveStart!: (value: any) => void;
    const start = new Promise(resolve => { resolveStart = resolve; });
    const managed = { childId: "child", pid: 42, startedAt: 1, running: false, exit: undefined, output: () => ({ records: [], next: 0, lost: 0, truncated: false }) };
    const runner = { start: vi.fn().mockReturnValue(start), stop: vi.fn().mockResolvedValue({ childId: "child", alreadyStopped: true, graceful: false, forced: false }), stopCurrent: vi.fn() };
    const coordinator = new RuntimeSessionCoordinator({ runner: runner as any, sessionId: () => "a".repeat(32) });
    const launch = coordinator.launch("normal", { godotPath: "godot", projectPath: "project" });
    const stopping = coordinator.stop("a".repeat(32));
    expect(runner.stopCurrent).not.toHaveBeenCalled();
    resolveStart(managed);
    await expect(launch).rejects.toThrow(/cancelled|shutdown/i);
    await expect(stopping).resolves.toMatchObject({ sessionId: "a".repeat(32) });
    expect(runner.stop).toHaveBeenCalledWith("child");
  });
});
