import express, { Request, Response } from "express";
import bs58 from "bs58";
import { randomBytes } from "crypto";
import {
  ledger,
  getSlot,
  getBlockHeight,
  generateBlockhash,
  processedSigs,
  rentExemptBalance,
  readU64LE,
  readPubkeyBase58,
  Account,
} from "./state";
import {
  TOKEN_PROGRAM_ID,
  SYSTEM_PROGRAM_ID,
  getTokenAmount,
  getTokenOwner,
  getTokenMint,
  getMintDecimals,
} from "./programs";
import { processTransaction } from "./transactions";

const app = express();

// Parse JSON body — on failure, store the error so we can return a JSON-RPC error
app.use((req: Request, res: Response, next: any) => {
  express.json({ limit: "10mb" })(req, res, (err: any) => {
    if (err) {
      // Malformed JSON
      return res.status(200).json({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid request: malformed JSON" },
      });
    }
    next();
  });
});

// ─── JSON-RPC Helpers ─────────────────────────────────────────────────────────

function rpcOk(id: unknown, result: unknown) {
  return { jsonrpc: "2.0", id, result };
}

function rpcErr(id: unknown, code: number, message: string) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function ctx() {
  return { slot: getSlot() };
}

function formatAccountInfo(account: Account) {
  return {
    data: [account.data.toString("base64"), "base64"],
    executable: account.executable,
    lamports: account.lamports,
    owner: account.owner,
    rentEpoch: 0,
  };
}

// ─── RPC Method Handlers ──────────────────────────────────────────────────────

function handle_getVersion() {
  return { "solana-core": "1.18.0", "feature-set": 3241752014 };
}

function handle_getSlot() {
  return getSlot();
}

function handle_getBlockHeight() {
  return getBlockHeight();
}

function handle_getHealth() {
  return "ok";
}

function handle_getLatestBlockhash(_params: unknown[]) {
  const blockhash = generateBlockhash();
  return {
    context: ctx(),
    value: {
      blockhash,
      lastValidBlockHeight: getBlockHeight() + 150,
    },
  };
}

function handle_getBalance(params: unknown[]) {
  const pubkey = params[0] as string;
  if (!pubkey || typeof pubkey !== "string") {
    throw { code: -32602, message: "Invalid params: expected pubkey string" };
  }
  const account = ledger.get(pubkey);
  return { context: ctx(), value: account ? account.lamports : 0 };
}

function handle_getAccountInfo(params: unknown[]) {
  const pubkey = params[0] as string;
  if (!pubkey || typeof pubkey !== "string") {
    throw { code: -32602, message: "Invalid params: expected pubkey string" };
  }
  const account = ledger.get(pubkey);
  return {
    context: ctx(),
    value: account ? formatAccountInfo(account) : null,
  };
}

function handle_getMinimumBalanceForRentExemption(params: unknown[]) {
  const dataSize = typeof params[0] === "number" ? params[0] : 0;
  return rentExemptBalance(dataSize);
}

function handle_getTokenAccountBalance(params: unknown[]) {
  const pubkey = params[0] as string;
  if (!pubkey || typeof pubkey !== "string") {
    throw { code: -32602, message: "Invalid params: expected pubkey string" };
  }

  const account = ledger.get(pubkey);
  if (!account) {
    throw { code: -32602, message: `Account not found: ${pubkey}` };
  }
  if (account.data.length !== 165 || account.owner !== TOKEN_PROGRAM_ID) {
    throw { code: -32602, message: `Not a token account: ${pubkey}` };
  }
  if (account.data[108] !== 1) {
    throw { code: -32602, message: `Token account not initialized: ${pubkey}` };
  }

  const amount = getTokenAmount(account.data);
  const mintPubkey = getTokenMint(account.data);
  const mintAcc = ledger.get(mintPubkey);
  const decimals =
    mintAcc && mintAcc.data.length >= 82 ? getMintDecimals(mintAcc.data) : 0;

  const amountNum = Number(amount);
  const uiAmount = decimals > 0 ? amountNum / Math.pow(10, decimals) : amountNum;
  return {
    context: ctx(),
    value: {
      amount: amount.toString(),
      decimals,
      uiAmount,
      uiAmountString: uiAmount.toString(),
    },
  };
}

function handle_getTokenAccountsByOwner(params: unknown[]) {
  const ownerPubkey = params[0] as string;
  const filter = params[1] as { mint?: string; programId?: string } | undefined;

  if (!ownerPubkey || typeof ownerPubkey !== "string") {
    throw { code: -32602, message: "Invalid params: expected owner pubkey" };
  }

  const results: Array<{ pubkey: string; account: ReturnType<typeof formatAccountInfo> }> = [];

  for (const [pubkey, account] of ledger.entries()) {
    // Must be a token program-owned 165-byte account in initialized state
    if (
      account.owner !== TOKEN_PROGRAM_ID ||
      account.data.length !== 165 ||
      account.data[108] !== 1
    ) {
      continue;
    }

    // token account owner field must match the requested owner
    const tokenOwner = getTokenOwner(account.data);
    if (tokenOwner !== ownerPubkey) continue;

    // Apply optional filter
    if (filter?.mint) {
      const tokenMint = getTokenMint(account.data);
      if (tokenMint !== filter.mint) continue;
    } else if (filter?.programId) {
      // filter by owning program — all token accounts are owned by TOKEN_PROGRAM_ID
      if (account.owner !== filter.programId) continue;
    }

    results.push({ pubkey, account: formatAccountInfo(account) });
  }

  return { context: ctx(), value: results };
}

function handle_requestAirdrop(params: unknown[]) {
  const pubkey = params[0] as string;
  const lamports = Number(params[1]);

  if (!pubkey || typeof pubkey !== "string") {
    throw { code: -32602, message: "Invalid params: expected pubkey string" };
  }
  if (!Number.isFinite(lamports) || lamports <= 0) {
    throw { code: -32602, message: "Invalid params: lamports must be a positive number" };
  }

  let account = ledger.get(pubkey);
  if (!account) {
    account = {
      lamports: 0,
      owner: SYSTEM_PROGRAM_ID,
      data: Buffer.alloc(0),
      executable: false,
    };
    ledger.set(pubkey, account);
  }
  account.lamports += lamports;

  const sig = bs58.encode(Buffer.from(randomBytes(64)));
  processedSigs.set(sig, {
    slot: getSlot(),
    err: null,
    confirmations: null,
    confirmationStatus: "confirmed",
  });
  return sig;
}

function handle_sendTransaction(params: unknown[]) {
  const encodedTx = params[0] as string;
  if (!encodedTx || typeof encodedTx !== "string") {
    throw { code: -32602, message: "Invalid params: expected base64 transaction" };
  }
  // processTransaction throws Error on failure — caught below as -32003
  return processTransaction(encodedTx);
}

function handle_getSignatureStatuses(params: unknown[]) {
  const sigs = (params[0] as string[]) ?? [];
  const statuses = sigs.map((sig) => processedSigs.get(sig) ?? null);
  return { context: ctx(), value: statuses };
}

// ─── Method Registry ──────────────────────────────────────────────────────────

type Handler = (params: unknown[]) => unknown;

const handlers: Record<string, Handler> = {
  getVersion: handle_getVersion,
  getSlot: handle_getSlot,
  getBlockHeight: handle_getBlockHeight,
  getHealth: handle_getHealth,
  getLatestBlockhash: handle_getLatestBlockhash,
  getBalance: handle_getBalance,
  getAccountInfo: handle_getAccountInfo,
  getMinimumBalanceForRentExemption: handle_getMinimumBalanceForRentExemption,
  getTokenAccountBalance: handle_getTokenAccountBalance,
  getTokenAccountsByOwner: handle_getTokenAccountsByOwner,
  requestAirdrop: handle_requestAirdrop,
  sendTransaction: handle_sendTransaction,
  getSignatureStatuses: handle_getSignatureStatuses,
};

// ─── JSON-RPC Endpoint ────────────────────────────────────────────────────────

app.post("/", (req: Request, res: Response) => {
  const body = req.body;

  // Basic JSON-RPC 2.0 envelope validation
  if (
    !body ||
    typeof body !== "object" ||
    body.jsonrpc !== "2.0" ||
    typeof body.method !== "string"
  ) {
    return res.json(rpcErr(body?.id ?? null, -32600, "Invalid request"));
  }

  const { id, method, params = [] } = body;
  const handler = handlers[method];

  if (!handler) {
    return res.json(rpcErr(id, -32601, `Method not found: ${method}`));
  }

  const paramArray: unknown[] = Array.isArray(params) ? params : [];

  try {
    const result = handler(paramArray);
    return res.json(rpcOk(id, result));
  } catch (e: unknown) {
    // Structured error thrown by a handler (e.g. { code: -32602, message: '...' })
    if (
      e !== null &&
      typeof e === "object" &&
      "code" in e &&
      "message" in e
    ) {
      const { code, message } = e as { code: number; message: string };
      return res.json(rpcErr(id, code, message));
    }
    // Unstructured Error — most likely a transaction failure
    const msg = e instanceof Error ? e.message : String(e);
    return res.json(rpcErr(id, -32003, msg));
  }
});

// ─── Start Server ─────────────────────────────────────────────────────────────

// Catch-all error handler for any unhandled errors
app.use((err: any, _req: Request, res: Response, _next: any) => {
  return res.status(200).json({
    jsonrpc: "2.0",
    id: null,
    error: { code: -32600, message: "Invalid request" },
  });
});

const PORT = 3000;
app.listen(PORT, () => {
  console.log(`Mini Solana Validator running on port ${PORT}`);
});
