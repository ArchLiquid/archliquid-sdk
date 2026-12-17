import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import {
  address, createSolanaRpcFromTransport, getAddressEncoder, getBase58Decoder,
  type Address, type RpcTransport,
} from "@solana/kit";
import {
  ARCHLIQUID_DEVNET_DEPLOYMENT as deployment, OWNED_EVENT_DISCRIMINATORS as eventKinds,
  deriveCurveAddress, derivePoolAddress, derivePoolLpMintAddress, readOwnedGraduationReceipt,
  readOwnedGraduationReceiptForCluster,
} from "../src/index.js";

// These bytes are synthetic and contain no account, provider or transaction from a live receipt.
const signature = getBase58Decoder().decode(Uint8Array.from({ length: 64 }, () => 19));
const wrongSignature = getBase58Decoder().decode(Uint8Array.from({ length: 64 }, () => 20));
const baseMint = address("ErogPFvGsinQukiVfqvihsdo1CVAjTV11X6aW1QTgQLb");
const creator = address("11111111111111111111111111111111");
const curveProgram = deployment.programs.archCurve;
const swapProgram = deployment.programs.archSwap;
const quoteMint = deployment.quoteMints.sol;
const { address: curve } = await deriveCurveAddress(baseMint);
const { address: pool } = await derivePoolAddress(baseMint, quoteMint);
const { address: lpMint } = await derivePoolLpMintAddress(pool);
const amount = 9_007_199_254_740_995n;
const key = (a: Address) => Buffer.from(getAddressEncoder().encode(a));
const u64 = (n: bigint) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(n); return b; };
const event = (kind: keyof typeof eventKinds, fields: readonly Buffer[]) =>
  "Program data: " + Buffer.concat([Buffer.from(eventKinds[kind]), ...fields]).toString("base64");

const initialization = (value = amount, lp = lpMint, market = pool) => event("CanonicalPoolInitialized", [
  key(market), key(curve), key(creator), key(baseMint), key(quoteMint), key(lp),
  u64(value), u64(200n), u64(100n), Buffer.from([5, 0, 6, 0, 7, 0]),
]);
const migration = (market = pool) => event("CurveMigrated", [
  key(curve), key(market), key(baseMint), key(quoteMint), u64(amount), u64(200n),
]);
const valid = (initial = initialization(), migrated = migration()) => [
  "Program " + curveProgram + " invoke [1]", "Program " + swapProgram + " invoke [2]", initial,
  "Program " + swapProgram + " success", migrated, "Program " + curveProgram + " success",
];
const response = (logMessages: readonly string[] | null = valid(), err: unknown = null) => ({
  slot: 101, version: 0, transaction: { signatures: [signature] },
  meta: { err, logMessages },
});
function mockRpc(reply: unknown = response(), genesis: unknown = deployment.genesisHash, options: {
  reject?: boolean; suspend?: boolean;
} = {}) {
  const calls: { id: string; method: string; params: unknown }[] = [];
  const transport: RpcTransport = async ({ payload, signal }) => {
    const request = payload as (typeof calls)[number];
    calls.push(request);
    if (options.reject) throw new Error("provider private detail");
    if (options.suspend) await sleep(300, undefined, { ...(signal ? { signal } : {}) });
    if (request.method !== "getGenesisHash" && request.method !== "getTransaction") {
      throw new Error("unexpected RPC method: " + request.method);
    }
    return { jsonrpc: "2.0", id: request.id, result: request.method === "getGenesisHash" ? genesis : reply } as never;
  };
  return { rpc: createSolanaRpcFromTransport(transport), calls };
}

test("mock Devnet provider: requests only finalized public receipt evidence and preserves exact amounts", async () => {
  const { rpc, calls } = mockRpc();
  const result = await readOwnedGraduationReceipt(rpc, signature, { expectedBaseMint: baseMint });
  assert.equal(result.status, "observed");
  if (result.status !== "observed") return;
  assert.deepEqual(calls.map(({ method }) => method), ["getGenesisHash", "getTransaction"]);
  // Kit elides an explicit finalized request because that is the RPC default.
  // Without our explicit option, Kit inserts its own confirmed default instead.
  assert.deepEqual(calls[1]?.params, [signature, { encoding: "json", maxSupportedTransactionVersion: 0 }]);
  assert.deepEqual(result.receipt, {
    schemaVersion: 1, evidence: "rpc-reported-finalized", cluster: "devnet", genesisHash: deployment.genesisHash,
    signature, slot: "101", curve, pool, lpMint, baseMint, quoteMint,
    initialBaseUnits: amount.toString(), initialQuoteUnits: "200", initializationEventIndex: 0, migrationEventIndex: 1,
  });
  assert.equal(JSON.parse(JSON.stringify(result)).receipt.initialBaseUnits, amount.toString());
});

test("explicit cluster selection never probes or falls back for an unregistered deployment", async () => {
  const { rpc, calls } = mockRpc();
  for (const cluster of ["mainnet-beta", "mainnet", "testnet", "DEVNET", "devnet ", "", "constructor", "__proto__"]) {
    assert.deepEqual(await readOwnedGraduationReceiptForCluster(rpc, cluster, signature), {
      status: "unavailable", reason: "unsupported_deployment",
    });
  }
  assert.equal(calls.length, 0);
});

test("explicit Devnet matches the original reader and still checks the provider genesis first", async () => {
  const selected = mockRpc();
  const options = { expectedBaseMint: baseMint };
  assert.deepEqual(await readOwnedGraduationReceiptForCluster(selected.rpc, "devnet", signature, options),
    await readOwnedGraduationReceipt(mockRpc().rpc, signature, options));
  assert.deepEqual(selected.calls.map(call => call.method), ["getGenesisHash", "getTransaction"]);
  const wrong = mockRpc(response(), "wrong");
  assert.deepEqual(await readOwnedGraduationReceiptForCluster(wrong.rpc, "devnet", signature),
    { status: "unavailable", reason: "wrong_cluster" });
  assert.deepEqual(wrong.calls.map(call => call.method), ["getGenesisHash"]);
});

test("accepts legacy metadata and checks optional caller binding after canonical evidence", async () => {
  const legacy = mockRpc({ ...response(), version: "legacy" });
  assert.equal((await readOwnedGraduationReceipt(legacy.rpc, signature)).status, "observed");
  assert.deepEqual(await readOwnedGraduationReceipt(legacy.rpc, signature, { expectedBaseMint: creator }), {
    status: "different_base_mint",
  });
});

test("an absent finalized result, empty or pruned logs, and a wrong cluster never prove a graduation", async () => {
  for (const [reply, reason] of [
    [null, "not_found_at_finality"], [response(null), "incomplete_evidence"], [response([]), "incomplete_evidence"],
    [{ ...response(), meta: null }, "incomplete_evidence"], [{ ...response(), meta: { logMessages: valid() } }, "incomplete_evidence"],
  ] as const) {
    assert.deepEqual(await readOwnedGraduationReceipt(mockRpc(reply).rpc, signature), { status: "unavailable", reason });
  }
  const wrong = mockRpc(response(), "wrong");
  assert.deepEqual(await readOwnedGraduationReceipt(wrong.rpc, signature), { status: "unavailable", reason: "wrong_cluster" });
  assert.equal(wrong.calls.length, 1, "must not read a transaction on an unexpected cluster");
});

test("wrong signature, unsupported versions, malformed native receipt and RPC failure fail closed", async () => {
  for (const [reply, reason] of [
    [{ ...response(), transaction: { signatures: [wrongSignature, signature] } }, "invalid_evidence"],
    [{ ...response(), slot: -1 }, "invalid_evidence"],
    [{ ...response(), version: 1 }, "unsupported_transaction_version"],
    [{ ...response(), version: undefined }, "unsupported_transaction_version"],
    [response(valid(), false), "invalid_evidence"],
  ] as const) {
    assert.deepEqual(await readOwnedGraduationReceipt(mockRpc(reply).rpc, signature), { status: "unavailable", reason });
  }
  const failed = mockRpc(response(), deployment.genesisHash, { reject: true });
  assert.deepEqual(await readOwnedGraduationReceipt(failed.rpc, signature), { status: "unavailable", reason: "provider_error" });
  const failedTx = mockRpc(response(valid(), "AccountInUse"));
  assert.deepEqual(await readOwnedGraduationReceipt(failedTx.rpc, signature), { status: "transaction_failed" });
});

test("valid logs without either event are not graduation; missing, duplicate, reversed or malformed pairs are invalid", async () => {
  const noEvents = response(["Program " + creator + " invoke [1]", "Program " + creator + " success"]);
  assert.deepEqual(await readOwnedGraduationReceipt(mockRpc(noEvents).rpc, signature), { status: "not_graduation" });
  const logs = valid();
  for (const bad of [
    logs.filter(line => line !== initialization()),
    logs.filter(line => line !== migration()),
    [...logs.slice(0, 3), initialization(), ...logs.slice(3)],
    [...logs.slice(0, 5), migration(), ...logs.slice(5)],
    [logs[0]!, migration(), ...logs.slice(1, 4), logs[5]!],
    valid("Program data: %%%"),
    [...logs.slice(0, -1), "Log truncated"],
    valid(initialization(amount - 1n)),
    valid(initialization(amount, creator)),
    valid(initialization(amount, lpMint, creator), migration(creator)),
  ]) {
    assert.deepEqual(await readOwnedGraduationReceipt(mockRpc(response(bad)).rpc, signature), {
      status: "unavailable", reason: "invalid_evidence",
    });
  }
});

test("unknown committed Curve or Swap emissions prevent both positive and negative graduation claims", async () => {
  const unknown = "Program data: " + Buffer.alloc(8, 254).toString("base64");
  for (const program of [curveProgram, swapProgram]) {
    const other = ["Program " + program + " invoke [1]", unknown, "Program " + program + " success"];
    for (const logs of [other, [...other, ...valid()], [...valid(), ...other]]) {
      assert.deepEqual(await readOwnedGraduationReceipt(mockRpc(response(logs)).rpc, signature),
        { status: "unavailable", reason: "incomplete_evidence" });
    }
  }
});

test("receipt coverage ignores foreign events and rolls back unknown emissions from a failed subtree", async () => {
  const unknown = "Program data: " + Buffer.alloc(8, 254).toString("base64");
  const foreign = ["Program " + creator + " invoke [1]", unknown, "Program " + creator + " success"];
  const rolledBack = [
    "Program " + creator + " invoke [1]", "Program " + curveProgram + " invoke [2]",
    "Program " + swapProgram + " invoke [3]", unknown, "Program " + swapProgram + " success",
    "Program " + curveProgram + " failed: custom program error: 0x1", "Program " + creator + " success",
  ];
  const prefix = [...foreign, ...rolledBack];
  assert.deepEqual(await readOwnedGraduationReceipt(mockRpc(response(prefix)).rpc, signature),
    { status: "not_graduation" });
  assert.deepEqual(await readOwnedGraduationReceipt(mockRpc(response([...prefix, ...valid()])).rpc, signature),
    await readOwnedGraduationReceipt(mockRpc().rpc, signature));

  // A later rollback must not erase a previous successful unknown emission.
  const committed = ["Program " + curveProgram + " invoke [1]", unknown, "Program " + curveProgram + " success"];
  const { rpc } = mockRpc(response([...committed, ...prefix, ...valid()]));
  assert.deepEqual(await readOwnedGraduationReceiptForCluster(rpc, "devnet", signature),
    { status: "unavailable", reason: "incomplete_evidence" });
});

test("cancellation and timeout are distinguished and never return a successful receipt", async () => {
  const before = mockRpc();
  assert.deepEqual(await readOwnedGraduationReceipt(before.rpc, signature, { abortSignal: AbortSignal.abort() }),
    { status: "unavailable", reason: "aborted" });
  assert.equal(before.calls.length, 0);
  const suspended = mockRpc(response(), deployment.genesisHash, { suspend: true });
  assert.deepEqual(await readOwnedGraduationReceipt(suspended.rpc, signature, { timeoutMs: 5 }),
    { status: "unavailable", reason: "timeout" });
  const aborted = mockRpc(response(), deployment.genesisHash, { suspend: true });
  const controller = new AbortController();
  const pending = readOwnedGraduationReceipt(aborted.rpc, signature, { abortSignal: controller.signal });
  controller.abort();
  assert.deepEqual(await pending, { status: "unavailable", reason: "aborted" });
});

test("deadline returns without waiting for a non-cooperative transport", async () => {
  const calls: string[] = [];
  const transport: RpcTransport = async ({ payload }) => {
    const { method } = payload as { method: string };
    calls.push(method);
    // No reference to signal or network. This provider does not cooperate with abort.
    return new Promise<never>(() => {});
  };
  const keepAlive = setTimeout(() => {}, 1_000);
  try {
    assert.deepEqual(await readOwnedGraduationReceipt(createSolanaRpcFromTransport(transport), signature, { timeoutMs: 10 }),
      { status: "unavailable", reason: "timeout" });
    assert.deepEqual(calls, ["getGenesisHash"]);
  } finally {
    clearTimeout(keepAlive);
  }
});

test("malformed caller input does not contact RPC", async () => {
  const { rpc, calls } = mockRpc();
  await assert.rejects(readOwnedGraduationReceipt(rpc, "123"), { code: "invalid_input" });
  await assert.rejects(readOwnedGraduationReceipt(rpc, signature, { expectedBaseMint: "123" }), { code: "invalid_input" });
  await assert.rejects(readOwnedGraduationReceipt(rpc, signature, { timeoutMs: 31_000 }), { code: "invalid_input" });
  assert.equal(calls.length, 0);
});
