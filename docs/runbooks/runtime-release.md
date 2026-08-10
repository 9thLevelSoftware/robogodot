# Runtime release and rollback runbook

This runbook covers the server and `addons/godot_control_mcp` runtime pair. The supported release engine is Godot 4.6.x; the CI release workflow pins Godot 4.6.2 and verifies the archive SHA-256 before running live checks.

## Install

1. Install Node.js 22 or newer and a supported Godot 4.6.x editor.
2. Install the server from a clean checkout:

   ```sh
   cd server
   npm ci
   npm run build
   ```

3. Install the exact `addons/godot_control_mcp` directory from the same release artifact into the consumer project's `addons` directory. Do not mix an addon copied from another server release.
4. Enable **Godot Control MCP** in the target editor and configure the same authenticated token in the editor and server environments. Keep secrets out of shell history, logs, release artifacts, and issue reports.

## Upgrade

1. Stop new deployments and record the current server artifact and addon fingerprint.
2. Stage the new server artifact and matching addon as one release candidate. The addon fingerprint is checked by `npm run verify:addon` and again through the runtime health contract.
3. Run the gate from `server/`:

   ```sh
   npm run runtime:release-gate
   ```

   The gate is fixed-order and fail-closed:

   1. addon fingerprint
   2. TypeScript typecheck
   3. runtime unit tests
   4. GDScript bridge smoke (when `GODOT_PATH` is set)
   5. socket live suite
   6. forced-file live suite
   7. configured consumer live suite (when `GODOT_CONSUMER_PROJECT_PATH` is set)
   8. documentation check

   Without `GODOT_PATH`, live checks are recorded as skipped; a release candidate intended for live deployment must run the gate with a supported Godot executable. The bounded audit manifest is written to `server/.artifacts/runtime-release-gate/manifest.json`. Failure output contains only the failed command, exit code, and manifest path.
4. Promote the server artifact and matching addon together. Keep the previous pair available until post-deployment verification is complete.

## Verification

After installation or upgrade, confirm all of the following:

- `npm run verify:addon` reports the expected fingerprint.
- `npm run runtime:release-gate` has a `PASS` verdict and no required step is unexpectedly skipped.
- The authenticated `godot_control_mcp` health/fixture gate reports the supported engine, manifest/protocol versions, addon fingerprint, and all expected runtime capabilities.
- A fixture launch proves health, scene-tree access, snapshot/input behavior, and clean runtime stop.
- The server and editor use the same release pair; never infer compatibility from a passing server-only typecheck.
- The release artifact and gate manifest contain no tokens, bridge configuration, or raw runtime output.

## Rollback protocol

Rollback is an atomic pair operation. Follow these steps in order:

1. **Stop all managed runtime sessions.** Do not start replacement sessions while the rollback is in progress.
2. **Restore the previous server artifact and matching addon fingerprint as an atomic pair.** Restore both from the same known-good release; never downgrade only one side of the pair.
3. **Run the `godot_control_mcp` health/fixture gate.** Confirm authenticated health, the previous addon fingerprint, supported engine/protocol versions, fixture launch, and clean stop before reopening traffic.
4. **Verify no `.mcp/<session>` directories or child processes remain.** Inspect the managed runtime root and process tree; preserve the rollback as failed if cleanup cannot be proven.
5. Re-run the release gate against the restored pair, record the manifest, and only then resume managed runtime launches.

Do not delete an unresolved session directory to hide a cleanup failure. Preserve it for incident investigation and keep new launches blocked until ownership and teardown are proven.

## Incident response

1. Freeze promotion and record the release identifier, gate manifest path, failed command, exit code, server/addon fingerprints, supported Godot version, and the time of the event. Do not copy tokens or raw bridge output into the incident record.
2. Stop managed runtime sessions and apply the rollback protocol above if the failure affects health, transport, fixture cleanup, or addon compatibility.
3. Preserve bounded artifacts and relevant structured server logs with secrets redacted. Capture process and `.mcp/<session>` cleanup evidence separately from test output.
4. Classify the incident as server artifact, addon artifact, Godot engine compatibility, transport/fixture cleanup, or deployment procedure. Do not weaken the gate to make a release green.
5. Reproduce against the exact server/addon pair and pinned Godot archive. Add a regression test or runbook correction before attempting promotion again.
6. Close the incident only after the health/fixture gate, release gate, process-tree cleanup, and matching-pair verification are all green.
