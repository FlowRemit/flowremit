import "FungibleToken"
import "FlowToken"

/// FlowRemit - International payroll system on Flow blockchain
/// Manages company treasuries, contractor registries, and payment records
access(all) contract FlowRemit {

    // ── Storage Paths ──────────────────────────────────────────────
    access(all) let TreasuryStoragePath: StoragePath
    access(all) let TreasuryPublicPath: PublicPath

    // ── Events ─────────────────────────────────────────────────────
    access(all) event ContractInitialized()
    access(all) event TreasuryCreated(owner: Address)
    access(all) event FundsDeposited(owner: Address, amount: UFix64)
    access(all) event FundsWithdrawn(owner: Address, amount: UFix64)
    access(all) event ContractorAdded(treasury: Address, wallet: Address, email: String, monthlyAmount: UFix64)
    access(all) event ContractorRemoved(treasury: Address, wallet: Address)
    access(all) event ContractorUpdated(treasury: Address, wallet: Address, monthlyAmount: UFix64)
    access(all) event PaymentExecuted(treasury: Address, contractor: Address, amount: UFix64)
    access(all) event PaymentFailed(treasury: Address, contractor: Address, amount: UFix64, reason: String)
    access(all) event ScheduleRegistered(treasury: Address, scheduleId: UInt64, frequency: UInt8, nextExecution: UFix64)
    access(all) event ScheduleCancelled(treasury: Address, scheduleId: UInt64)
    access(all) event InsufficientBalance(treasury: Address, required: UFix64, available: UFix64)

    // ── Entitlements ───────────────────────────────────────────────
    access(all) entitlement Admin
    access(all) entitlement Withdraw

    // ── Frequency Enum ─────────────────────────────────────────────
    access(all) enum Frequency: UInt8 {
        access(all) case Weekly
        access(all) case BiWeekly
        access(all) case Monthly
    }

    // ── Contractor Info ────────────────────────────────────────────
    access(all) struct ContractorInfo {
        access(all) let wallet: Address
        access(all) let email: String
        access(all) let paymentAmount: UFix64
        access(all) let addedAt: UFix64

        init(wallet: Address, email: String, paymentAmount: UFix64) {
            self.wallet = wallet
            self.email = email
            self.paymentAmount = paymentAmount
            self.addedAt = getCurrentBlock().timestamp
        }
    }

    // ── Payment Record ─────────────────────────────────────────────
    access(all) struct PaymentRecord {
        access(all) let contractor: Address
        access(all) let amount: UFix64
        access(all) let success: Bool
        access(all) let timestamp: UFix64
        access(all) let reason: String

        init(contractor: Address, amount: UFix64, success: Bool, reason: String) {
            self.contractor = contractor
            self.amount = amount
            self.success = success
            self.timestamp = getCurrentBlock().timestamp
            self.reason = reason
        }
    }

    // ── Schedule Info ──────────────────────────────────────────────
    access(all) struct ScheduleInfo {
        access(all) let scheduleId: UInt64
        access(all) let frequency: Frequency
        access(all) let nextExecution: UFix64
        access(all) let active: Bool
        access(all) let contractorCount: Int
        access(all) let totalPerPeriod: UFix64

        init(
            scheduleId: UInt64,
            frequency: Frequency,
            nextExecution: UFix64,
            active: Bool,
            contractorCount: Int,
            totalPerPeriod: UFix64
        ) {
            self.scheduleId = scheduleId
            self.frequency = frequency
            self.nextExecution = nextExecution
            self.active = active
            self.contractorCount = contractorCount
            self.totalPerPeriod = totalPerPeriod
        }
    }

    // ── Treasury Public Interface ──────────────────────────────────
    access(all) resource interface TreasuryPublic {
        access(all) view fun getBalance(): UFix64
        access(all) view fun getContractors(): [ContractorInfo]
        access(all) view fun getContractor(wallet: Address): ContractorInfo?
        access(all) view fun getContractorCount(): Int
        access(all) view fun getPaymentHistory(): [PaymentRecord]
        access(all) view fun getSchedules(): [ScheduleInfo]
        access(all) view fun getTotalPayrollPerPeriod(): UFix64
    }

    // ── Treasury Resource ──────────────────────────────────────────
    access(all) resource Treasury: TreasuryPublic, FungibleToken.Receiver {
        access(self) var vault: @FlowToken.Vault
        access(self) var contractors: {Address: ContractorInfo}
        access(self) var paymentHistory: [PaymentRecord]
        access(self) var schedules: {UInt64: ScheduleInfo}
        access(self) var nextScheduleId: UInt64

        init() {
            self.vault <- FlowToken.createEmptyVault(vaultType: Type<@FlowToken.Vault>()) as! @FlowToken.Vault
            self.contractors = {}
            self.paymentHistory = []
            self.schedules = {}
            self.nextScheduleId = 1
        }

        // ── FungibleToken.Receiver ─────────────────────────────────
        access(all) view fun getSupportedVaultTypes(): {Type: Bool} {
            return {Type<@FlowToken.Vault>(): true}
        }

        access(all) view fun isSupportedVaultType(type: Type): Bool {
            return type == Type<@FlowToken.Vault>()
        }

        access(all) fun deposit(from: @{FungibleToken.Vault}) {
            let amount = from.balance
            self.vault.deposit(from: <-from)
            emit FundsDeposited(owner: self.owner?.address ?? panic("No owner"), amount: amount)
        }

        // ── Public Queries ─────────────────────────────────────────
        access(all) view fun getBalance(): UFix64 {
            return self.vault.balance
        }

        access(all) view fun getContractors(): [ContractorInfo] {
            return self.contractors.values
        }

        access(all) view fun getContractor(wallet: Address): ContractorInfo? {
            return self.contractors[wallet]
        }

        access(all) view fun getContractorCount(): Int {
            return self.contractors.length
        }

        access(all) view fun getPaymentHistory(): [PaymentRecord] {
            return self.paymentHistory
        }

        access(all) view fun getSchedules(): [ScheduleInfo] {
            return self.schedules.values
        }

        access(all) view fun getTotalPayrollPerPeriod(): UFix64 {
            var total: UFix64 = 0.0
            for contractor in self.contractors.values {
                total = total + contractor.paymentAmount
            }
            return total
        }

        // ── Admin Functions ────────────────────────────────────────
        access(Admin) fun addContractor(wallet: Address, email: String, paymentAmount: UFix64) {
            pre {
                paymentAmount > 0.0: "Payment amount must be positive"
            }
            let info = ContractorInfo(wallet: wallet, email: email, paymentAmount: paymentAmount)
            self.contractors[wallet] = info
            emit ContractorAdded(
                treasury: self.owner?.address ?? panic("No owner"),
                wallet: wallet,
                email: email,
                monthlyAmount: paymentAmount
            )
        }

        access(Admin) fun removeContractor(wallet: Address) {
            pre {
                self.contractors[wallet] != nil: "Contractor not found"
            }
            self.contractors.remove(key: wallet)
            emit ContractorRemoved(
                treasury: self.owner?.address ?? panic("No owner"),
                wallet: wallet
            )
        }

        access(Admin) fun updateContractorAmount(wallet: Address, newAmount: UFix64) {
            pre {
                self.contractors[wallet] != nil: "Contractor not found"
                newAmount > 0.0: "Payment amount must be positive"
            }
            let existing = self.contractors[wallet]!
            self.contractors[wallet] = ContractorInfo(
                wallet: wallet,
                email: existing.email,
                paymentAmount: newAmount
            )
            emit ContractorUpdated(
                treasury: self.owner?.address ?? panic("No owner"),
                wallet: wallet,
                monthlyAmount: newAmount
            )
        }

        access(Admin) fun registerSchedule(frequency: Frequency, nextExecution: UFix64): UInt64 {
            let id = self.nextScheduleId
            self.nextScheduleId = self.nextScheduleId + 1
            let info = ScheduleInfo(
                scheduleId: id,
                frequency: frequency,
                nextExecution: nextExecution,
                active: true,
                contractorCount: self.contractors.length,
                totalPerPeriod: self.getTotalPayrollPerPeriod()
            )
            self.schedules[id] = info
            emit ScheduleRegistered(
                treasury: self.owner?.address ?? panic("No owner"),
                scheduleId: id,
                frequency: frequency.rawValue,
                nextExecution: nextExecution
            )
            return id
        }

        access(Admin) fun cancelSchedule(scheduleId: UInt64) {
            pre {
                self.schedules[scheduleId] != nil: "Schedule not found"
            }
            self.schedules.remove(key: scheduleId)
            emit ScheduleCancelled(
                treasury: self.owner?.address ?? panic("No owner"),
                scheduleId: scheduleId
            )
        }

        // ── Withdraw for Payments (callable by PaymentHandler) ─────
        access(Withdraw) fun withdrawForPayment(amount: UFix64): @{FungibleToken.Vault} {
            pre {
                amount > 0.0: "Amount must be positive"
                self.vault.balance >= amount: "Insufficient balance"
            }
            let withdrawn <- self.vault.withdraw(amount: amount)
            emit FundsWithdrawn(
                owner: self.owner?.address ?? panic("No owner"),
                amount: amount
            )
            return <-withdrawn
        }

        // ── Execute Payroll (callable by handler) ──────────────────
        access(Withdraw) fun executePayroll(): [PaymentRecord] {
            let ownerAddr = self.owner?.address ?? panic("No owner")
            var records: [PaymentRecord] = []
            let totalRequired = self.getTotalPayrollPerPeriod()

            if self.vault.balance < totalRequired {
                emit InsufficientBalance(
                    treasury: ownerAddr,
                    required: totalRequired,
                    available: self.vault.balance
                )
            }

            for contractorAddr in self.contractors.keys {
                let contractor = self.contractors[contractorAddr]!
                let amount = contractor.paymentAmount

                if self.vault.balance < amount {
                    let record = PaymentRecord(
                        contractor: contractorAddr,
                        amount: amount,
                        success: false,
                        reason: "Insufficient balance"
                    )
                    records.append(record)
                    self.paymentHistory.append(record)
                    emit PaymentFailed(
                        treasury: ownerAddr,
                        contractor: contractorAddr,
                        amount: amount,
                        reason: "Insufficient balance"
                    )
                    continue
                }

                let payment <- self.vault.withdraw(amount: amount)
                let receiverRef = getAccount(contractorAddr)
                    .capabilities.get<&{FungibleToken.Receiver}>(/public/flowTokenReceiver)
                    .borrow()

                if receiverRef == nil {
                    self.vault.deposit(from: <-payment)
                    let record = PaymentRecord(
                        contractor: contractorAddr,
                        amount: amount,
                        success: false,
                        reason: "Invalid receiver capability"
                    )
                    records.append(record)
                    self.paymentHistory.append(record)
                    emit PaymentFailed(
                        treasury: ownerAddr,
                        contractor: contractorAddr,
                        amount: amount,
                        reason: "Invalid receiver capability"
                    )
                    continue
                }

                receiverRef!.deposit(from: <-payment)
                let record = PaymentRecord(
                    contractor: contractorAddr,
                    amount: amount,
                    success: true,
                    reason: ""
                )
                records.append(record)
                self.paymentHistory.append(record)
                emit PaymentExecuted(
                    treasury: ownerAddr,
                    contractor: contractorAddr,
                    amount: amount
                )
            }

            return records
        }
    }

    // ── Public Functions ───────────────────────────────────────────
    access(all) fun createTreasury(): @Treasury {
        return <- create Treasury()
    }

    init() {
        self.TreasuryStoragePath = /storage/FlowRemitTreasury
        self.TreasuryPublicPath = /public/FlowRemitTreasury
        emit ContractInitialized()
    }
}
