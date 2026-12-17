import {
  address, signature, type Address, type GetGenesisHashApi, type GetTransactionApi, type Rpc,
} from "@solana/kit";
import { DEVNET_GRADUATION_READER, graduationReaderForCluster } from "./owned-graduation-deployments.js";
import { OwnedSdkError } from "./errors.js";
import { assertCanonicalMigrationEventPair } from "./owned-program-events.js";

const MAX_SLOT = (1n << 64n) - 1n;

export type OwnedGraduationReceipt = Readonly<{
  schemaVersion: 1;
  evidence: "rpc-reported-finalized";
  cluster: "devnet";
  genesisHash: string;
  signature: string;
  slot: string;
  curve: Address;
  pool: Address;
  lpMint: Address;
  baseMint: Address;
  quoteMint: Address;
  initialBaseUnits: string;
  initialQuoteUnits: string;
  initializationEventIndex: number;
  migrationEventIndex: number;
}>;

type UnavailableReason = "wrong_cluster" | "not_found_at_finality" | "provider_error" | "aborted" |
  "timeout" | "unsupported_transaction_version" | "incomplete_evidence" | "invalid_evidence";

export type OwnedGraduationReceiptResult =
  | Readonly<{ status: "observed"; receipt: OwnedGraduationReceipt }>
  | Readonly<{ status: "not_graduation" | "transaction_failed" | "different_base_mint" }>
  | Readonly<{ status: "unavailable"; reason: UnavailableReason }>;

export type OwnedGraduationReceiptOptions = Readonly<{
  expectedBaseMint?: string;
  abortSignal?: AbortSignal;
  timeoutMs?: number;
}>;

function unavailable(reason: UnavailableReason): OwnedGraduationReceiptResult {
  return { status: "unavailable", reason };
}

async function withinSignal<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort: (() => void) | undefined;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
  try {
    return await Promise.race([operation, cancelled]);
  } finally {
    if (abort) signal.removeEventListener("abort", abort);
  }
}

/**
 * Inspect one identified Devnet transaction via a caller-trusted Solana RPC.
 * Only reads genesis and finalized transaction metadata; no wallet, signer or writes.
 * An observation is not an independently authenticated proof of RPC data or deployed bytecode.
 */
export async function readOwnedGraduationReceipt(
  rpc: Rpc<GetGenesisHashApi & GetTransactionApi>,
  transactionId: string,
  options: OwnedGraduationReceiptOptions = {},
): Promise<OwnedGraduationReceiptResult> {
  return inspectGraduationReceipt(DEVNET_GRADUATION_READER, rpc, transactionId, options);
}

/** Select an SDK-reviewed deployment by exact cluster name. No fallback, probing or caller-supplied program IDs. */
export async function readOwnedGraduationReceiptForCluster(
  rpc: Rpc<GetGenesisHashApi & GetTransactionApi>,
  cluster: string,
  transactionId: string,
  options: OwnedGraduationReceiptOptions = {},
): Promise<OwnedGraduationReceiptResult | Readonly<{ status: "unavailable"; reason: "unsupported_deployment" }>> {
  const reader = graduationReaderForCluster(cluster);
  if (!reader) return { status: "unavailable", reason: "unsupported_deployment" };
  return inspectGraduationReceipt(reader, rpc, transactionId, options);
}

async function inspectGraduationReceipt(
  reader: NonNullable<ReturnType<typeof graduationReaderForCluster>>,
  rpc: Rpc<GetGenesisHashApi & GetTransactionApi>,
  transactionId: string,
  options: OwnedGraduationReceiptOptions,
): Promise<OwnedGraduationReceiptResult> {
  const { deployment, deriveCurveAddress, derivePoolAddress, derivePoolLpMintAddress } = reader;
  const { timeoutMs = 10_000, abortSignal, expectedBaseMint } = options;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) {
    throw new OwnedSdkError("invalid_input", "Graduation receipt timeout must be 1 to 30000 ms");
  }
  let id, expected;
  try {
    if (typeof transactionId !== "string" || transactionId.length > 88) throw new Error("Invalid signature");
    id = signature(transactionId);
    if (expectedBaseMint !== undefined) {
      if (typeof expectedBaseMint !== "string" || expectedBaseMint.length > 44) throw new Error("Invalid mint");
      expected = address(expectedBaseMint);
    }
  } catch (cause) {
    throw new OwnedSdkError("invalid_input", "A valid transaction signature and optional base mint are required", { cause });
  }

  if (abortSignal?.aborted) return unavailable("aborted");
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = abortSignal ? AbortSignal.any([abortSignal, deadline]) : deadline;
  const interruption = () => abortSignal?.aborted ? unavailable("aborted") : unavailable("timeout");
  let tx;
  try {
    const genesis = await withinSignal(rpc.getGenesisHash().send({ abortSignal: signal }), signal);
    if (signal.aborted) return interruption();
    if (typeof genesis !== "string" || !genesis) return unavailable("invalid_evidence");
    if (genesis !== deployment.genesisHash) return unavailable("wrong_cluster");
    tx = await withinSignal(rpc.getTransaction(id, {
      commitment: "finalized",
      encoding: "json",
      maxSupportedTransactionVersion: reader.maxSupportedTransactionVersion,
    }).send({ abortSignal: signal }), signal);
    if (signal.aborted) return interruption();
  } catch {
    return signal.aborted ? interruption() : unavailable("provider_error");
  }

  if (tx === null) return unavailable("not_found_at_finality");
  if (!tx || typeof tx !== "object") return unavailable("invalid_evidence");
  if (!reader.acceptsVersion(tx.version)) {
    return unavailable("unsupported_transaction_version");
  }
  if (typeof tx.slot !== "bigint" || tx.slot < 0n || tx.slot > MAX_SLOT ||
      !Array.isArray(tx.transaction?.signatures) || tx.transaction.signatures[0] !== id) {
    return unavailable("invalid_evidence");
  }
  if (!tx.meta || tx.meta.err === undefined) return unavailable("incomplete_evidence");
  if (tx.meta.err !== null) {
    return typeof tx.meta.err === "string" || typeof tx.meta.err === "object"
      ? { status: "transaction_failed" } : unavailable("invalid_evidence");
  }
  if (!Array.isArray(tx.meta.logMessages) || tx.meta.logMessages.length === 0) {
    return unavailable("incomplete_evidence");
  }

  try {
    const { events, hasUnknownOwnedEvent } = reader.decode({ err: tx.meta.err, logMessages: tx.meta.logMessages });
    if (hasUnknownOwnedEvent) return unavailable("incomplete_evidence");
    const migrations = events.filter(event => event.kind === "CurveMigrated");
    const initializations = events.filter(event => event.kind === "CanonicalPoolInitialized");
    if (migrations.length === 0 && initializations.length === 0) return { status: "not_graduation" };
    const [migration] = migrations;
    const [initialization] = initializations;
    if (migrations.length !== 1 || initializations.length !== 1 || !migration || !initialization) {
      return unavailable("invalid_evidence");
    }
    assertCanonicalMigrationEventPair([initialization, migration]);
    if (initialization.eventIndex >= migration.eventIndex || migration.baseMint === migration.quoteMint) {
      return unavailable("invalid_evidence");
    }
    const [curve, pool] = await Promise.all([
      deriveCurveAddress(migration.baseMint), derivePoolAddress(migration.baseMint, migration.quoteMint),
    ]);
    const lpMint = await derivePoolLpMintAddress(pool.address);
    if (signal.aborted) return interruption();
    if (curve.address !== migration.curve || pool.address !== migration.pool || lpMint.address !== initialization.lpMint) {
      return unavailable("invalid_evidence");
    }
    if (expected !== undefined && expected !== migration.baseMint) return { status: "different_base_mint" };

    const receipt: OwnedGraduationReceipt = Object.freeze({
      schemaVersion: 1,
      evidence: "rpc-reported-finalized",
      cluster: deployment.cluster,
      genesisHash: deployment.genesisHash,
      signature: id,
      slot: tx.slot.toString(),
      curve: curve.address,
      pool: pool.address,
      lpMint: lpMint.address,
      baseMint: migration.baseMint,
      quoteMint: migration.quoteMint,
      initialBaseUnits: migration.baseAmount.toString(),
      initialQuoteUnits: migration.quoteAmount.toString(),
      initializationEventIndex: initialization.eventIndex,
      migrationEventIndex: migration.eventIndex,
    });
    return { status: "observed", receipt };
  } catch {
    return signal.aborted ? interruption() : unavailable("invalid_evidence");
  }
}
