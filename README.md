# Mini Solana Validator

An in-memory Solana-compatible JSON-RPC server built with TypeScript and Express. Implements a subset of the Solana RPC API with transaction processing, Ed25519 signature verification, and program execution — all without a real blockchain.

Built for the **Superteam India Fellowship** contest (Problem 2: Mini Solana Validator).

## Features

- **13 JSON-RPC methods** — full compatibility with the Solana RPC spec subset
- **3 on-chain programs** — System Program, SPL Token Program, Associated Token Account Program
- **Transaction processing** — base64 deserialization, blockhash validation, Ed25519 signature verification, atomic execution with rollback
- **In-memory ledger** — accounts, balances, token mints, and token accounts stored in a `Map`

### Supported RPC Methods

| Method | Description |
|--------|-------------|
| `getVersion` | Returns validator version |
| `getSlot` | Current slot number |
| `getBlockHeight` | Current block height |
| `getHealth` | Health check (`"ok"`) |
| `getLatestBlockhash` | Generate and return a new blockhash |
| `getBalance` | SOL balance for a pubkey |
| `getAccountInfo` | Full account data (base64-encoded) |
| `getMinimumBalanceForRentExemption` | Rent-exempt minimum for a given data size |
| `getTokenAccountBalance` | SPL token balance with decimals |
| `getTokenAccountsByOwner` | All token accounts for an owner |
| `requestAirdrop` | Airdrop SOL to a pubkey |
| `sendTransaction` | Submit and execute a signed transaction |
| `getSignatureStatuses` | Status of submitted transaction signatures |

### Supported Programs

- **System Program** (`11111111111111111111111111111111`) — CreateAccount, Assign, Transfer, Allocate
- **SPL Token Program** (`TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA`) — InitializeMint, InitializeAccount, MintTo, Transfer, TransferChecked, Burn, CloseAccount
- **Associated Token Account Program** (`ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL`) — Create, CreateIdempotent

## Getting Started

### Prerequisites

- Node.js v18+
- npm

### Install & Run

```bash
npm install
npm start
```

The server starts on **http://localhost:3000** and accepts JSON-RPC POST requests.

### Example Request

```bash
curl -X POST http://localhost:3000 \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"getVersion","params":[]}'
```

Response:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "result": { "solana-core": "1.18.0", "feature-set": 3241752014 }
}
```

## Project Structure

```
src/
  state.ts          # In-memory ledger, accounts, counters, binary helpers
  programs.ts       # System, SPL Token, and ATA program execution
  transactions.ts   # Transaction deserialization, verification, and dispatch
  index.ts          # Express server and JSON-RPC method handlers
```

## Tech Stack

- **TypeScript** + **tsx** — zero-config TS execution
- **Express** — HTTP server
- **@solana/web3.js** — transaction deserialization and PublicKey utilities
- **tweetnacl** — Ed25519 signature verification
- **bs58** — Base58 encoding/decoding
