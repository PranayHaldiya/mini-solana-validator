import { randomBytes } from "crypto";
import bs58 from "bs58";

// ─── Account Model ────────────────────────────────────────────────────────────

export interface Account {
  lamports: number;
  owner: string; // base58 pubkey of owning program
  data: Buffer;
  executable: boolean;
}

export interface SigStatus {
  slot: number;
  err: null;
  confirmations: null;
  confirmationStatus: "confirmed";
}

// ─── In-Memory Ledger ─────────────────────────────────────────────────────────

export const ledger = new Map<string, Account>();

// ─── Slot / Block Height ──────────────────────────────────────────────────────

let _slot = 0;
let _blockHeight = 0;

export const getSlot = (): number => _slot;
export const getBlockHeight = (): number => _blockHeight;
export function incrementSlot(): void {
  _slot++;
  _blockHeight++;
}

// ─── Blockhash Registry ───────────────────────────────────────────────────────

// All blockhashes this server has ever issued — transactions must use one of these.
export const issuedBlockhashes = new Set<string>();

export function generateBlockhash(): string {
  const hash = bs58.encode(Buffer.from(randomBytes(32)));
  issuedBlockhashes.add(hash);
  return hash;
}

// ─── Signature Status Store ───────────────────────────────────────────────────

export const processedSigs = new Map<string, SigStatus>();

// ─── Rent Calculation ─────────────────────────────────────────────────────────

// ~6960 lamports per byte-year; standard Solana rent formula approximation.
export function rentExemptBalance(dataSize: number): number {
  return Math.ceil((dataSize + 128) * 6960);
}

// ─── Binary Helpers ───────────────────────────────────────────────────────────

export function readU64LE(buf: Buffer, offset: number): bigint {
  return buf.readBigUInt64LE(offset);
}

export function writeU64LE(buf: Buffer, offset: number, value: bigint): void {
  buf.writeBigUInt64LE(value, offset);
}

export function readU32LE(buf: Buffer, offset: number): number {
  return buf.readUInt32LE(offset);
}

export function writeU32LE(buf: Buffer, offset: number, value: number): void {
  buf.writeUInt32LE(value, offset);
}

export function readPubkeyBase58(buf: Buffer, offset: number): string {
  return bs58.encode(buf.slice(offset, offset + 32));
}

export function writePubkeyBase58(
  buf: Buffer,
  offset: number,
  pubkeyBase58: string
): void {
  const decoded = Buffer.from(bs58.decode(pubkeyBase58));
  decoded.copy(buf, offset, 0, 32);
}

// ─── Ledger Snapshot / Rollback ───────────────────────────────────────────────

export function snapshotLedger(): Map<string, Account> {
  const snap = new Map<string, Account>();
  for (const [k, v] of ledger.entries()) {
    snap.set(k, { ...v, data: Buffer.from(v.data) });
  }
  return snap;
}

export function restoreLedger(snap: Map<string, Account>): void {
  ledger.clear();
  for (const [k, v] of snap.entries()) {
    ledger.set(k, v);
  }
}
