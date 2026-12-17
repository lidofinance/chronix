import assert from "node:assert/strict";
import { concat, getBytes, hexlify, Interface, sha256, toBeHex, zeroPadBytes } from "ethers";
import { Devnet } from "../../../src/api.ts";
import { Infrastructure } from "../../../src/docker.ts";
import { deadline } from "../../../src/http.ts";
import { StateStore } from "../../../src/storage.ts";
import { send } from "../../shared/tests/deposit_fixture.ts";
import { report } from "../../shared/tests/report.ts";

// Real clients: Fulu from genesis, Gloas at epoch 4. A compounding validator gets a 32 ETH top-up
// that becomes final during the last Fulu epoch, so the fork boundary applies it and raises the
// validator's effective balance. The payload timeliness committees of the fork epoch are weighted
// by that balance. Every slot of the fork epoch must still have its block and payload, the
// committee must vote in each one, and finality must pass the fork.
const FORK_EPOCH = 4;
const TOPPED_UP = 63;
const TOP_UP_GWEI = 32_000_000_000n;
const CROSSING_TIMEOUT_MS = 300_000;
const started = performance.now();
const id = `fork-topup-${crypto.randomUUID().slice(0, 8)}`;
await using net = await Devnet.start({
  id,
  profile: "gloas",
  genesis: {
    gloasForkEpoch: FORK_EPOCH,
    // Only a compounding validator's effective balance grows with a top-up.
    validators: [{ count: 63 }, { count: 1, withdrawal: { type: "0x02" } }],
  },
});
type Block = {
  version: string;
  data: {
    message: {
      slot: string;
      body: { payload_attestations?: { data: { slot: string; payload_present: boolean } }[] };
    };
  };
};
type Validator = {
  data: {
    validator: { pubkey: string; withdrawal_credentials: string; effective_balance: string };
  };
};
const forkSlot = FORK_EPOCH * 32;
const validator = (state: number | string) =>
  net.beacon<Validator>(`/eth/v1/beacon/states/${state}/validators/${TOPPED_UP}`);
const optionalBlock = (slot: number) =>
  net.beacon<Block>(`/eth/v2/beacon/blocks/${slot}`).catch((error) => {
    if (/404|NOT_FOUND/.test(String(error))) return undefined;
    throw error;
  });

// The deposit contract checks only the lengths and the data root. The consensus layer does not
// check the signature of a deposit to an existing validator, so the point at infinity is enough.
const { pubkey, withdrawal_credentials: credentials } = (await validator("head")).data.validator;
assert(credentials.startsWith("0x02"), "the topped-up validator must have compounding credentials");
const signature = zeroPadBytes("0xc0", 96);
// Eight little-endian bytes, as the deposit contract hashes the amount.
const amount = zeroPadBytes(hexlify(getBytes(toBeHex(TOP_UP_GWEI, 8)).reverse()), 32);
const signatureRoot = sha256(concat([
  sha256(`0x${signature.slice(2, 130)}`),
  sha256(zeroPadBytes(`0x${signature.slice(130)}`, 64)),
]));
const dataRoot = sha256(concat([
  sha256(concat([sha256(zeroPadBytes(pubkey, 64)), credentials])),
  sha256(concat([amount, signatureRoot])),
]));

// The top-up lands in the second epoch. Its slot becomes final at the end of the last Fulu epoch,
// not earlier, so only the fork boundary applies it.
await net.advanceSlots(33);
await net.setAutomine(true);
try {
  await send(
    net,
    "0x4242424242424242424242424242424242424242",
    new Interface([
      "function deposit(bytes pubkey, bytes withdrawal_credentials, bytes signature, bytes32 deposit_data_root) payable",
    ]).encodeFunctionData("deposit", [pubkey, credentials, signature, dataRoot]),
    TOP_UP_GWEI * 10n ** 9n,
  );
} finally {
  await net.setAutomine(false);
}
const pending = (await net.beacon<{ data: { pubkey: string; amount: string; slot: string }[] }>(
  "/eth/v1/beacon/states/head/pending_deposits",
)).data.filter((deposit) => deposit.pubkey === pubkey);
assert.equal(pending.length, 1, "the top-up is not in the pending deposits");
const topUpSlot = Number(pending[0].slot);
assert(
  topUpSlot > (FORK_EPOCH - 3) * 32 && topUpSlot <= (FORK_EPOCH - 2) * 32,
  `the top-up of slot ${topUpSlot} would not become final exactly at the fork boundary`,
);

// A proposal that fails leaves the controller waiting for its slot, so every advance has a
// real-time limit.
async function advanceTo(target: number): Promise<void> {
  const advance = net.advanceSlots(target - (await net.lifecycle()).slot!);
  advance.catch(() => {});
  try {
    await deadline(advance, CROSSING_TIMEOUT_MS, `advancing to slot ${target}`);
  } catch (error) {
    const head = Number(
      (await net.beacon<{ data: { header: { message: { slot: string } } } }>(
        "/eth/v1/beacon/headers/head",
      )).data.header.message.slot,
    );
    console.error(
      `fork-topup failed: no block after slot ${head}, epoch ${Math.floor(head / 32)}: ${error}`,
    );
    // Closing the controller would wait for the same slot, so the network is removed by its id.
    await deadline(new Infrastructure(id).cleanup("network"), 60_000, `${id} cleanup`);
    await Deno.remove(new StateStore(id).root, { recursive: true });
    Deno.exit(1);
  }
}
const effectiveBalance = async () => (await validator("head")).data.validator.effective_balance;

// The fork boundary applies the top-up: the scenario exercises a balance change at the fork.
await advanceTo(forkSlot - 1);
const before = await effectiveBalance();
await advanceTo(forkSlot);
const after = await effectiveBalance();
assert.deepEqual(
  { before, after },
  { before: String(TOP_UP_GWEI), after: String(2n * TOP_UP_GWEI) },
  "the fork boundary did not apply the top-up",
);
// The fork epoch and two more epochs, with every duty.
await advanceTo(forkSlot + 3 * 32);

// Every slot of the fork epoch and of the next one has a Gloas block, and its child block carries
// a payload timeliness vote for its payload: every validator is online.
const blocks = await Promise.all(
  Array.from({ length: 65 }, (_, index) => optionalBlock(forkSlot + index)),
);
for (let index = 0; index < 64; index++) {
  const slot = forkSlot + index;
  const child = blocks[index + 1];
  assert.equal(blocks[index]?.version, "gloas", `no Gloas block at slot ${slot}`);
  assert(child, `no block at slot ${slot + 1}`);
  assert(
    child.data.message.body.payload_attestations?.some((vote) =>
      Number(vote.data.slot) === slot && vote.data.payload_present
    ),
    `no payload timeliness vote for the payload of slot ${slot}`,
  );
}
const finalized = Number((await net.status()).finality.data.finalized.epoch);
assert(finalized >= FORK_EPOCH, `finality stays at epoch ${finalized}, before the fork`);

await report(net, "fork-topup", {
  event: "fork-topup-passed",
  passed: true,
  elapsedMs: performance.now() - started,
  forkEpoch: FORK_EPOCH,
  toppedUp: { index: TOPPED_UP, slot: topUpSlot, effectiveBalance: { before, after } },
  finalized: (await net.status()).finality.data.finalized,
  status: await net.status(),
});
