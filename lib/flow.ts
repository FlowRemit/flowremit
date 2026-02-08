import * as fcl from "@onflow/fcl";

// ── FCL Configuration ───────────────────────────────────────────────
const FLOW_NETWORK = process.env.NEXT_PUBLIC_FLOW_NETWORK || "testnet";
const CONTRACT_ADDRESS = process.env.FLOW_REMIT_CONTRACT_ADDRESS || "";
const HANDLER_ADDRESS = process.env.PAYMENT_HANDLER_CONTRACT_ADDRESS || "";

fcl.config({
  "flow.network": FLOW_NETWORK,
  "accessNode.api":
    FLOW_NETWORK === "testnet"
      ? "https://rest-testnet.onflow.org"
      : "https://rest-mainnet.onflow.org",
  "discovery.wallet":
    FLOW_NETWORK === "testnet"
      ? "https://fcl-discovery.onflow.org/testnet/authn"
      : "https://fcl-discovery.onflow.org/authn",
  "app.detail.title": "FlowRemit",
  "app.detail.icon": "https://flowremit.vercel.app/icon.png",
  "0xFlowRemit": CONTRACT_ADDRESS,
  "0xPaymentHandler": HANDLER_ADDRESS,
  "0xFlowToken": FLOW_NETWORK === "testnet" ? "0x7e60df042a9c0868" : "0x1654653399040a61",
  "0xFungibleToken":
    FLOW_NETWORK === "testnet" ? "0x9a0766d93b6608b7" : "0xf233dcee88fe0abe",
  "0xFlowTransactionScheduler":
    FLOW_NETWORK === "testnet" ? "0x7e60df042a9c0868" : "0x1654653399040a61",
  "0xFlowTransactionSchedulerUtils":
    FLOW_NETWORK === "testnet" ? "0x7e60df042a9c0868" : "0x1654653399040a61",
  "0xFlowCron":
    FLOW_NETWORK === "testnet" ? "0x7e60df042a9c0868" : "0x1654653399040a61",
  "0xFlowCronUtils":
    FLOW_NETWORK === "testnet" ? "0x7e60df042a9c0868" : "0x1654653399040a61",
});

// ── Types ───────────────────────────────────────────────────────────
export interface ContractorInput {
  wallet: string;
  email: string;
  amount: number;
}

export interface ScheduleConfig {
  contractors: ContractorInput[];
  frequency: "WEEKLY" | "BIWEEKLY" | "MONTHLY";
  cronExpression: string;
  executorEffort?: number;
  keeperEffort?: number;
}

export interface TreasuryInfo {
  balance: string;
  contractors: Array<{
    wallet: string;
    email: string;
    paymentAmount: string;
    addedAt: string;
  }>;
  schedules: Array<{
    scheduleId: string;
    frequency: string;
    nextExecution: string;
    active: boolean;
    contractorCount: number;
    totalPerPeriod: string;
  }>;
  paymentHistory: Array<{
    contractor: string;
    amount: string;
    success: boolean;
    timestamp: string;
    reason: string;
  }>;
}

// ── Server-Side Authorization ───────────────────────────────────────
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function serverAuthorization(account: string, privateKey: string): any {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return async (acct: any) => {
    const signingFunction = async (signable: { message: string }) => {
      const { SHA3 } = await import("sha3");
      const { ec: EC } = await import("elliptic");

      const ec = new EC("p256");
      const key = ec.keyFromPrivate(Buffer.from(privateKey, "hex"));
      const sha = new SHA3(256);
      sha.update(Buffer.from(signable.message, "hex"));
      const digest = sha.digest();
      const sig = key.sign(digest);
      const n = 32;
      const r = sig.r.toArrayLike(Buffer, "be", n);
      const s = sig.s.toArrayLike(Buffer, "be", n);
      return Buffer.concat([r, s]).toString("hex");
    };

    return {
      ...acct,
      addr: fcl.sansPrefix(account),
      keyId: 0,
      signingFunction,
    };
  };
}

// ── Initialize Payment Handler ──────────────────────────────────────
export async function initializePaymentHandler(): Promise<string> {
  const account = process.env.FLOW_ACCOUNT_ADDRESS!;
  const privateKey = process.env.FLOW_PRIVATE_KEY!;

  const transactionCode = `
    import FlowRemit from ${CONTRACT_ADDRESS}
    import PaymentHandler from ${HANDLER_ADDRESS}
    import FlowTransactionScheduler from 0xFlowTransactionScheduler
    import FlowTransactionSchedulerUtils from 0xFlowTransactionSchedulerUtils
    import FlowToken from 0xFlowToken
    import FungibleToken from 0xFungibleToken

    transaction {
      prepare(acct: auth(BorrowValue, IssueStorageCapabilityController, SaveValue) &Account) {
        if acct.storage.borrow<&FlowRemit.Treasury>(from: FlowRemit.TreasuryStoragePath) == nil {
          let treasury <- FlowRemit.createTreasury()
          acct.storage.save(<-treasury, to: FlowRemit.TreasuryStoragePath)
          acct.capabilities.publish(
            acct.capabilities.storage.issue<&{FlowRemit.TreasuryPublic, FungibleToken.Receiver}>(
              FlowRemit.TreasuryStoragePath
            ),
            at: FlowRemit.TreasuryPublicPath
          )
        }

        if acct.storage.borrow<&{FlowTransactionSchedulerUtils.Manager}>(
          from: FlowTransactionSchedulerUtils.managerStoragePath
        ) == nil {
          acct.storage.save(
            <-FlowTransactionSchedulerUtils.createManager(),
            to: FlowTransactionSchedulerUtils.managerStoragePath
          )
        }

        if acct.storage.borrow<&PaymentHandler.Handler>(
          from: PaymentHandler.HandlerStoragePath
        ) == nil {
          let treasuryCap = acct.capabilities.storage.issue<
            auth(FlowRemit.Withdraw) &FlowRemit.Treasury
          >(FlowRemit.TreasuryStoragePath)

          let feeProviderCap = acct.capabilities.storage.issue<
            auth(FungibleToken.Withdraw) &FlowToken.Vault
          >(/storage/flowTokenVault)

          let schedulerManagerCap = acct.capabilities.storage.issue<
            auth(FlowTransactionSchedulerUtils.Owner) &{FlowTransactionSchedulerUtils.Manager}
          >(FlowTransactionSchedulerUtils.managerStoragePath)

          let handler <- PaymentHandler.createHandler(
            treasuryCap: treasuryCap,
            feeProviderCap: feeProviderCap,
            schedulerManagerCap: schedulerManagerCap
          )
          acct.storage.save(<-handler, to: PaymentHandler.HandlerStoragePath)
        }
      }
      execute {
        log("PaymentHandler initialized")
      }
    }
  `;

  const authz = serverAuthorization(account, privateKey);
  const txId = await fcl.mutate({
    cadence: transactionCode,
    proposer: authz,
    payer: authz,
    authorizations: [authz],
    limit: 9999,
  });

  await fcl.tx(txId).onceSealed();
  return txId;
}

// ── Schedule Payroll ────────────────────────────────────────────────
export async function schedulePayroll(
  config: ScheduleConfig
): Promise<string> {
  const account = process.env.FLOW_ACCOUNT_ADDRESS!;
  const privateKey = process.env.FLOW_PRIVATE_KEY!;

  const frequencyMap: Record<string, number> = {
    WEEKLY: 0,
    BIWEEKLY: 1,
    MONTHLY: 2,
  };

  const contractorAddresses = config.contractors.map((c) => c.wallet);
  const amounts = config.contractors.map((c) => c.amount.toFixed(8));
  const frequency = frequencyMap[config.frequency];
  const executorEffort = config.executorEffort || 10000;
  const keeperEffort = config.keeperEffort || 5000;

  const transactionCode = `
    import FlowRemit from ${CONTRACT_ADDRESS}
    import PaymentHandler from ${HANDLER_ADDRESS}
    import FlowTransactionScheduler from 0xFlowTransactionScheduler
    import FlowTransactionSchedulerUtils from 0xFlowTransactionSchedulerUtils
    import FlowToken from 0xFlowToken
    import FungibleToken from 0xFungibleToken
    import FlowCron from 0xFlowCron
    import FlowCronUtils from 0xFlowCronUtils

    transaction(
      contractors: [Address],
      amounts: [UFix64],
      frequency: UInt8,
      cronExpression: String,
      executorExecutionEffort: UInt64,
      keeperExecutionEffort: UInt64
    ) {
      let manager: auth(FlowTransactionSchedulerUtils.Owner) &{FlowTransactionSchedulerUtils.Manager}
      let executorTime: UInt64
      let keeperTime: UInt64
      let handlerCap: Capability<auth(FlowTransactionScheduler.Execute) &{FlowTransactionScheduler.TransactionHandler}>
      let executorContext: FlowCron.CronContext
      let keeperContext: FlowCron.CronContext
      let executorFees: @FlowToken.Vault
      let keeperFees: @FlowToken.Vault
      let scheduleId: UInt64

      prepare(acct: auth(BorrowValue, IssueStorageCapabilityController, SaveValue) &Account) {
        let treasury = acct.storage.borrow<auth(FlowRemit.Admin) &FlowRemit.Treasury>(
          from: FlowRemit.TreasuryStoragePath
        ) ?? panic("Treasury not found")

        var i = 0
        while i < contractors.length {
          treasury.addContractor(
            wallet: contractors[i],
            email: contractors[i].toString(),
            paymentAmount: amounts[i]
          )
          i = i + 1
        }

        let cronSpec = FlowCronUtils.parse(cronExpression)
        let currentTime = UInt64(getCurrentBlock().timestamp)
        self.executorTime = FlowCronUtils.nextTick(spec: cronSpec, afterUnix: currentTime)
          ?? panic("Cannot determine next execution time")
        self.keeperTime = self.executorTime + FlowCron.keeperOffset

        let freq = FlowRemit.Frequency(rawValue: frequency) ?? panic("Invalid frequency")
        self.scheduleId = treasury.registerSchedule(
          frequency: freq,
          nextExecution: UFix64(self.executorTime)
        )

        if acct.storage.borrow<&{FlowTransactionSchedulerUtils.Manager}>(
          from: FlowTransactionSchedulerUtils.managerStoragePath
        ) == nil {
          acct.storage.save(
            <-FlowTransactionSchedulerUtils.createManager(),
            to: FlowTransactionSchedulerUtils.managerStoragePath
          )
        }
        self.manager = acct.storage.borrow<
          auth(FlowTransactionSchedulerUtils.Owner) &{FlowTransactionSchedulerUtils.Manager}
        >(from: FlowTransactionSchedulerUtils.managerStoragePath)
          ?? panic("Cannot borrow scheduler manager")

        self.handlerCap = acct.capabilities.storage.issue<
          auth(FlowTransactionScheduler.Execute) &{FlowTransactionScheduler.TransactionHandler}
        >(PaymentHandler.HandlerStoragePath)

        let payrollContext = PaymentHandler.PayrollContext(
          treasuryOwner: acct.address,
          frequency: frequency,
          cronExpression: cronExpression
        )

        let executorPriority = FlowTransactionScheduler.Priority.Medium

        self.executorContext = FlowCron.CronContext(
          executionMode: FlowCron.ExecutionMode.Executor,
          executorPriority: executorPriority,
          executorExecutionEffort: executorExecutionEffort,
          keeperExecutionEffort: keeperExecutionEffort,
          wrappedData: payrollContext as AnyStruct
        )

        self.keeperContext = FlowCron.CronContext(
          executionMode: FlowCron.ExecutionMode.Keeper,
          executorPriority: executorPriority,
          executorExecutionEffort: executorExecutionEffort,
          keeperExecutionEffort: keeperExecutionEffort,
          wrappedData: payrollContext as AnyStruct
        )

        let executorEstimate = FlowTransactionScheduler.estimate(
          data: self.executorContext as AnyStruct,
          timestamp: UFix64(self.executorTime),
          priority: executorPriority,
          executionEffort: executorExecutionEffort
        )
        let executorFee = executorEstimate.flowFee ?? panic("Cannot estimate executor fee")

        let keeperEstimate = FlowTransactionScheduler.estimate(
          data: self.keeperContext as AnyStruct,
          timestamp: UFix64(self.keeperTime),
          priority: FlowCron.keeperPriority,
          executionEffort: keeperExecutionEffort
        )
        let keeperFee = keeperEstimate.flowFee ?? panic("Cannot estimate keeper fee")

        let totalFee = executorFee + keeperFee
        let feeVault = acct.storage.borrow<auth(FungibleToken.Withdraw) &FlowToken.Vault>(
          from: /storage/flowTokenVault
        ) ?? panic("FLOW vault not found")

        if feeVault.balance < totalFee {
          panic("Insufficient FLOW for fees")
        }

        self.executorFees <- feeVault.withdraw(amount: executorFee) as! @FlowToken.Vault
        self.keeperFees <- feeVault.withdraw(amount: keeperFee) as! @FlowToken.Vault
      }

      execute {
        let executorTxID = self.manager.schedule(
          handlerCap: self.handlerCap,
          data: self.executorContext as AnyStruct,
          timestamp: UFix64(self.executorTime),
          priority: FlowTransactionScheduler.Priority.Medium,
          executionEffort: executorExecutionEffort,
          fees: <-self.executorFees
        )

        let keeperTxID = self.manager.schedule(
          handlerCap: self.handlerCap,
          data: self.keeperContext as AnyStruct,
          timestamp: UFix64(self.keeperTime),
          priority: FlowCron.keeperPriority,
          executionEffort: keeperExecutionEffort,
          fees: <-self.keeperFees
        )
      }
    }
  `;

  const authz = serverAuthorization(account, privateKey);
  const txId = await fcl.mutate({
    cadence: transactionCode,
    args: (arg: typeof fcl.arg, t: typeof fcl.t) => [
      arg(contractorAddresses, t.Array(t.Address)),
      arg(amounts, t.Array(t.UFix64)),
      arg(String(frequency), t.UInt8),
      arg(config.cronExpression, t.String),
      arg(String(executorEffort), t.UInt64),
      arg(String(keeperEffort), t.UInt64),
    ],
    proposer: authz,
    payer: authz,
    authorizations: [authz],
    limit: 9999,
  });

  await fcl.tx(txId).onceSealed();
  return txId;
}

// ── Cancel Schedule ─────────────────────────────────────────────────
export async function cancelSchedule(
  executorTxId: number | null,
  keeperTxId: number | null
): Promise<string> {
  const account = process.env.FLOW_ACCOUNT_ADDRESS!;
  const privateKey = process.env.FLOW_PRIVATE_KEY!;

  const transactionCode = `
    import FlowTransactionSchedulerUtils from 0xFlowTransactionSchedulerUtils
    import FlowTransactionScheduler from 0xFlowTransactionScheduler
    import FlowToken from 0xFlowToken
    import FungibleToken from 0xFungibleToken

    transaction(executorId: UInt64?, keeperId: UInt64?) {
      let manager: auth(FlowTransactionSchedulerUtils.Owner) &{FlowTransactionSchedulerUtils.Manager}
      let feeReceiver: &{FungibleToken.Receiver}

      prepare(signer: auth(BorrowValue, IssueStorageCapabilityController, SaveValue) &Account) {
        self.manager = signer.storage.borrow<
          auth(FlowTransactionSchedulerUtils.Owner) &{FlowTransactionSchedulerUtils.Manager}
        >(from: FlowTransactionSchedulerUtils.managerStoragePath)
          ?? panic("Cannot borrow manager")

        self.feeReceiver = signer.storage.borrow<&{FungibleToken.Receiver}>(
          from: /storage/flowTokenVault
        ) ?? panic("Cannot borrow fee receiver")
      }

      execute {
        if let id = executorId {
          if let txData = FlowTransactionScheduler.getTransactionData(id: id) {
            if txData.status == FlowTransactionScheduler.Status.Scheduled {
              let refund <- self.manager.cancel(id: id)
              self.feeReceiver.deposit(from: <-refund)
            }
          }
        }
        if let id = keeperId {
          if let txData = FlowTransactionScheduler.getTransactionData(id: id) {
            if txData.status == FlowTransactionScheduler.Status.Scheduled {
              let refund <- self.manager.cancel(id: id)
              self.feeReceiver.deposit(from: <-refund)
            }
          }
        }
      }
    }
  `;

  const authz = serverAuthorization(account, privateKey);
  const txId = await fcl.mutate({
    cadence: transactionCode,
    args: (arg: typeof fcl.arg, t: typeof fcl.t) => [
      arg(executorTxId !== null ? String(executorTxId) : null, t.Optional(t.UInt64)),
      arg(keeperTxId !== null ? String(keeperTxId) : null, t.Optional(t.UInt64)),
    ],
    proposer: authz,
    payer: authz,
    authorizations: [authz],
    limit: 9999,
  });

  await fcl.tx(txId).onceSealed();
  return txId;
}

// ── Query Treasury Info ─────────────────────────────────────────────
export async function queryTreasuryInfo(
  ownerAddress: string
): Promise<TreasuryInfo> {
  const scriptCode = `
    import FlowRemit from ${CONTRACT_ADDRESS}

    access(all) fun main(owner: Address): {String: AnyStruct} {
      let account = getAccount(owner)
      let treasuryRef = account.capabilities.borrow<&{FlowRemit.TreasuryPublic}>(
        FlowRemit.TreasuryPublicPath
      ) ?? panic("Treasury not found for this address")

      return {
        "balance": treasuryRef.getBalance(),
        "contractors": treasuryRef.getContractors(),
        "contractorCount": treasuryRef.getContractorCount(),
        "schedules": treasuryRef.getSchedules(),
        "paymentHistory": treasuryRef.getPaymentHistory(),
        "totalPerPeriod": treasuryRef.getTotalPayrollPerPeriod()
      }
    }
  `;

  const result = await fcl.query({
    cadence: scriptCode,
    args: (arg: typeof fcl.arg, t: typeof fcl.t) => [
      arg(ownerAddress, t.Address),
    ],
  });

  return {
    balance: result.balance || "0.0",
    contractors: (result.contractors || []).map(
      (c: { wallet: string; email: string; paymentAmount: string; addedAt: string }) => ({
        wallet: c.wallet,
        email: c.email,
        paymentAmount: c.paymentAmount,
        addedAt: c.addedAt,
      })
    ),
    schedules: (result.schedules || []).map(
      (s: {
        scheduleId: string;
        frequency: { rawValue: string };
        nextExecution: string;
        active: boolean;
        contractorCount: number;
        totalPerPeriod: string;
      }) => ({
        scheduleId: s.scheduleId,
        frequency: s.frequency?.rawValue || "2",
        nextExecution: s.nextExecution,
        active: s.active,
        contractorCount: s.contractorCount,
        totalPerPeriod: s.totalPerPeriod,
      })
    ),
    paymentHistory: (result.paymentHistory || []).map(
      (p: { contractor: string; amount: string; success: boolean; timestamp: string; reason: string }) => ({
        contractor: p.contractor,
        amount: p.amount,
        success: p.success,
        timestamp: p.timestamp,
        reason: p.reason,
      })
    ),
  };
}

// ── Deposit FLOW to Treasury ────────────────────────────────────────
export async function depositToTreasury(amount: number): Promise<string> {
  const account = process.env.FLOW_ACCOUNT_ADDRESS!;
  const privateKey = process.env.FLOW_PRIVATE_KEY!;

  const transactionCode = `
    import FlowRemit from ${CONTRACT_ADDRESS}
    import FlowToken from 0xFlowToken
    import FungibleToken from 0xFungibleToken

    transaction(amount: UFix64) {
      prepare(acct: auth(BorrowValue) &Account) {
        let vault = acct.storage.borrow<auth(FungibleToken.Withdraw) &FlowToken.Vault>(
          from: /storage/flowTokenVault
        ) ?? panic("FLOW vault not found")

        let deposit <- vault.withdraw(amount: amount)

        let treasury = acct.storage.borrow<&FlowRemit.Treasury>(
          from: FlowRemit.TreasuryStoragePath
        ) ?? panic("Treasury not found")

        treasury.deposit(from: <-deposit)
      }
    }
  `;

  const authz = serverAuthorization(account, privateKey);
  const txId = await fcl.mutate({
    cadence: transactionCode,
    args: (arg: typeof fcl.arg, t: typeof fcl.t) => [
      arg(amount.toFixed(8), t.UFix64),
    ],
    proposer: authz,
    payer: authz,
    authorizations: [authz],
    limit: 9999,
  });

  await fcl.tx(txId).onceSealed();
  return txId;
}

// ── Listen for Events ───────────────────────────────────────────────
export async function getPaymentEvents(
  startBlock: number,
  endBlock: number
): Promise<Array<Record<string, unknown>>> {
  const events = await fcl.send([
    fcl.getEventsAtBlockHeightRange(
      `A.${fcl.sansPrefix(HANDLER_ADDRESS)}.PaymentHandler.PayrollExecuted`,
      startBlock,
      endBlock
    ),
  ]);
  return fcl.decode(events);
}

export async function getLatestBlockHeight(): Promise<number> {
  const block = await fcl.send([fcl.getBlock(true)]);
  const decoded = await fcl.decode(block);
  return decoded.height;
}

// Re-export FCL for client-side usage
export { fcl };
