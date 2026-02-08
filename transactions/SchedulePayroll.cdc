import "FlowRemit"
import "PaymentHandler"
import "FlowTransactionScheduler"
import "FlowTransactionSchedulerUtils"
import "FlowToken"
import "FungibleToken"
import "FlowCron"
import "FlowCronUtils"

/// SchedulePayroll - Schedule recurring payroll using Flow Scheduled Transactions
/// Uses FlowCron keeper/executor pattern for fault-tolerant recurring execution
///
/// Parameters:
///   - contractors: Array of contractor wallet addresses
///   - amounts: Array of payment amounts per period (matching contractors array)
///   - frequency: 0=Weekly, 1=BiWeekly, 2=Monthly
///   - cronExpression: Cron expression for schedule (e.g., "0 9 15 * *" for 9am on 15th monthly)
///   - executorExecutionEffort: Compute units for payroll execution
///   - keeperExecutionEffort: Compute units for keeper scheduling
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
        pre {
            contractors.length == amounts.length: "Contractors and amounts arrays must match"
            contractors.length > 0: "Must have at least one contractor"
        }

        // 1. Borrow treasury and register contractors
        let treasury = acct.storage.borrow<auth(FlowRemit.Admin) &FlowRemit.Treasury>(
            from: FlowRemit.TreasuryStoragePath
        ) ?? panic("Treasury not found. Run InitPaymentHandler first.")

        // Add or update contractors in the registry
        var i = 0
        while i < contractors.length {
            treasury.addContractor(
                wallet: contractors[i],
                email: contractors[i].toString(),
                paymentAmount: amounts[i]
            )
            i = i + 1
        }

        // 2. Parse cron expression and find next execution time
        let cronSpec = FlowCronUtils.parse(cronExpression)
        let currentTime = UInt64(getCurrentBlock().timestamp)
        self.executorTime = FlowCronUtils.nextTick(spec: cronSpec, afterUnix: currentTime)
            ?? panic("Cannot determine next execution time from cron expression")
        self.keeperTime = self.executorTime + FlowCron.keeperOffset

        // 3. Register schedule in treasury
        let freq = FlowRemit.Frequency(rawValue: frequency) ?? panic("Invalid frequency")
        self.scheduleId = treasury.registerSchedule(
            frequency: freq,
            nextExecution: UFix64(self.executorTime)
        )

        // 4. Borrow Manager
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

        // 5. Issue handler capability
        self.handlerCap = acct.capabilities.storage.issue<
            auth(FlowTransactionScheduler.Execute) &{FlowTransactionScheduler.TransactionHandler}
        >(PaymentHandler.HandlerStoragePath)

        // 6. Create payroll context
        let payrollContext = PaymentHandler.PayrollContext(
            treasuryOwner: acct.address,
            frequency: frequency,
            cronExpression: cronExpression
        )

        // 7. Build CronContexts for executor and keeper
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

        // 8. Estimate fees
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

        // 9. Withdraw fees from FLOW vault
        let feeVault = acct.storage.borrow<auth(FungibleToken.Withdraw) &FlowToken.Vault>(
            from: /storage/flowTokenVault
        ) ?? panic("FLOW token vault not found")

        if feeVault.balance < totalFee {
            panic("Insufficient FLOW for scheduling fees. Required: "
                .concat(totalFee.toString())
                .concat(", Available: ")
                .concat(feeVault.balance.toString()))
        }

        self.executorFees <- feeVault.withdraw(amount: executorFee) as! @FlowToken.Vault
        self.keeperFees <- feeVault.withdraw(amount: keeperFee) as! @FlowToken.Vault
    }

    execute {
        // Schedule executor (runs actual payroll)
        let executorTxID = self.manager.schedule(
            handlerCap: self.handlerCap,
            data: self.executorContext as AnyStruct,
            timestamp: UFix64(self.executorTime),
            priority: FlowTransactionScheduler.Priority.Medium,
            executionEffort: executorExecutionEffort,
            fees: <-self.executorFees
        )

        // Schedule keeper (re-schedules next cycle)
        let keeperTxID = self.manager.schedule(
            handlerCap: self.handlerCap,
            data: self.keeperContext as AnyStruct,
            timestamp: UFix64(self.keeperTime),
            priority: FlowCron.keeperPriority,
            executionEffort: keeperExecutionEffort,
            fees: <-self.keeperFees
        )

        log("Payroll scheduled - Executor TX: ".concat(executorTxID.toString())
            .concat(", Keeper TX: ").concat(keeperTxID.toString())
            .concat(", Schedule ID: ").concat(self.scheduleId.toString()))
    }
}
