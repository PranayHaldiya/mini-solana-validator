import { Transaction } from "@solana/web3.js";
import nacl from "tweetnacl";
import bs58 from "bs58";
import { randomBytes } from "crypto";
import {
  ledger,
  issuedBlockhashes,
  processedSigs,
  getSlot,
  incrementSlot,
  snapshotLedger,
  restoreLedger,
} from "./state";
import { AccountMeta, dispatchInstruction } from "./programs";

/**
 * Deserializes a base64-encoded Solana transaction, verifies all Ed25519
 * signatures, executes every instruction against the in-memory ledger, and
 * returns the first signature (transaction ID) as a base58 string.
 *
 * On failure the ledger is rolled back to its pre-call state and an Error is
 * thrown (caller should return JSON-RPC error code -32003).
 */
export function processTransaction(encodedTx: string): string {
  // ── 1. Decode base64 ────────────────────────────────────────────────────────
  let rawBuffer: Buffer;
  try {
    rawBuffer = Buffer.from(encodedTx, "base64");
  } catch {
    throw new Error("Failed to base64-decode transaction");
  }

  // ── 2. Deserialize wire format via @solana/web3.js ──────────────────────────
  let tx: Transaction;
  try {
    tx = Transaction.from(rawBuffer);
  } catch (e: any) {
    throw new Error(`Failed to deserialize transaction: ${e?.message ?? e}`);
  }

  // ── 3. Validate blockhash ────────────────────────────────────────────────────
  const recentBlockhash = tx.recentBlockhash;
  if (!recentBlockhash) {
    throw new Error("Transaction is missing a recent blockhash");
  }
  if (!issuedBlockhashes.has(recentBlockhash)) {
    throw new Error(
      `Blockhash not recognized — call getLatestBlockhash first: ${recentBlockhash}`
    );
  }

  // ── 4. Verify all required Ed25519 signatures ────────────────────────────────
  //
  // tx.signatures has one entry for every account in the "required signers" range
  // (indices 0 .. numRequiredSignatures-1 in the message account keys).
  // Each entry: { publicKey: PublicKey, signature: Buffer | null }
  //
  // NOTE: In @solana/web3.js v1.98+, `tx.message` is private.
  // Use compileMessage() to access header, and serializeMessage() for message bytes.
  const compiledMessage = tx.compileMessage();
  const numSigners = compiledMessage.header.numRequiredSignatures;
  const messageBytes = new Uint8Array(tx.serializeMessage());

  const sigs = tx.signatures;
  if (sigs.length < numSigners) {
    throw new Error(
      `Missing signatures: expected ${numSigners}, got ${sigs.length}`
    );
  }

  for (let i = 0; i < numSigners; i++) {
    const { publicKey, signature } = sigs[i];

    if (!signature) {
      throw new Error(`Signature ${i} is absent`);
    }

    // Reject all-zero (placeholder) signatures
    const isZero = (signature as Buffer).every((b: number) => b === 0);
    if (isZero) {
      throw new Error(
        `Signature ${i} is all zeros (not signed): ${publicKey.toBase58()}`
      );
    }

    const valid = nacl.sign.detached.verify(
      messageBytes,
      new Uint8Array(signature as Buffer),
      new Uint8Array(publicKey.toBytes())
    );

    if (!valid) {
      throw new Error(
        `Signature ${i} is invalid for signer ${publicKey.toBase58()}`
      );
    }
  }

  // ── 5. Execute instructions with rollback on failure ─────────────────────────
  const snapshot = snapshotLedger();

  try {
    for (const ix of tx.instructions) {
      const accounts: AccountMeta[] = ix.keys.map((k) => ({
        pubkey: k.pubkey.toBase58(),
        isSigner: k.isSigner,
        isWritable: k.isWritable,
      }));

      // ix.data is a Buffer in @solana/web3.js v1
      const data = ix.data as Buffer;

      dispatchInstruction(ix.programId.toBase58(), accounts, data);
    }
  } catch (e) {
    // Roll back any partial ledger mutations
    restoreLedger(snapshot);
    throw e;
  }

  // ── 6. Advance slot ──────────────────────────────────────────────────────────
  incrementSlot();

  // ── 7. Record the transaction signature ─────────────────────────────────────
  const firstSigBuf = sigs[0]?.signature as Buffer | null;
  const sigBase58 = firstSigBuf
    ? bs58.encode(Buffer.from(firstSigBuf))
    : bs58.encode(Buffer.from(randomBytes(64)));

  processedSigs.set(sigBase58, {
    slot: getSlot(),
    err: null,
    confirmations: null,
    confirmationStatus: "confirmed",
  });

  return sigBase58;
}
