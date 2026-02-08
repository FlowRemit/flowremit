import "FlowTransactionScheduler"
import "FlowTransactionSchedulerUtils"
import "FlowToken"
import "FungibleToken"
import "FlowRemit"
import "FlowCron"
import "FlowCronUtils"
import "ViewResolver"

/// PaymentHandler - Scheduled transaction handler for FlowRemit payroll
/// Implements FlowTransactionScheduler.TransactionHandler for autonomous on-chain execution
/// Uses the FlowCron keeper/executor pattern for reliable recurring payments
access(all) contract PaymentHandler {

    // ── Storage Paths ──────────────────────────────────────────────
    access(all) let HandlerStoragePath: StoragePath
    access(all) let HandlerPublicPath: PublicPath

    // ── Events ─────────────────────────────────────────────────────
    access(all) event HandlerCreated(owner: Address)
    access(all) event PayrollExecuted(
        owner: Address,
        successCount: Int,
        failCount: Int,
        totalAmount: UFix64
    )
    access(all) event PayrollScheduled(owner: Address, nextExecution: UFix64)
    access(all) event PayrollScheduleFailed(owner: Address, reason: String)

    // ── Payroll Context ────────────────────────────────────────────
    /// Data struct passed through the scheduling system
    access(all) struct PayrollContext {
        access(all) let treasuryOwner: Address
        access(all) let frequency: UInt8
        access(all) let cronExpression: String

        init(treasuryOwner: Address, frequency: UInt8, cronExpression: String) {
            self.treasuryOwner = treasuryOwner
            self.frequency = frequency
            self.cronExpression = cronExpression
        }
    }

    // ── Handler Resource ───────────────────────────────────────────
    /// Implements FlowTransactionScheduler.TransactionHandler
    /// The Flow network calls executeTransaction() at the scheduled time
    access(all) resource Handler: FlowTransactionScheduler.TransactionHandler, ViewResolver.Resolver {

        /// Reference to the treasury for executing payments
        access(self) let treasuryCap: Capability<auth(FlowRemit.Withdraw) &FlowRemit.Treasury>

        /// Capability to withdraw FLOW for scheduling fees
        access(self) let feeProviderCap: Capability<auth(FungibleToken.Withdraw) &FlowToken.Vault>

        /// Capability to the scheduler manager for re-scheduling
        access(self) let schedulerManagerCap: Capability<auth(FlowTransactionSchedulerUtils.Owner) &{FlowTransactionSchedulerUtils.Manager}>

        /// Track next scheduled transaction IDs
        access(self) var nextScheduledExecutorID: UInt64?
        access(self) var nextScheduledKeeperID: UInt64?

        init(
            treasuryCap: Capability<auth(FlowRemit.Withdraw) &FlowRemit.Treasury>,
            feeProviderCap: Capability<auth(FungibleToken.Withdraw) &FlowToken.Vault>,
            schedulerManagerCap: Capability<auth(FlowTransactionSchedulerUtils.Owner) &{FlowTransactionSchedulerUtils.Manager}>
        ) {
            self.treasuryCap = treasuryCap
            self.feeProviderCap = feeProviderCap
            self.schedulerManagerCap = schedulerManagerCap
            self.nextScheduledExecutorID = nil
            self.nextScheduledKeeperID = nil
        }

        // ── TransactionHandler Interface ───────────────────────────
        /// Called automatically by the Flow network at the scheduled time
        access(FlowTransactionScheduler.Execute)
        fun executeTransaction(id: UInt64, data: AnyStruct?) {
            let context = data! as! FlowCron.CronContext

            switch context.executionMode {
                case FlowCron.ExecutionMode.Executor:
                    self.executePayroll(id: id, context: context)
                case FlowCron.ExecutionMode.Keeper:
                    self.executeKeeper(id: id, context: context)
            }
        }

        // ── Executor Mode: Run Payroll ─────────────────────────────
        access(self) fun executePayroll(id: UInt64, context: FlowCron.CronContext) {
            // Verify this is the expected executor
            if let expectedID = self.nextScheduledExecutorID {
                if id != expectedID {
                    return
                }
            }
            self.nextScheduledExecutorID = nil

            let payrollContext = context.wrappedData! as! PayrollContext

            // Borrow treasury and execute payroll
            let treasury = self.treasuryCap.borrow()
                ?? panic("Cannot borrow treasury capability")

            let records = treasury.executePayroll()

            var successCount = 0
            var failCount = 0
            var totalAmount: UFix64 = 0.0

            for record in records {
                if record.success {
                    successCount = successCount + 1
                    totalAmount = totalAmount + record.amount
                } else {
                    failCount = failCount + 1
                }
            }

            emit PayrollExecuted(
                owner: payrollContext.treasuryOwner,
                successCount: successCount,
                failCount: failCount,
                totalAmount: totalAmount
            )
        }

        // ── Keeper Mode: Schedule Next Cycle ───────────────────────
        access(self) fun executeKeeper(id: UInt64, context: FlowCron.CronContext) {
            // Verify this is the expected keeper
            if let expectedID = self.nextScheduledKeeperID {
                if id != expectedID {
                    // Reject duplicate/unauthorized keeper
                    return
                }
            }
            self.nextScheduledKeeperID = nil

            let payrollContext = context.wrappedData! as! PayrollContext
            let cronSpec = FlowCronUtils.parse(payrollContext.cronExpression)

            let currentTime = UInt64(getCurrentBlock().timestamp)
            let nextTick = FlowCronUtils.nextTick(spec: cronSpec, afterUnix: currentTime)

            if nextTick == nil {
                emit PayrollScheduleFailed(
                    owner: payrollContext.treasuryOwner,
                    reason: "Cannot calculate next execution time"
                )
                return
            }

            let executorTime = nextTick!
            let keeperTime = executorTime + FlowCron.keeperOffset

            let manager = self.schedulerManagerCap.borrow()
                ?? panic("Cannot borrow scheduler manager")

            // Schedule executor (actual payroll execution)
            let executorContext = FlowCron.CronContext(
                executionMode: FlowCron.ExecutionMode.Executor,
                executorPriority: context.executorPriority,
                executorExecutionEffort: context.executorExecutionEffort,
                keeperExecutionEffort: context.keeperExecutionEffort,
                wrappedData: payrollContext as AnyStruct
            )

            let keeperContext = FlowCron.CronContext(
                executionMode: FlowCron.ExecutionMode.Keeper,
                executorPriority: context.executorPriority,
                executorExecutionEffort: context.executorExecutionEffort,
                keeperExecutionEffort: context.keeperExecutionEffort,
                wrappedData: payrollContext as AnyStruct
            )

            // Estimate fees
            let executorEstimate = FlowTransactionScheduler.estimate(
                data: executorContext as AnyStruct,
                timestamp: UFix64(executorTime),
                priority: context.executorPriority,
                executionEffort: context.executorExecutionEffort
            )
            let executorFee = executorEstimate.flowFee
            if executorFee == nil {
                emit PayrollScheduleFailed(
                    owner: payrollContext.treasuryOwner,
                    reason: "Cannot estimate executor fee"
                )
                return
            }

            let keeperEstimate = FlowTransactionScheduler.estimate(
                data: keeperContext as AnyStruct,
                timestamp: UFix64(keeperTime),
                priority: FlowCron.keeperPriority,
                executionEffort: context.keeperExecutionEffort
            )
            let keeperFee = keeperEstimate.flowFee
            if keeperFee == nil {
                emit PayrollScheduleFailed(
                    owner: payrollContext.treasuryOwner,
                    reason: "Cannot estimate keeper fee"
                )
                return
            }

            let totalFee = executorFee! + keeperFee!

            // Withdraw fees from company vault
            let feeVault = self.feeProviderCap.borrow()
                ?? panic("Cannot borrow fee provider")

            if feeVault.balance < totalFee {
                emit PayrollScheduleFailed(
                    owner: payrollContext.treasuryOwner,
                    reason: "Insufficient FLOW for scheduling fees"
                )
                return
            }

            let executorFees <- feeVault.withdraw(amount: executorFee!) as! @FlowToken.Vault
            let keeperFees <- feeVault.withdraw(amount: keeperFee!) as! @FlowToken.Vault

            // Schedule executor
            let handlerType = self.getType().identifier
            let executorTxID = manager.scheduleByHandler(
                handlerTypeIdentifier: handlerType,
                handlerUUID: self.uuid,
                data: executorContext as AnyStruct,
                timestamp: UFix64(executorTime),
                priority: context.executorPriority,
                executionEffort: context.executorExecutionEffort,
                fees: <-executorFees
            )
            self.nextScheduledExecutorID = executorTxID

            // Schedule keeper (1 second after executor)
            let keeperTxID = manager.scheduleByHandler(
                handlerTypeIdentifier: handlerType,
                handlerUUID: self.uuid,
                data: keeperContext as AnyStruct,
                timestamp: UFix64(keeperTime),
                priority: FlowCron.keeperPriority,
                executionEffort: context.keeperExecutionEffort,
                fees: <-keeperFees
            )
            self.nextScheduledKeeperID = keeperTxID

            emit PayrollScheduled(
                owner: payrollContext.treasuryOwner,
                nextExecution: UFix64(executorTime)
            )
        }

        // ── Public Getters ─────────────────────────────────────────
        access(all) view fun getNextScheduledExecutorID(): UInt64? {
            return self.nextScheduledExecutorID
        }

        access(all) view fun getNextScheduledKeeperID(): UInt64? {
            return self.nextScheduledKeeperID
        }

        // ── ViewResolver ───────────────────────────────────────────
        access(all) view fun getViews(): [Type] {
            return [Type<PaymentHandler.HandlerInfo>()]
        }

        access(all) fun resolveView(_ view: Type): AnyStruct? {
            switch view {
                case Type<PaymentHandler.HandlerInfo>():
                    return PaymentHandler.HandlerInfo(
                        storagePath: PaymentHandler.HandlerStoragePath,
                        publicPath: PaymentHandler.HandlerPublicPath,
                        nextExecutorID: self.nextScheduledExecutorID,
                        nextKeeperID: self.nextScheduledKeeperID
                    )
            }
            return nil
        }
    }

    // ── Handler Info View ──────────────────────────────────────────
    access(all) struct HandlerInfo {
        access(all) let storagePath: StoragePath
        access(all) let publicPath: PublicPath
        access(all) let nextExecutorID: UInt64?
        access(all) let nextKeeperID: UInt64?

        init(storagePath: StoragePath, publicPath: PublicPath, nextExecutorID: UInt64?, nextKeeperID: UInt64?) {
            self.storagePath = storagePath
            self.publicPath = publicPath
            self.nextExecutorID = nextExecutorID
            self.nextKeeperID = nextKeeperID
        }
    }

    // ── Factory ────────────────────────────────────────────────────
    access(all) fun createHandler(
        treasuryCap: Capability<auth(FlowRemit.Withdraw) &FlowRemit.Treasury>,
        feeProviderCap: Capability<auth(FungibleToken.Withdraw) &FlowToken.Vault>,
        schedulerManagerCap: Capability<auth(FlowTransactionSchedulerUtils.Owner) &{FlowTransactionSchedulerUtils.Manager}>
    ): @Handler {
        return <- create Handler(
            treasuryCap: treasuryCap,
            feeProviderCap: feeProviderCap,
            schedulerManagerCap: schedulerManagerCap
        )
    }

    init() {
        self.HandlerStoragePath = /storage/FlowRemitPaymentHandler
        self.HandlerPublicPath = /public/FlowRemitPaymentHandler
        emit HandlerCreated(owner: self.account.address)
    }
}
