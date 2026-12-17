import assert from "node:assert/strict";
import { getAddressDecoder, getAddressEncoder, getBase58Decoder } from "@solana/kit";
import {
  ARCHLIQUID_DEVNET_DEPLOYMENT as deployment, OWNED_EVENT_DISCRIMINATORS as events,
  deriveCurveAddress, derivePoolAddress, derivePoolLpMintAddress,
} from "@archliquid/sdk";

// Synthetic and local to the packed-consumer test; not an archived or live transaction.
const bytes = (length, fill) => new Uint8Array(length).fill(fill);
const syntheticAddress = (fill) => getAddressDecoder().decode(bytes(32, fill));
const signature = (fill) => getBase58Decoder().decode(bytes(64, fill));
const baseMint = syntheticAddress(23);
const creator = syntheticAddress(24);
const quoteMint = deployment.quoteMints.sol;
const { address: curve } = await deriveCurveAddress(baseMint);
const { address: pool } = await derivePoolAddress(baseMint, quoteMint);
const { address: lpMint } = await derivePoolLpMintAddress(pool);
const key = (value) => Buffer.from(getAddressEncoder().encode(value));
const integer = (value) => { const result = Buffer.alloc(8); result.writeBigUInt64LE(value); return result; };
const amount = 9_007_199_254_740_995n;
const quantities = [integer(amount), integer(123n)];
const data = (kind, fields) => "Program data: " + Buffer.concat([Buffer.from(events[kind]), ...fields]).toString("base64");
const requestId = process.argv[3];
const known = requestId === signature(41);
const requests = known || requestId === signature(42);
let calls = 0;

globalThis.fetch = async (url, init) => {
  assert.ok(requests, "unexpected network attempt");
  assert.equal(url, "https://api.devnet.solana.com");
  assert.equal(init.method, "POST");
  const body = JSON.parse(init.body);
  assert.equal(body.jsonrpc, "2.0");
  let result;
  if (calls++ === 0) {
    assert.equal(body.method, "getGenesisHash");
    result = deployment.genesisHash;
  } else {
    assert.equal(calls, 2, "must not retry a successful RPC response");
    assert.equal(body.method, "getTransaction");
    // Kit omits the explicit finalized option because it is Solana's RPC default.
    assert.deepEqual(body.params, [requestId, { encoding: "json", maxSupportedTransactionVersion: 0 }]);
    result = !known ? null : {
      slot: 121, version: 0, transaction: { signatures: [requestId] },
      meta: { err: null, logMessages: [
        "Program " + deployment.programs.archCurve + " invoke [1]",
        "Program " + deployment.programs.archSwap + " invoke [2]",
        data("CanonicalPoolInitialized", [key(pool), key(curve), key(creator), key(baseMint), key(quoteMint), key(lpMint),
          ...quantities, integer(100n), Buffer.from([5, 0, 6, 0, 7, 0])]),
        "Program " + deployment.programs.archSwap + " success",
        data("CurveMigrated", [key(curve), key(pool), key(baseMint), key(quoteMint), ...quantities]),
        "Program " + deployment.programs.archCurve + " success",
      ] },
    };
  }
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), {
    headers: { "Content-Type": "application/json" },
  });
};

process.on("exit", () => {
  assert.equal(calls, requests ? 2 : 0, "unexpected RPC call count");
});
