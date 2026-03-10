import { PublicKey } from "@solana/web3.js";
import {
  ledger,
  Account,
  readU64LE,
  writeU64LE,
  readU32LE,
  writeU32LE,
  readPubkeyBase58,
  writePubkeyBase58,
  rentExemptBalance,
} from "./state";

// ─── Program IDs ──────────────────────────────────────────────────────────────

export const SYSTEM_PROGRAM_ID = "11111111111111111111111111111111";
export const TOKEN_PROGRAM_ID = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const ATA_PROGRAM_ID = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
export const SYSVAR_RENT_PUBKEY = "SysvarRent111111111111111111111111111111111";

// ─── Instruction Context ──────────────────────────────────────────────────────

export interface AccountMeta {
  pubkey: string;
  isSigner: boolean;
  isWritable: boolean;
}

// ─── Token / Mint Layout Offsets ─────────────────────────────────────────────
//
// Token Account (165 bytes):
//   [0..32]   mint pubkey
//   [32..64]  owner pubkey
//   [64..72]  amount u64 LE
//   [72..76]  delegateOption u32 LE  (0=None, 1=Some)
//   [76..108] delegate pubkey
//   [108]     state u8              (0=Uninit, 1=Init, 2=Frozen)
//   [109..113] isNativeOption u32 LE
//   [113..121] isNative u64 LE
//   [121..129] delegatedAmount u64 LE
//   [129..133] closeAuthorityOption u32 LE
//   [133..165] closeAuthority pubkey
//
// Mint (82 bytes):
//   [0..4]   mintAuthorityOption u32 LE (0=None, 1=Some)
//   [4..36]  mintAuthority pubkey
//   [36..44] supply u64 LE
//   [44]     decimals u8
//   [45]     isInitialized u8
//   [46..50] freezeAuthorityOption u32 LE
//   [50..82] freezeAuthority pubkey

// ─── Helpers ──────────────────────────────────────────────────────────────────

function mustGet(pubkey: string, label = "account"): Account {
  const acc = ledger.get(pubkey);
  if (!acc) throw new Error(`${label} not found: ${pubkey}`);
  return acc;
}

function mustGetTokenAccount(pubkey: string): Account {
  const acc = mustGet(pubkey, "token account");
  if (acc.data.length !== 165 || acc.owner !== TOKEN_PROGRAM_ID) {
    throw new Error(`Not a token account: ${pubkey}`);
  }
  if (acc.data[108] !== 1) {
    throw new Error(`Token account not initialized: ${pubkey}`);
  }
  return acc;
}

function mustGetMint(pubkey: string): Account {
  const acc = mustGet(pubkey, "mint");
  if (acc.data.length !== 82 || acc.owner !== TOKEN_PROGRAM_ID) {
    throw new Error(`Not a mint account: ${pubkey}`);
  }
  if (acc.data[45] !== 1) {
    throw new Error(`Mint not initialized: ${pubkey}`);
  }
  return acc;
}

// ─── Exported token account readers (for RPC layer) ──────────────────────────

export function getTokenAmount(data: Buffer): bigint {
  return readU64LE(data, 64);
}

export function getTokenOwner(data: Buffer): string {
  return readPubkeyBase58(data, 32);
}

export function getTokenMint(data: Buffer): string {
  return readPubkeyBase58(data, 0);
}

export function getMintDecimals(mintData: Buffer): number {
  return mintData[44];
}

export function getMintSupply(mintData: Buffer): bigint {
  return readU64LE(mintData, 36);
}

function initTokenAccountData(
  d: Buffer,
  mintPubkey: string,
  ownerPubkey: string
): void {
  writePubkeyBase58(d, 0, mintPubkey); // mint
  writePubkeyBase58(d, 32, ownerPubkey); // owner
  writeU64LE(d, 64, 0n); // amount = 0
  writeU32LE(d, 72, 0); // delegateOption = None
  Buffer.alloc(32).copy(d, 76); // delegate = zero
  d[108] = 1; // state = Initialized
  writeU32LE(d, 109, 0); // isNativeOption = None
  Buffer.alloc(8).copy(d, 113); // isNative = zero
  writeU64LE(d, 121, 0n); // delegatedAmount = 0
  writeU32LE(d, 129, 0); // closeAuthorityOption = None
  Buffer.alloc(32).copy(d, 133); // closeAuthority = zero
}

// ─── SYSTEM PROGRAM ───────────────────────────────────────────────────────────

function executeSystemInstruction(
  accounts: AccountMeta[],
  data: Buffer
): void {
  if (data.length < 4) throw new Error("System instruction data too short");
  const disc = readU32LE(data, 0);

  if (disc === 0) {
    // ── CreateAccount ────────────────────────────────────────────────────────
    // data: [u32 disc=0][u64 lamports][u64 space][32-byte owner]
    if (data.length < 52) throw new Error("CreateAccount data too short");

    const lamports = Number(readU64LE(data, 4));
    const space = Number(readU64LE(data, 12));
    const owner = readPubkeyBase58(data, 20);

    const payerMeta = accounts[0];
    const newAccMeta = accounts[1];

    if (!payerMeta.isSigner) throw new Error("Payer must be a signer");
    if (!newAccMeta.isSigner)
      throw new Error("New account must be a signer");

    const payerAcc = mustGet(payerMeta.pubkey, "payer");
    if (payerAcc.lamports < lamports)
      throw new Error(
        `Insufficient funds: payer has ${payerAcc.lamports}, needs ${lamports}`
      );

    const existing = ledger.get(newAccMeta.pubkey);
    if (existing && (existing.lamports > 0 || existing.data.length > 0)) {
      throw new Error(`Account already exists: ${newAccMeta.pubkey}`);
    }

    payerAcc.lamports -= lamports;
    ledger.set(newAccMeta.pubkey, {
      lamports,
      owner,
      data: Buffer.alloc(space),
      executable: false,
    });
  } else if (disc === 2) {
    // ── Transfer ─────────────────────────────────────────────────────────────
    // data: [u32 disc=2][u64 lamports]
    if (data.length < 12) throw new Error("Transfer data too short");

    const lamports = Number(readU64LE(data, 4));
    const fromMeta = accounts[0];
    const toMeta = accounts[1];

    if (!fromMeta.isSigner) throw new Error("Source account must be a signer");

    const fromAcc = mustGet(fromMeta.pubkey, "source");
    if (fromAcc.lamports < lamports)
      throw new Error(
        `Insufficient funds: source has ${fromAcc.lamports}, needs ${lamports}`
      );

    fromAcc.lamports -= lamports;

    let toAcc = ledger.get(toMeta.pubkey);
    if (!toAcc) {
      toAcc = {
        lamports: 0,
        owner: SYSTEM_PROGRAM_ID,
        data: Buffer.alloc(0),
        executable: false,
      };
      ledger.set(toMeta.pubkey, toAcc);
    }
    toAcc.lamports += lamports;
  } else if (disc === 1) {
    // ── Assign ───────────────────────────────────────────────────────────────
    // data: [u32 disc=1][32-byte owner]
    if (data.length < 36) throw new Error("Assign data too short");
    const newOwner = readPubkeyBase58(data, 4);
    const accMeta = accounts[0];
    if (!accMeta.isSigner) throw new Error("Account must be a signer");
    let acc = ledger.get(accMeta.pubkey);
    if (!acc) {
      acc = { lamports: 0, owner: SYSTEM_PROGRAM_ID, data: Buffer.alloc(0), executable: false };
      ledger.set(accMeta.pubkey, acc);
    }
    acc.owner = newOwner;
  } else if (disc === 8) {
    // ── Allocate ─────────────────────────────────────────────────────────────
    // data: [u32 disc=8][u64 space]
    if (data.length < 12) throw new Error("Allocate data too short");
    const space = Number(readU64LE(data, 4));
    const accMeta = accounts[0];
    if (!accMeta.isSigner) throw new Error("Account must be a signer");
    let acc = ledger.get(accMeta.pubkey);
    if (!acc) {
      acc = { lamports: 0, owner: SYSTEM_PROGRAM_ID, data: Buffer.alloc(0), executable: false };
      ledger.set(accMeta.pubkey, acc);
    }
    if (acc.data.length > 0) throw new Error("Account already has data");
    acc.data = Buffer.alloc(space);
  } else {
    throw new Error(`Unknown System Program instruction discriminator: ${disc}`);
  }
}

// ─── SPL TOKEN PROGRAM ────────────────────────────────────────────────────────

function executeTokenInstruction(
  accounts: AccountMeta[],
  data: Buffer
): void {
  if (data.length < 1) throw new Error("Token instruction data too short");
  const disc = data[0];

  switch (disc) {
    case 0: // InitializeMint (same as InitializeMint2 but accounts include rent sysvar)
    case 20: {
      // ── InitializeMint2 ───────────────────────────────────────────────────
      // data: [u8 disc=20][u8 decimals][32 mintAuthority][u8 hasFreezeAuth][32 freezeAuthority]
      if (data.length < 35)
        throw new Error("InitializeMint2 data too short");

      const mintMeta = accounts[0];
      const mintAcc = mustGet(mintMeta.pubkey, "mint");
      if (mintAcc.data.length < 82)
        throw new Error("Mint account too small for mint data");
      if (mintAcc.data[45] !== 0)
        throw new Error("Mint already initialized");

      const decimals = data[1];
      const mintAuthority = data.slice(2, 34); // 32 bytes
      const hasFreezeAuth = data[34] !== 0;

      const d = mintAcc.data;
      writeU32LE(d, 0, 1); // mintAuthorityOption = Some
      mintAuthority.copy(d, 4); // mintAuthority
      writeU64LE(d, 36, 0n); // supply = 0
      d[44] = decimals; // decimals
      d[45] = 1; // isInitialized = true

      if (hasFreezeAuth && data.length >= 67) {
        writeU32LE(d, 46, 1); // freezeAuthorityOption = Some
        data.slice(35, 67).copy(d, 50); // freezeAuthority
      } else {
        writeU32LE(d, 46, 0); // freezeAuthorityOption = None
        Buffer.alloc(32).copy(d, 50);
      }

      mintAcc.owner = TOKEN_PROGRAM_ID;
      break;
    }

    case 1: {
      // ── InitializeAccount (disc=1) ──────────────────────────────────────
      // data: [u8 disc=1] — owner comes from accounts[2]
      // accounts: [tokenAccount, mint, owner, rent_sysvar]
      const tokenMeta1 = accounts[0];
      const mintMeta1 = accounts[1];
      const ownerPubkey1 = accounts[2].pubkey;

      const tokenAcc1 = mustGet(tokenMeta1.pubkey, "token account");
      if (tokenAcc1.data.length < 165)
        throw new Error("Token account too small");
      if (tokenAcc1.data[108] !== 0)
        throw new Error("Token account already initialized");

      initTokenAccountData(tokenAcc1.data, mintMeta1.pubkey, ownerPubkey1);
      tokenAcc1.owner = TOKEN_PROGRAM_ID;
      break;
    }

    case 17: // InitializeAccount2 (same data layout as InitializeAccount3)
    case 18: {
      // ── InitializeAccount3 ────────────────────────────────────────────────
      // data: [u8 disc=18][32-byte owner]
      if (data.length < 33)
        throw new Error("InitializeAccount3 data too short");

      const tokenMeta = accounts[0];
      const mintMeta = accounts[1];
      const ownerPubkey = readPubkeyBase58(data, 1);

      const tokenAcc = mustGet(tokenMeta.pubkey, "token account");
      if (tokenAcc.data.length < 165)
        throw new Error("Token account too small");
      if (tokenAcc.data[108] !== 0)
        throw new Error("Token account already initialized");

      initTokenAccountData(tokenAcc.data, mintMeta.pubkey, ownerPubkey);
      tokenAcc.owner = TOKEN_PROGRAM_ID;
      break;
    }

    case 7: {
      // ── MintTo ────────────────────────────────────────────────────────────
      // data: [u8 disc=7][u64 amount LE]
      if (data.length < 9) throw new Error("MintTo data too short");
      const amount = readU64LE(data, 1);

      const mintMeta = accounts[0];
      const destMeta = accounts[1];
      const authorityMeta = accounts[2];

      if (!authorityMeta.isSigner)
        throw new Error("Mint authority must be a signer");

      const mintAcc = mustGetMint(mintMeta.pubkey);
      const storedAuthority = readPubkeyBase58(mintAcc.data, 4);
      if (storedAuthority !== authorityMeta.pubkey)
        throw new Error(
          `Invalid mint authority: expected ${storedAuthority}, got ${authorityMeta.pubkey}`
        );

      const destAcc = mustGetTokenAccount(destMeta.pubkey);
      const srcMint = readPubkeyBase58(destAcc.data, 0);
      if (srcMint !== mintMeta.pubkey)
        throw new Error("Destination token account mint mismatch");

      writeU64LE(destAcc.data, 64, readU64LE(destAcc.data, 64) + amount);
      writeU64LE(mintAcc.data, 36, readU64LE(mintAcc.data, 36) + amount);
      break;
    }

    case 3: {
      // ── Transfer ──────────────────────────────────────────────────────────
      // data: [u8 disc=3][u64 amount LE]
      // accounts: [source, destination, owner]
      if (data.length < 9) throw new Error("Token Transfer data too short");
      const amount = readU64LE(data, 1);

      const srcMeta = accounts[0];
      const dstMeta = accounts[1];
      const ownerMeta = accounts[2];

      if (!ownerMeta.isSigner) throw new Error("Owner must be a signer");

      const srcAcc = mustGetTokenAccount(srcMeta.pubkey);
      const dstAcc = mustGetTokenAccount(dstMeta.pubkey);

      const srcOwner = readPubkeyBase58(srcAcc.data, 32);
      if (srcOwner !== ownerMeta.pubkey)
        throw new Error(
          `Invalid token account owner: expected ${srcOwner}, got ${ownerMeta.pubkey}`
        );

      const srcAmount = readU64LE(srcAcc.data, 64);
      if (srcAmount < amount)
        throw new Error(
          `Insufficient token balance: has ${srcAmount}, needs ${amount}`
        );

      writeU64LE(srcAcc.data, 64, srcAmount - amount);
      writeU64LE(dstAcc.data, 64, readU64LE(dstAcc.data, 64) + amount);
      break;
    }

    case 12: {
      // ── TransferChecked ───────────────────────────────────────────────────
      // data: [u8 disc=12][u64 amount LE][u8 decimals]
      // accounts: [source, mint, destination, owner]
      if (data.length < 10)
        throw new Error("TransferChecked data too short");
      const amount = readU64LE(data, 1);
      const decimals = data[9];

      const srcMeta = accounts[0];
      const mintMeta = accounts[1];
      const dstMeta = accounts[2];
      const ownerMeta = accounts[3];

      if (!ownerMeta.isSigner) throw new Error("Owner must be a signer");

      const mintAcc = mustGetMint(mintMeta.pubkey);
      if (mintAcc.data[44] !== decimals)
        throw new Error(
          `Decimals mismatch: mint has ${mintAcc.data[44]}, got ${decimals}`
        );

      const srcAcc = mustGetTokenAccount(srcMeta.pubkey);
      const dstAcc = mustGetTokenAccount(dstMeta.pubkey);

      const srcOwner = readPubkeyBase58(srcAcc.data, 32);
      if (srcOwner !== ownerMeta.pubkey)
        throw new Error(
          `Invalid token account owner: expected ${srcOwner}, got ${ownerMeta.pubkey}`
        );

      const srcAmount = readU64LE(srcAcc.data, 64);
      if (srcAmount < amount)
        throw new Error(
          `Insufficient token balance: has ${srcAmount}, needs ${amount}`
        );

      writeU64LE(srcAcc.data, 64, srcAmount - amount);
      writeU64LE(dstAcc.data, 64, readU64LE(dstAcc.data, 64) + amount);
      break;
    }

    case 8: {
      // ── Burn ──────────────────────────────────────────────────────────────
      // data: [u8 disc=8][u64 amount LE]
      // accounts: [tokenAccount, mint, owner]
      if (data.length < 9) throw new Error("Burn data too short");
      const amount = readU64LE(data, 1);

      const tokenMeta = accounts[0];
      const mintMeta = accounts[1];
      const ownerMeta = accounts[2];

      if (!ownerMeta.isSigner) throw new Error("Owner must be a signer");

      const tokenAcc = mustGetTokenAccount(tokenMeta.pubkey);
      const mintAcc = mustGetMint(mintMeta.pubkey);

      const tokenOwner = readPubkeyBase58(tokenAcc.data, 32);
      if (tokenOwner !== ownerMeta.pubkey)
        throw new Error(
          `Invalid token account owner: expected ${tokenOwner}, got ${ownerMeta.pubkey}`
        );

      const currentAmount = readU64LE(tokenAcc.data, 64);
      if (currentAmount < amount)
        throw new Error(
          `Insufficient token balance: has ${currentAmount}, needs ${amount}`
        );

      const currentSupply = readU64LE(mintAcc.data, 36);
      writeU64LE(tokenAcc.data, 64, currentAmount - amount);
      writeU64LE(mintAcc.data, 36, currentSupply - amount);
      break;
    }

    case 9: {
      // ── CloseAccount ──────────────────────────────────────────────────────
      // accounts: [account, destination, owner]
      const tokenMeta = accounts[0];
      const destMeta = accounts[1];
      const ownerMeta = accounts[2];

      if (!ownerMeta.isSigner) throw new Error("Owner must be a signer");

      const tokenAcc = mustGetTokenAccount(tokenMeta.pubkey);
      const tokenOwner = readPubkeyBase58(tokenAcc.data, 32);
      if (tokenOwner !== ownerMeta.pubkey)
        throw new Error(
          `Invalid token account owner: expected ${tokenOwner}, got ${ownerMeta.pubkey}`
        );

      const tokenAmount = readU64LE(tokenAcc.data, 64);
      if (tokenAmount !== 0n)
        throw new Error(
          `Token account balance must be 0 before closing, has ${tokenAmount}`
        );

      let destAcc = ledger.get(destMeta.pubkey);
      if (!destAcc) {
        destAcc = {
          lamports: 0,
          owner: SYSTEM_PROGRAM_ID,
          data: Buffer.alloc(0),
          executable: false,
        };
        ledger.set(destMeta.pubkey, destAcc);
      }
      destAcc.lamports += tokenAcc.lamports;
      ledger.delete(tokenMeta.pubkey);
      break;
    }

    default:
      throw new Error(`Unknown SPL Token instruction discriminator: ${disc}`);
  }
}

// ─── ATA PROGRAM ──────────────────────────────────────────────────────────────

function executeAtaInstruction(accounts: AccountMeta[], data: Buffer): void {
  // disc=0 (Create) or empty data → idempotent-create uses disc=1 but we handle both
  const disc = data.length > 0 ? data[0] : 0;
  if (disc !== 0 && disc !== 1)
    throw new Error(`Unknown ATA instruction discriminator: ${disc}`);

  // accounts: [payer, ata, owner, mint, systemProgram, tokenProgram, ...]
  const payerMeta = accounts[0];
  const ataMeta = accounts[1];
  const ownerMeta = accounts[2];
  const mintMeta = accounts[3];

  if (!payerMeta.isSigner) throw new Error("Payer must be a signer");

  // Derive the expected ATA address
  const ownerPk = new PublicKey(ownerMeta.pubkey);
  const mintPk = new PublicKey(mintMeta.pubkey);
  const tokenProgramPk = new PublicKey(TOKEN_PROGRAM_ID);
  const ataProgramPk = new PublicKey(ATA_PROGRAM_ID);

  const [derivedAta] = PublicKey.findProgramAddressSync(
    [ownerPk.toBytes(), tokenProgramPk.toBytes(), mintPk.toBytes()],
    ataProgramPk
  );

  if (derivedAta.toBase58() !== ataMeta.pubkey) {
    throw new Error(
      `Derived ATA ${derivedAta.toBase58()} does not match provided account ${ataMeta.pubkey}`
    );
  }

  // For idempotent create (disc=1): skip if already exists and is a valid token account
  const existing = ledger.get(ataMeta.pubkey);
  if (existing && existing.data.length === 165 && existing.owner === TOKEN_PROGRAM_ID) {
    if (disc === 1) return; // idempotent — already initialized, succeed silently
    throw new Error(`ATA already exists: ${ataMeta.pubkey}`);
  }

  const rentLamports = rentExemptBalance(165);
  const payerAcc = mustGet(payerMeta.pubkey, "payer");
  if (payerAcc.lamports < rentLamports)
    throw new Error(
      `Insufficient funds for ATA creation: payer has ${payerAcc.lamports}, needs ${rentLamports}`
    );

  payerAcc.lamports -= rentLamports;

  const ataData = Buffer.alloc(165);
  initTokenAccountData(ataData, mintMeta.pubkey, ownerMeta.pubkey);

  ledger.set(ataMeta.pubkey, {
    lamports: rentLamports,
    owner: TOKEN_PROGRAM_ID,
    data: ataData,
    executable: false,
  });
}

// ─── Instruction Dispatcher ───────────────────────────────────────────────────

export function dispatchInstruction(
  programId: string,
  accounts: AccountMeta[],
  data: Buffer
): void {
  switch (programId) {
    case SYSTEM_PROGRAM_ID:
      executeSystemInstruction(accounts, data);
      break;
    case TOKEN_PROGRAM_ID:
      executeTokenInstruction(accounts, data);
      break;
    case ATA_PROGRAM_ID:
      executeAtaInstruction(accounts, data);
      break;
    // Silently skip known no-op programs (Compute Budget, etc.)
    default:
      // Unknown programs: skip silently so compute-budget instructions don't break things
      break;
  }
}
