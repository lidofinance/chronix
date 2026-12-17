import assert from "node:assert/strict";
import { maintainedProfile, profiles } from "../src/profiles.ts";
import { scenarioArguments } from "../scripts/scenario_runner.ts";
const profile = maintainedProfile(Deno.env.get("CHRONIX_PROFILE") ?? "gloas");
const descriptions: Record<string, string> = {
  e2e: "time travel, pause, automine, finality and external indexer",
  warp: "honest 1000-slot jumps preserve every duty, economics and signing history",
  "warp-fast":
    "fast skips preserve signing history, support the next transaction and resume finality",
  "warp-economics": "full participation, no attestation penalties and finality at warp return",
  protocol: "deposit, activation and consolidation",
  withdrawal: "signed voluntary exit and complete withdrawal",
  deploy: "sequential RPC and ethers contract deployments",
  gloas: "separate payload envelope, PTC votes and phase barriers",
  "snapshot-replay": "stopped database restore, signed vote replay and validator bootstrap",
  snapshots: "public reusable network snapshots preserve state and stable URLs",
  "snapshot-external": "local and HTTPS snapshot startup with retained-state precedence",
  "snapshot-recovery":
    "abrupt snapshot interruption preserves publication and generation authority",
  "snapshot-deposits": "snapshot restores pending deposit and activation exactly once",
  "snapshot-withdrawals": "snapshot restores exits, consolidations and withdrawals",
  "snapshot-blobs": "snapshot preserves real blobs, custody columns and exact continuation",
  baseline: "ordinary unmodified clients produce an agreed execution payload",
  lifecycle: "CLI up/down/reset, ownership and profile mismatch rejection",
  genesis:
    "parametrized accounts, contracts, validator groups, config values and read-only tracing",
  clients: "stop, kill and restart of EL, beacon node and validator client through the API",
  "fork-transition":
    "Fulu genesis with a later Gloas fork keeps every slot, finality and snapshots",
  "fork-topup":
    "a top-up applied at the Gloas fork boundary keeps every slot, payload votes and finality",
  "large-network": "1024 validators with selected aggregators finalize, also partly offline",
  "blob-schedule": "genesis blob schedule limits blobs per block in the EL and Lighthouse",
  validators:
    "offline validators, missed proposals, withheld payloads, key removal and finality loss",
};
for (const [scenario, file] of Object.entries(profiles[profile].tests)) {
  Deno.test({
    name: `real ${profile}: ${descriptions[scenario] ?? scenario}`,
    ignore: Deno.env.get("CHRONIX_E2E") !== "1",
    sanitizeResources: false,
    sanitizeOps: false,
    fn: async () => {
      const result = await new Deno.Command(Deno.execPath(), {
        args: scenarioArguments(file),
        env: { CHRONIX_PROFILE: profile },
        stdout: "inherit",
        stderr: "inherit",
      }).output();
      assert.equal(result.code, 0);
    },
  });
}
