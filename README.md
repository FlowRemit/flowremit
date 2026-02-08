# FlowRemit

Autonomous international payroll system on Flow blockchain using **native Flow Scheduled Transactions** — eliminating the need for external cron jobs and making payments truly autonomous and decentralized.

**3-second payments. Zero platform fees. 100% on-chain automation.**

## Architecture

```
┌─────────────────────────────────────────────────────────────┐
│                      COMPANY ADMIN                          │
└───────────────────────┬─────────────────────────────────────┘
                        │ 1. Upload CSV + Set Schedule
                        ▼
┌─────────────────────────────────────────────────────────────┐
│                   NEXT.JS FRONTEND                          │
│  CSV Parser · Schedule Config · Payment Dashboard           │
└───────────────────────┬─────────────────────────────────────┘
                        │ 2. POST /api/payments
                        ▼
┌─────────────────────────────────────────────────────────────┐
│                   BACKEND API (Next.js)                     │
│  Construct transactions · Sign · Submit to Flow             │
└───────────────────────┬─────────────────────────────────────┘
                        │ 3. SchedulePayroll transaction
                        ▼
┌─────────────────────────────────────────────────────────────┐
│               FLOW BLOCKCHAIN (TESTNET)                     │
│                                                             │
│  ┌───────────────────────────────────────────────────────┐  │
│  │  FlowTransactionSchedulerUtils.Manager                │  │
│  │  Stores handler capability + schedules transactions   │  │
│  └──────────────────────┬────────────────────────────────┘  │
│                         │ 4. At scheduled time              │
│                         ▼                                   │
│  ┌───────────────────────────────────────────────────────┐  │
│  │  PaymentHandler.executeTransaction()                  │  │
│  │  • Executor: distributes FLOW to all contractors      │  │
│  │  • Keeper: schedules NEXT payment (recursive)         │  │
│  │  • Emits PayrollExecuted event                        │  │
│  └──────────────────────┬────────────────────────────────┘  │
│                         │ 5. Events emitted                 │
└─────────────────────────┼───────────────────────────────────┘
                          │ 6. Sync events
                          ▼
┌─────────────────────────────────────────────────────────────┐
│  Backend syncs state · PostgreSQL updated · UI refreshes    │
└─────────────────────────────────────────────────────────────┘
```

## How It Works

1. Company connects their Flow wallet and initializes on-chain resources (Treasury + PaymentHandler + Manager)
2. Company deposits FLOW tokens into their treasury contract
3. Company uploads a CSV of contractors (email, wallet, amount) and configures a schedule
4. The `SchedulePayroll` transaction registers contractors, estimates fees, and calls `Manager.schedule()` with both executor and keeper transactions
5. **At the scheduled time, the Flow network automatically executes the PaymentHandler** — no cron jobs, no backend polling
6. The executor distributes payments to all contractors in ~3 seconds
7. The keeper automatically schedules the next cycle (recursive scheduling)
8. The UI syncs on-chain state for real-time dashboard updates

### Keeper/Executor Pattern

FlowRemit uses the same fault-tolerant pattern as FlowCron:

- **Executor**: Runs the actual payroll logic (withdraw from treasury, transfer to contractors)
- **Keeper**: Runs 1 second after the executor to schedule the next cycle

This separation ensures that if the executor fails (e.g., insufficient balance), the keeper still schedules the next cycle, preventing the schedule from dying.

## Tech Stack

| Component | Technology |
|-----------|-----------|
| Frontend | Next.js 16, React 19, TailwindCSS 4 |
| Backend | Next.js API Routes |
| Blockchain | Flow Testnet, Cadence 1.0 |
| Scheduling | Flow Native Scheduled Transactions |
| Database | PostgreSQL via Prisma 6 |
| Signing | ECDSA P-256 (server-side) |
| Auth | Flow wallet (FCL) |

## Project Structure

```
flowremit/
├── app/
│   ├── page.tsx                    # Landing + dashboard UI
│   ├── layout.tsx                  # Root layout
│   ├── globals.css                 # Tailwind imports
│   └── api/payments/route.ts       # Payment management API
├── lib/
│   ├── flow.ts                     # Flow blockchain client (FCL + server signing)
│   └── db.ts                       # Prisma database client
├── contracts/
│   ├── FlowRemit.cdc               # Treasury + contractor registry contract
│   └── PaymentHandler.cdc          # Scheduled transaction handler contract
├── transactions/
│   ├── InitPaymentHandler.cdc      # Initialize on-chain resources
│   └── SchedulePayroll.cdc         # Schedule recurring payroll
└── prisma/
    └── schema.prisma               # Database schema
```

## Quick Start

### Prerequisites

- Node.js 18+
- PostgreSQL database
- Flow CLI (`brew install flow-cli` or [install guide](https://developers.flow.com/build/tools/flow-cli))
- Flow testnet account with FLOW tokens

### 1. Clone and Install

```bash
git clone https://github.com/FlowRemit/flowremit.git
cd flowremit
npm install
```

### 2. Configure Environment

```bash
cp .env.example .env
# Edit .env with your values
```

Required variables:
- `DATABASE_URL` — PostgreSQL connection string
- `FLOW_PRIVATE_KEY` — Hex-encoded private key for your Flow account
- `FLOW_ACCOUNT_ADDRESS` — Your Flow testnet address (0x...)
- `FLOW_REMIT_CONTRACT_ADDRESS` — Address where FlowRemit.cdc is deployed
- `PAYMENT_HANDLER_CONTRACT_ADDRESS` — Address where PaymentHandler.cdc is deployed

### 3. Set Up Database

```bash
npx prisma db push
```

### 4. Deploy Cadence Contracts

```bash
# Initialize Flow project
flow init

# Deploy contracts to testnet
flow project deploy --network testnet
```

You need to add contract deployment configuration to `flow.json`:

```json
{
  "contracts": {
    "FlowRemit": "./contracts/FlowRemit.cdc",
    "PaymentHandler": "./contracts/PaymentHandler.cdc"
  },
  "deployments": {
    "testnet": {
      "your-account": ["FlowRemit", "PaymentHandler"]
    }
  }
}
```

### 5. Run Development Server

```bash
npm run dev
```

Open [http://localhost:3000](http://localhost:3000).

## Contract Deployment

### Deploy to Flow Testnet

```bash
# 1. Deploy FlowRemit contract
flow accounts add-contract FlowRemit ./contracts/FlowRemit.cdc \
  --network testnet --signer your-account

# 2. Deploy PaymentHandler contract
flow accounts add-contract PaymentHandler ./contracts/PaymentHandler.cdc \
  --network testnet --signer your-account
```

### Initialize Payment Handler

```bash
flow transactions send ./transactions/InitPaymentHandler.cdc \
  --network testnet --signer your-account
```

### Schedule a Test Payment

```bash
# Schedule payroll for 2 contractors, monthly on the 15th at 9:00 UTC
flow transactions send ./transactions/SchedulePayroll.cdc \
  --network testnet --signer your-account \
  --args-json '[
    {"type":"Array","value":[
      {"type":"Address","value":"0xCONTRACTOR1"},
      {"type":"Address","value":"0xCONTRACTOR2"}
    ]},
    {"type":"Array","value":[
      {"type":"UFix64","value":"100.00000000"},
      {"type":"UFix64","value":"150.00000000"}
    ]},
    {"type":"UInt8","value":"2"},
    {"type":"String","value":"0 9 15 * *"},
    {"type":"UInt64","value":"10000"},
    {"type":"UInt64","value":"5000"}
  ]'
```

## API Reference

### POST /api/payments

Actions: `init`, `schedule`, `cancel`, `deposit`, `sync`

**Initialize handler:**
```json
{ "action": "init", "companyWallet": "0x...", "companyName": "Acme Corp" }
```

**Schedule payroll:**
```json
{
  "action": "schedule",
  "companyWallet": "0x...",
  "contractors": [
    { "email": "alice@example.com", "wallet": "0x...", "amount": 100 }
  ],
  "frequency": "MONTHLY",
  "cronExpression": "0 9 15 * *"
}
```

**Deposit FLOW:**
```json
{ "action": "deposit", "companyWallet": "0x...", "amount": 1000 }
```

**Cancel schedule:**
```json
{ "action": "cancel", "scheduleId": "clx..." }
```

### GET /api/payments

Query parameters:
- `?action=schedules&wallet=0x...` — List all schedules
- `?action=history&wallet=0x...` — Payment history
- `?action=contractors&wallet=0x...` — Contractor list
- `?action=treasury&wallet=0x...` — On-chain treasury state
- `?action=next&wallet=0x...` — Next payment info

### DELETE /api/payments

- `?scheduleId=clx...` — Cancel a schedule

## Cadence Contracts

### FlowRemit.cdc

- **Treasury resource**: Holds FLOW tokens, manages contractor registry
- **ContractorInfo**: Stores wallet, email, payment amount per period
- **PaymentRecord**: Logs each payment attempt with success/failure
- **ScheduleInfo**: Tracks active on-chain schedules
- **Access control**: `Admin` entitlement for management, `Withdraw` for payment execution
- **Events**: `FundsDeposited`, `PaymentExecuted`, `PaymentFailed`, `InsufficientBalance`, etc.

### PaymentHandler.cdc

- Implements `FlowTransactionScheduler.TransactionHandler` interface
- Uses FlowCron keeper/executor dual-mode pattern
- **Executor mode**: Borrows treasury, calls `executePayroll()`, distributes to all contractors
- **Keeper mode**: Calculates next cron tick, estimates fees, schedules next executor+keeper cycle
- Stores capabilities for treasury access, fee payment, and scheduler manager
- Emits `PayrollExecuted`, `PayrollScheduled`, `PayrollScheduleFailed` events

## Comparison: Flow Scheduled Transactions vs. Traditional Cron

| Feature | FlowRemit (Scheduled Tx) | Traditional Cron |
|---------|--------------------------|------------------|
| Backend required | No | Yes (always-on server) |
| Single point of failure | None (decentralized) | Server downtime = missed payments |
| Cost | Minimal FLOW fees | Server hosting + monitoring |
| Transparency | Fully on-chain, auditable | Opaque backend logic |
| Reliability | Protocol-guaranteed execution | Depends on infra health |
| Recurring setup | Self-scheduling (recursive) | External cron configuration |
| Failure handling | Keeper/executor isolation | Manual retry logic |

## Troubleshooting

**"Treasury not found"**: Run the `init` action first to create on-chain resources.

**"Insufficient FLOW for fees"**: Ensure your account has enough FLOW tokens to cover scheduling fees. Each schedule requires fees for both executor and keeper transactions.

**"Cannot determine next execution time"**: Check that your cron expression is valid (5 fields: minute hour day-of-month month day-of-week).

**Build errors**: Run `npx prisma generate` after changing the schema. Ensure `DATABASE_URL` is set in `.env`.

**Payment failures**: Check the on-chain events and payment history. Common causes: contractor wallet doesn't have a FlowToken receiver, or treasury balance is insufficient.

## License

MIT
