# ADR 0004: Runtime compatibility policy and addon integrity

- Status: Accepted
- Date: 2026-08-10
- Scope: Godot runtime addon and the TypeScript runtime consumer

## Context

The runtime bridge is a versioned protocol shared by the Godot addon and the TypeScript consumer. Protocol and capability validation alone cannot prevent a runtime built for a different engine release from being used with the consumer. The addon is also copied into consumer projects, so a stale or partially modified set of GDScript resources must fail closed before a session is launched.

## Decision

### Supported Godot engine matrix

The runtime consumer supports exactly:

- Godot **4.6.2**.
- Godot **4.7.0 through 4.7.99**.

Other patch releases of 4.6, all 4.5 and earlier releases, 4.8 and later releases, and all Godot 3 releases are unsupported. Compatibility is checked after `runtime.health` has been structurally and fingerprint validated. An unsupported engine produces the structured `feature_disabled` error and includes the observed engine version plus the supported range.

The TypeScript matrix in `server/src/runtime/compatibility.ts` and the `SUPPORTED_VERSIONS` declaration in `runtime_contract.gd` are intentionally explicit. Extending the matrix requires updating both sides, adding compatibility tests, and running the live runtime suites.

### Addon integrity

`RUNTIME_FINGERPRINT_FILES` in `server/src/runtime/contract.ts` is the canonical list of runtime GDScript resources. `npm run verify:addon` hashes every listed file, rejects missing or unexpected runtime GDScript files, and compares the deterministic aggregate SHA-256 against `RUNTIME_ADDON_FINGERPRINT`. The check runs through the build, test, and package lifecycle hooks; consumer/live validation invokes the same check before exercising the installed addon.

The contract file itself is excluded from the fingerprint because it contains the hardcoded fingerprint and therefore cannot hash itself without a circular dependency.

## Consequences

- Unsupported Godot engines fail before scene-tree probing or feature use.
- A consumer cannot silently run with a stale, incomplete, extra, or modified runtime addon file set.
- Updating an addon resource requires a deliberate fingerprint and contract update rather than relying on directory enumeration.
- The bundled Godot class documentation remains a separate artifact contract; this ADR governs runtime bridge compatibility only.
