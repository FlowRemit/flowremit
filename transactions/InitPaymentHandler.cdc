import "FlowRemit"
import "PaymentHandler"
import "FlowTransactionScheduler"
import "FlowTransactionSchedulerUtils"
import "FlowToken"
import "FungibleToken"

/// InitPaymentHandler - Sets up the PaymentHandler resource and Treasury
/// Creates Manager, Treasury, and Handler with correct capabilities
/// Must be run once per company account before scheduling payroll
transaction {

    prepare(acct: auth(BorrowValue, IssueStorageCapabilityController, SaveValue) &Account) {

        // 1. Create Treasury if it doesn't exist
        if acct.storage.borrow<&FlowRemit.Treasury>(from: FlowRemit.TreasuryStoragePath) == nil {
            let treasury <- FlowRemit.createTreasury()
            acct.storage.save(<-treasury, to: FlowRemit.TreasuryStoragePath)

            // Issue public capability for deposits
            acct.capabilities.publish(
                acct.capabilities.storage.issue<&{FlowRemit.TreasuryPublic, FungibleToken.Receiver}>(
                    FlowRemit.TreasuryStoragePath
                ),
                at: FlowRemit.TreasuryPublicPath
            )
        }

        // 2. Create FlowTransactionSchedulerUtils.Manager if it doesn't exist
        if acct.storage.borrow<&{FlowTransactionSchedulerUtils.Manager}>(
            from: FlowTransactionSchedulerUtils.managerStoragePath
        ) == nil {
            acct.storage.save(
                <-FlowTransactionSchedulerUtils.createManager(),
                to: FlowTransactionSchedulerUtils.managerStoragePath
            )
        }

        // 3. Create PaymentHandler if it doesn't exist
        if acct.storage.borrow<&PaymentHandler.Handler>(
            from: PaymentHandler.HandlerStoragePath
        ) == nil {
            // Issue treasury capability with Withdraw entitlement
            let treasuryCap = acct.capabilities.storage.issue<
                auth(FlowRemit.Withdraw) &FlowRemit.Treasury
            >(FlowRemit.TreasuryStoragePath)

            // Issue fee provider capability
            let feeProviderCap = acct.capabilities.storage.issue<
                auth(FungibleToken.Withdraw) &FlowToken.Vault
            >(/storage/flowTokenVault)

            // Issue scheduler manager capability
            let schedulerManagerCap = acct.capabilities.storage.issue<
                auth(FlowTransactionSchedulerUtils.Owner) &{FlowTransactionSchedulerUtils.Manager}
            >(FlowTransactionSchedulerUtils.managerStoragePath)

            // Create and save handler
            let handler <- PaymentHandler.createHandler(
                treasuryCap: treasuryCap,
                feeProviderCap: feeProviderCap,
                schedulerManagerCap: schedulerManagerCap
            )
            acct.storage.save(<-handler, to: PaymentHandler.HandlerStoragePath)
        }
    }

    execute {
        log("PaymentHandler initialized successfully")
    }
}
