"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import { parse } from "csv-parse/sync";

// ── Types ───────────────────────────────────────────────────────────
interface Contractor {
  email: string;
  wallet: string;
  amount: number;
}

interface Schedule {
  id: string;
  frequency: string;
  cronExpression: string;
  nextExecution: string | null;
  status: string;
  executions: Array<{
    id: string;
    status: string;
    txHash: string | null;
    successCount: number;
    failCount: number;
    totalAmount: number;
    executedAt: string;
  }>;
}

interface TreasuryInfo {
  balance: string;
  contractors: Array<{
    wallet: string;
    email: string;
    paymentAmount: string;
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

type Tab = "dashboard" | "schedule" | "history" | "contractors";

// ── API Helpers ─────────────────────────────────────────────────────
async function apiPost(body: Record<string, unknown>) {
  const res = await fetch("/api/payments", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const err = await res.json();
    throw new Error(err.error || "Request failed");
  }
  return res.json();
}

async function apiGet(params: Record<string, string>) {
  const qs = new URLSearchParams(params).toString();
  const res = await fetch(`/api/payments?${qs}`);
  if (!res.ok) {
    const err = await res.json();
    throw new Error(err.error || "Request failed");
  }
  return res.json();
}

// ── Countdown Hook ──────────────────────────────────────────────────
function useCountdown(targetDate: string | null) {
  const [timeLeft, setTimeLeft] = useState("");

  useEffect(() => {
    if (!targetDate) {
      setTimeLeft("No scheduled payment");
      return;
    }

    const update = () => {
      const now = new Date().getTime();
      const target = new Date(targetDate).getTime();
      const diff = target - now;

      if (diff <= 0) {
        setTimeLeft("Executing now...");
        return;
      }

      const days = Math.floor(diff / (1000 * 60 * 60 * 24));
      const hours = Math.floor((diff % (1000 * 60 * 60 * 24)) / (1000 * 60 * 60));
      const minutes = Math.floor((diff % (1000 * 60 * 60)) / (1000 * 60));
      const seconds = Math.floor((diff % (1000 * 60)) / 1000);

      const parts = [];
      if (days > 0) parts.push(`${days}d`);
      parts.push(`${hours}h`);
      parts.push(`${minutes}m`);
      parts.push(`${seconds}s`);
      setTimeLeft(parts.join(" "));
    };

    update();
    const interval = setInterval(update, 1000);
    return () => clearInterval(interval);
  }, [targetDate]);

  return timeLeft;
}

// ── Main Page Component ─────────────────────────────────────────────
export default function Home() {
  // State
  const [wallet, setWallet] = useState("");
  const [connected, setConnected] = useState(false);
  const [tab, setTab] = useState<Tab>("dashboard");
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState<{ type: "success" | "error"; text: string } | null>(null);
  const [initialized, setInitialized] = useState(false);

  // Data
  const [treasury, setTreasury] = useState<TreasuryInfo | null>(null);
  const [schedules, setSchedules] = useState<Schedule[]>([]);
  const [nextPayment, setNextPayment] = useState<string | null>(null);

  // Schedule form
  const [contractors, setContractors] = useState<Contractor[]>([]);
  const [frequency, setFrequency] = useState<"WEEKLY" | "BIWEEKLY" | "MONTHLY">("MONTHLY");
  const [dayOfMonth, setDayOfMonth] = useState(15);
  const [dayOfWeek, setDayOfWeek] = useState(1); // Monday
  const [hour, setHour] = useState(9);
  const [minute, setMinute] = useState(0);

  // Deposit form
  const [depositAmount, setDepositAmount] = useState("");

  // CSV file ref
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Countdown
  const countdown = useCountdown(nextPayment);

  // Show message helper
  const showMessage = (type: "success" | "error", text: string) => {
    setMessage({ type, text });
    setTimeout(() => setMessage(null), 5000);
  };

  // ── Fetch Data ──────────────────────────────────────────────────
  const fetchData = useCallback(async () => {
    if (!wallet) return;
    try {
      const [treasuryRes, schedulesRes, nextRes] = await Promise.all([
        apiGet({ action: "treasury", wallet }),
        apiGet({ action: "schedules", wallet }),
        apiGet({ action: "next", wallet }),
      ]);
      setTreasury(treasuryRes.treasury);
      setSchedules(schedulesRes.schedules || []);
      if (nextRes.nextPayment?.nextExecution) {
        setNextPayment(nextRes.nextPayment.nextExecution);
      }
    } catch {
      // Silently handle - treasury may not exist yet
    }
  }, [wallet]);

  useEffect(() => {
    if (connected && wallet) {
      fetchData();
      const interval = setInterval(fetchData, 30000);
      return () => clearInterval(interval);
    }
  }, [connected, wallet, fetchData]);

  // ── Connect Wallet ────────────────────────────────────────────
  const handleConnect = () => {
    if (!wallet.startsWith("0x") || wallet.length < 18) {
      showMessage("error", "Enter a valid Flow address (0x...)");
      return;
    }
    setConnected(true);
    showMessage("success", "Connected to " + wallet);
  };

  // ── Initialize Handler ────────────────────────────────────────
  const handleInitialize = async () => {
    setLoading(true);
    try {
      const res = await apiPost({
        action: "init",
        companyWallet: wallet,
        companyName: "My Company",
      });
      setInitialized(true);
      showMessage("success", `Initialized! TX: ${res.txHash}`);
      fetchData();
    } catch (e) {
      showMessage("error", e instanceof Error ? e.message : "Failed to initialize");
    } finally {
      setLoading(false);
    }
  };

  // ── Deposit ───────────────────────────────────────────────────
  const handleDeposit = async () => {
    const amount = parseFloat(depositAmount);
    if (isNaN(amount) || amount <= 0) {
      showMessage("error", "Enter a valid amount");
      return;
    }
    setLoading(true);
    try {
      const res = await apiPost({
        action: "deposit",
        companyWallet: wallet,
        amount,
      });
      showMessage("success", `Deposited ${amount} FLOW! TX: ${res.txHash}`);
      setDepositAmount("");
      fetchData();
    } catch (e) {
      showMessage("error", e instanceof Error ? e.message : "Deposit failed");
    } finally {
      setLoading(false);
    }
  };

  // ── CSV Upload ────────────────────────────────────────────────
  const handleCSVUpload = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        const text = e.target?.result as string;
        const records = parse(text, {
          columns: true,
          skip_empty_lines: true,
          trim: true,
        }) as Array<Record<string, string>>;

        const parsed: Contractor[] = records.map((row) => ({
          email: row.email || row.Email || row.EMAIL || "",
          wallet: row.wallet || row.Wallet || row.wallet_address || row.address || "",
          amount: parseFloat(row.amount || row.Amount || row.monthly_amount || "0"),
        }));

        const valid = parsed.filter(
          (c) => c.email && c.wallet.startsWith("0x") && c.amount > 0
        );

        if (valid.length === 0) {
          showMessage("error", "No valid contractors found. CSV must have email, wallet, amount columns.");
          return;
        }

        setContractors(valid);
        showMessage("success", `Loaded ${valid.length} contractors from CSV`);
      } catch {
        showMessage("error", "Failed to parse CSV file");
      }
    };
    reader.readAsText(file);
  };

  // ── Build Cron Expression ─────────────────────────────────────
  const buildCronExpression = (): string => {
    const min = minute;
    const hr = hour;

    switch (frequency) {
      case "MONTHLY":
        return `${min} ${hr} ${dayOfMonth} * *`;
      case "BIWEEKLY":
        // Bi-weekly: every other week on the specified day
        return `${min} ${hr} * * ${dayOfWeek}`;
      case "WEEKLY":
        return `${min} ${hr} * * ${dayOfWeek}`;
      default:
        return `${min} ${hr} 15 * *`;
    }
  };

  // ── Schedule Payroll ──────────────────────────────────────────
  const handleSchedulePayroll = async () => {
    if (contractors.length === 0) {
      showMessage("error", "Upload a CSV with contractors first");
      return;
    }

    setLoading(true);
    try {
      const cronExpr = buildCronExpression();
      const res = await apiPost({
        action: "schedule",
        companyWallet: wallet,
        contractors: contractors.map((c) => ({
          email: c.email,
          wallet: c.wallet,
          amount: c.amount,
        })),
        frequency,
        cronExpression: cronExpr,
      });

      showMessage(
        "success",
        `Payroll scheduled! TX: ${res.txHash}. Next payment: ${res.nextExecution}`
      );
      setTab("dashboard");
      fetchData();
    } catch (e) {
      showMessage("error", e instanceof Error ? e.message : "Failed to schedule");
    } finally {
      setLoading(false);
    }
  };

  // ── Cancel Schedule ───────────────────────────────────────────
  const handleCancelSchedule = async (scheduleId: string) => {
    if (!confirm("Cancel this payroll schedule? This cannot be undone.")) return;
    setLoading(true);
    try {
      const res = await apiPost({
        action: "cancel",
        scheduleId,
      });
      showMessage("success", `Schedule cancelled. TX: ${res.txHash}`);
      fetchData();
    } catch (e) {
      showMessage("error", e instanceof Error ? e.message : "Failed to cancel");
    } finally {
      setLoading(false);
    }
  };

  // ── Sync State ────────────────────────────────────────────────
  const handleSync = async () => {
    setLoading(true);
    try {
      await apiPost({ action: "sync", companyWallet: wallet });
      showMessage("success", "State synced from blockchain");
      fetchData();
    } catch (e) {
      showMessage("error", e instanceof Error ? e.message : "Sync failed");
    } finally {
      setLoading(false);
    }
  };

  // ── Frequency Labels ──────────────────────────────────────────
  const frequencyLabel: Record<string, string> = {
    WEEKLY: "Weekly",
    BIWEEKLY: "Bi-Weekly",
    MONTHLY: "Monthly",
  };

  const dayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

  // ── Landing (Not Connected) ───────────────────────────────────
  if (!connected) {
    return (
      <div className="min-h-screen flex flex-col items-center justify-center px-4">
        <div className="max-w-lg w-full text-center">
          <h1 className="text-5xl font-bold mb-2">
            <span className="text-[#00ef8b]">Flow</span>Remit
          </h1>
          <p className="text-gray-400 text-lg mb-8">
            Autonomous international payroll on Flow blockchain.
            <br />
            3-second payments. Zero fees. No cron jobs.
          </p>

          <div className="bg-gray-900 rounded-xl p-6 border border-gray-800">
            <h2 className="text-lg font-semibold mb-4">Connect Your Company Wallet</h2>
            <input
              type="text"
              placeholder="0x your Flow address..."
              value={wallet}
              onChange={(e) => setWallet(e.target.value)}
              className="w-full px-4 py-3 bg-gray-800 border border-gray-700 rounded-lg text-white placeholder-gray-500 mb-4 focus:outline-none focus:border-[#00ef8b]"
            />
            <button
              onClick={handleConnect}
              className="w-full py-3 bg-[#00ef8b] text-gray-950 font-semibold rounded-lg hover:bg-[#00d47a] transition-colors"
            >
              Connect Wallet
            </button>
          </div>

          <div className="mt-12 grid grid-cols-3 gap-6 text-center">
            <div>
              <div className="text-3xl font-bold text-[#00ef8b]">3s</div>
              <div className="text-gray-500 text-sm">Payment Speed</div>
            </div>
            <div>
              <div className="text-3xl font-bold text-[#00ef8b]">$0</div>
              <div className="text-gray-500 text-sm">Platform Fees</div>
            </div>
            <div>
              <div className="text-3xl font-bold text-[#00ef8b]">100%</div>
              <div className="text-gray-500 text-sm">On-Chain</div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  // ── Dashboard ─────────────────────────────────────────────────
  return (
    <div className="min-h-screen">
      {/* Header */}
      <header className="border-b border-gray-800 px-6 py-4">
        <div className="max-w-7xl mx-auto flex items-center justify-between">
          <h1 className="text-xl font-bold">
            <span className="text-[#00ef8b]">Flow</span>Remit
          </h1>
          <div className="flex items-center gap-4">
            <button
              onClick={handleSync}
              disabled={loading}
              className="px-3 py-1.5 text-sm bg-gray-800 rounded-lg hover:bg-gray-700 transition-colors disabled:opacity-50"
            >
              Sync
            </button>
            <span className="text-sm text-gray-400 font-mono">
              {wallet.slice(0, 6)}...{wallet.slice(-4)}
            </span>
            <button
              onClick={() => { setConnected(false); setWallet(""); }}
              className="text-sm text-gray-500 hover:text-gray-300"
            >
              Disconnect
            </button>
          </div>
        </div>
      </header>

      {/* Message Banner */}
      {message && (
        <div
          className={`px-6 py-3 text-center text-sm ${
            message.type === "success"
              ? "bg-green-900/50 text-green-300"
              : "bg-red-900/50 text-red-300"
          }`}
        >
          {message.text}
        </div>
      )}

      <div className="max-w-7xl mx-auto px-6 py-6">
        {/* Initialize Banner */}
        {!initialized && (
          <div className="mb-6 p-4 bg-yellow-900/30 border border-yellow-700/50 rounded-xl">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="font-semibold text-yellow-300">Setup Required</h3>
                <p className="text-sm text-yellow-400/80">
                  Initialize your treasury and payment handler on-chain before scheduling payroll.
                </p>
              </div>
              <button
                onClick={handleInitialize}
                disabled={loading}
                className="px-4 py-2 bg-yellow-600 text-white rounded-lg hover:bg-yellow-500 transition-colors disabled:opacity-50"
              >
                {loading ? "Initializing..." : "Initialize"}
              </button>
            </div>
          </div>
        )}

        {/* Stats Cards */}
        <div className="grid grid-cols-1 md:grid-cols-4 gap-4 mb-6">
          <div className="bg-gray-900 rounded-xl p-4 border border-gray-800">
            <div className="text-sm text-gray-400">Treasury Balance</div>
            <div className="text-2xl font-bold text-[#00ef8b]">
              {treasury ? parseFloat(treasury.balance).toFixed(4) : "0.0000"} FLOW
            </div>
          </div>
          <div className="bg-gray-900 rounded-xl p-4 border border-gray-800">
            <div className="text-sm text-gray-400">Contractors</div>
            <div className="text-2xl font-bold">
              {treasury?.contractors.length || 0}
            </div>
          </div>
          <div className="bg-gray-900 rounded-xl p-4 border border-gray-800">
            <div className="text-sm text-gray-400">Active Schedules</div>
            <div className="text-2xl font-bold">
              {schedules.filter((s) => s.status === "ACTIVE").length}
            </div>
          </div>
          <div className="bg-gray-900 rounded-xl p-4 border border-gray-800">
            <div className="text-sm text-gray-400">Next Payment</div>
            <div className="text-lg font-bold text-[#00ef8b]">{countdown}</div>
          </div>
        </div>

        {/* Balance Warning */}
        {treasury && schedules.some((s) => s.status === "ACTIVE") && (
          (() => {
            const totalPerPeriod = treasury.contractors.reduce(
              (sum, c) => sum + parseFloat(c.paymentAmount),
              0
            );
            const balance = parseFloat(treasury.balance);
            if (balance < totalPerPeriod && totalPerPeriod > 0) {
              return (
                <div className="mb-6 p-4 bg-red-900/30 border border-red-700/50 rounded-xl">
                  <div className="text-red-300 font-semibold">
                    Low Balance Warning
                  </div>
                  <div className="text-sm text-red-400">
                    Treasury balance ({balance.toFixed(4)} FLOW) is less than next payroll ({totalPerPeriod.toFixed(4)} FLOW).
                    Deposit more funds to avoid payment failures.
                  </div>
                </div>
              );
            }
            return null;
          })()
        )}

        {/* Deposit Section */}
        <div className="mb-6 bg-gray-900 rounded-xl p-4 border border-gray-800">
          <h3 className="font-semibold mb-3">Deposit FLOW to Treasury</h3>
          <div className="flex gap-3">
            <input
              type="number"
              step="0.01"
              placeholder="Amount (FLOW)"
              value={depositAmount}
              onChange={(e) => setDepositAmount(e.target.value)}
              className="flex-1 px-4 py-2 bg-gray-800 border border-gray-700 rounded-lg text-white placeholder-gray-500 focus:outline-none focus:border-[#00ef8b]"
            />
            <button
              onClick={handleDeposit}
              disabled={loading}
              className="px-6 py-2 bg-[#00ef8b] text-gray-950 font-semibold rounded-lg hover:bg-[#00d47a] transition-colors disabled:opacity-50"
            >
              {loading ? "Depositing..." : "Deposit"}
            </button>
          </div>
        </div>

        {/* Tab Navigation */}
        <div className="flex gap-1 mb-6 bg-gray-900 rounded-xl p-1 border border-gray-800">
          {(["dashboard", "schedule", "history", "contractors"] as Tab[]).map((t) => (
            <button
              key={t}
              onClick={() => setTab(t)}
              className={`flex-1 py-2 rounded-lg text-sm font-medium transition-colors ${
                tab === t
                  ? "bg-[#00ef8b] text-gray-950"
                  : "text-gray-400 hover:text-white"
              }`}
            >
              {t.charAt(0).toUpperCase() + t.slice(1)}
            </button>
          ))}
        </div>

        {/* Dashboard Tab */}
        {tab === "dashboard" && (
          <div className="space-y-4">
            <h2 className="text-lg font-semibold">Active Schedules</h2>
            {schedules.length === 0 ? (
              <div className="bg-gray-900 rounded-xl p-8 border border-gray-800 text-center text-gray-500">
                No active schedules. Go to the Schedule tab to create one.
              </div>
            ) : (
              schedules.map((schedule) => (
                <div
                  key={schedule.id}
                  className="bg-gray-900 rounded-xl p-4 border border-gray-800"
                >
                  <div className="flex items-center justify-between mb-3">
                    <div>
                      <span
                        className={`inline-block px-2 py-0.5 rounded text-xs font-medium mr-2 ${
                          schedule.status === "ACTIVE"
                            ? "bg-green-900/50 text-green-400"
                            : schedule.status === "CANCELLED"
                            ? "bg-red-900/50 text-red-400"
                            : "bg-yellow-900/50 text-yellow-400"
                        }`}
                      >
                        {schedule.status}
                      </span>
                      <span className="text-sm text-gray-400">
                        {frequencyLabel[schedule.frequency]} &middot;{" "}
                        <code className="text-gray-500">{schedule.cronExpression}</code>
                      </span>
                    </div>
                    {schedule.status === "ACTIVE" && (
                      <button
                        onClick={() => handleCancelSchedule(schedule.id)}
                        disabled={loading}
                        className="px-3 py-1 text-sm bg-red-900/50 text-red-400 rounded-lg hover:bg-red-900 transition-colors disabled:opacity-50"
                      >
                        Cancel
                      </button>
                    )}
                  </div>
                  {schedule.nextExecution && (
                    <div className="text-sm text-gray-400">
                      Next: {new Date(schedule.nextExecution).toLocaleString()}
                    </div>
                  )}
                  {schedule.executions.length > 0 && (
                    <div className="mt-3 border-t border-gray-800 pt-3">
                      <div className="text-xs text-gray-500 mb-2">
                        Recent Executions
                      </div>
                      {schedule.executions.slice(0, 3).map((exec) => (
                        <div
                          key={exec.id}
                          className="flex items-center justify-between text-sm py-1"
                        >
                          <span
                            className={
                              exec.status === "SUCCESS"
                                ? "text-green-400"
                                : exec.status === "PARTIAL"
                                ? "text-yellow-400"
                                : "text-red-400"
                            }
                          >
                            {exec.status} ({exec.successCount}/{exec.successCount + exec.failCount})
                          </span>
                          <span className="text-gray-500">
                            {exec.totalAmount.toFixed(4)} FLOW &middot;{" "}
                            {new Date(exec.executedAt).toLocaleDateString()}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ))
            )}
          </div>
        )}

        {/* Schedule Tab */}
        {tab === "schedule" && (
          <div className="space-y-6">
            <h2 className="text-lg font-semibold">Schedule New Payroll</h2>

            {/* CSV Upload */}
            <div className="bg-gray-900 rounded-xl p-4 border border-gray-800">
              <h3 className="font-medium mb-3">1. Upload Contractor List (CSV)</h3>
              <p className="text-sm text-gray-400 mb-3">
                CSV columns: <code className="text-gray-300">email, wallet, amount</code>
              </p>
              <div className="flex gap-3 items-center">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".csv"
                  onChange={handleCSVUpload}
                  className="flex-1 text-sm file:mr-4 file:py-2 file:px-4 file:rounded-lg file:border-0 file:bg-gray-800 file:text-gray-300 hover:file:bg-gray-700"
                />
                {contractors.length > 0 && (
                  <span className="text-sm text-[#00ef8b]">
                    {contractors.length} contractors loaded
                  </span>
                )}
              </div>

              {/* Manual add */}
              <div className="mt-4 border-t border-gray-800 pt-4">
                <p className="text-sm text-gray-400 mb-2">Or add manually:</p>
                <ManualContractorForm
                  onAdd={(c) => {
                    setContractors((prev) => [...prev, c]);
                    showMessage("success", `Added ${c.email}`);
                  }}
                />
              </div>
            </div>

            {/* Contractor Preview */}
            {contractors.length > 0 && (
              <div className="bg-gray-900 rounded-xl p-4 border border-gray-800">
                <div className="flex items-center justify-between mb-3">
                  <h3 className="font-medium">
                    Contractors ({contractors.length})
                  </h3>
                  <div className="text-sm text-gray-400">
                    Total:{" "}
                    <span className="text-[#00ef8b] font-medium">
                      {contractors.reduce((s, c) => s + c.amount, 0).toFixed(4)} FLOW
                    </span>
                    /period
                  </div>
                </div>
                <div className="max-h-48 overflow-y-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="text-gray-500 border-b border-gray-800">
                        <th className="text-left py-1">Email</th>
                        <th className="text-left py-1">Wallet</th>
                        <th className="text-right py-1">Amount</th>
                        <th className="text-right py-1"></th>
                      </tr>
                    </thead>
                    <tbody>
                      {contractors.map((c, i) => (
                        <tr key={i} className="border-b border-gray-800/50">
                          <td className="py-1.5">{c.email}</td>
                          <td className="py-1.5 font-mono text-gray-400">
                            {c.wallet.slice(0, 8)}...{c.wallet.slice(-4)}
                          </td>
                          <td className="py-1.5 text-right">{c.amount.toFixed(4)}</td>
                          <td className="py-1.5 text-right">
                            <button
                              onClick={() =>
                                setContractors((prev) => prev.filter((_, idx) => idx !== i))
                              }
                              className="text-red-400 hover:text-red-300 text-xs"
                            >
                              Remove
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {/* Schedule Config */}
            <div className="bg-gray-900 rounded-xl p-4 border border-gray-800">
              <h3 className="font-medium mb-4">2. Configure Schedule</h3>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {/* Frequency */}
                <div>
                  <label className="block text-sm text-gray-400 mb-1">Frequency</label>
                  <select
                    value={frequency}
                    onChange={(e) => setFrequency(e.target.value as typeof frequency)}
                    className="w-full px-3 py-2 bg-gray-800 border border-gray-700 rounded-lg text-white focus:outline-none focus:border-[#00ef8b]"
                  >
                    <option value="WEEKLY">Weekly</option>
                    <option value="BIWEEKLY">Bi-Weekly</option>
                    <option value="MONTHLY">Monthly</option>
                  </select>
                </div>

                {/* Day of Month (for Monthly) */}
                {frequency === "MONTHLY" && (
                  <div>
                    <label className="block text-sm text-gray-400 mb-1">Day of Month</label>
                    <select
                      value={dayOfMonth}
                      onChange={(e) => setDayOfMonth(parseInt(e.target.value))}
                      className="w-full px-3 py-2 bg-gray-800 border border-gray-700 rounded-lg text-white focus:outline-none focus:border-[#00ef8b]"
                    >
                      {Array.from({ length: 28 }, (_, i) => i + 1).map((d) => (
                        <option key={d} value={d}>{d}</option>
                      ))}
                    </select>
                  </div>
                )}

                {/* Day of Week (for Weekly/BiWeekly) */}
                {(frequency === "WEEKLY" || frequency === "BIWEEKLY") && (
                  <div>
                    <label className="block text-sm text-gray-400 mb-1">Day of Week</label>
                    <select
                      value={dayOfWeek}
                      onChange={(e) => setDayOfWeek(parseInt(e.target.value))}
                      className="w-full px-3 py-2 bg-gray-800 border border-gray-700 rounded-lg text-white focus:outline-none focus:border-[#00ef8b]"
                    >
                      {dayNames.map((name, i) => (
                        <option key={i} value={i}>{name}</option>
                      ))}
                    </select>
                  </div>
                )}

                {/* Time */}
                <div>
                  <label className="block text-sm text-gray-400 mb-1">Hour (UTC)</label>
                  <select
                    value={hour}
                    onChange={(e) => setHour(parseInt(e.target.value))}
                    className="w-full px-3 py-2 bg-gray-800 border border-gray-700 rounded-lg text-white focus:outline-none focus:border-[#00ef8b]"
                  >
                    {Array.from({ length: 24 }, (_, i) => i).map((h) => (
                      <option key={h} value={h}>
                        {h.toString().padStart(2, "0")}:00
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-sm text-gray-400 mb-1">Minute</label>
                  <select
                    value={minute}
                    onChange={(e) => setMinute(parseInt(e.target.value))}
                    className="w-full px-3 py-2 bg-gray-800 border border-gray-700 rounded-lg text-white focus:outline-none focus:border-[#00ef8b]"
                  >
                    {[0, 15, 30, 45].map((m) => (
                      <option key={m} value={m}>
                        :{m.toString().padStart(2, "0")}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="mt-4 p-3 bg-gray-800 rounded-lg">
                <span className="text-sm text-gray-400">Cron expression: </span>
                <code className="text-[#00ef8b] font-mono">{buildCronExpression()}</code>
              </div>
            </div>

            {/* Submit */}
            <button
              onClick={handleSchedulePayroll}
              disabled={loading || contractors.length === 0}
              className="w-full py-4 bg-[#00ef8b] text-gray-950 font-bold text-lg rounded-xl hover:bg-[#00d47a] transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {loading ? "Scheduling..." : "Schedule Payroll On-Chain"}
            </button>
          </div>
        )}

        {/* History Tab */}
        {tab === "history" && (
          <div className="space-y-4">
            <h2 className="text-lg font-semibold">Payment History</h2>
            {treasury?.paymentHistory && treasury.paymentHistory.length > 0 ? (
              <div className="bg-gray-900 rounded-xl border border-gray-800 overflow-hidden">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-gray-500 border-b border-gray-800 bg-gray-900/50">
                      <th className="text-left px-4 py-3">Contractor</th>
                      <th className="text-right px-4 py-3">Amount</th>
                      <th className="text-center px-4 py-3">Status</th>
                      <th className="text-right px-4 py-3">Time</th>
                    </tr>
                  </thead>
                  <tbody>
                    {treasury.paymentHistory.map((payment, i) => (
                      <tr key={i} className="border-b border-gray-800/50">
                        <td className="px-4 py-3 font-mono text-gray-400">
                          {payment.contractor.slice(0, 8)}...{payment.contractor.slice(-4)}
                        </td>
                        <td className="px-4 py-3 text-right">
                          {parseFloat(payment.amount).toFixed(4)} FLOW
                        </td>
                        <td className="px-4 py-3 text-center">
                          <span
                            className={`inline-block px-2 py-0.5 rounded text-xs font-medium ${
                              payment.success
                                ? "bg-green-900/50 text-green-400"
                                : "bg-red-900/50 text-red-400"
                            }`}
                          >
                            {payment.success ? "SUCCESS" : "FAILED"}
                          </span>
                        </td>
                        <td className="px-4 py-3 text-right text-gray-500">
                          {new Date(parseFloat(payment.timestamp) * 1000).toLocaleString()}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="bg-gray-900 rounded-xl p-8 border border-gray-800 text-center text-gray-500">
                No payment history yet. Payments will appear here after the first scheduled execution.
              </div>
            )}
          </div>
        )}

        {/* Contractors Tab */}
        {tab === "contractors" && (
          <div className="space-y-4">
            <h2 className="text-lg font-semibold">Registered Contractors</h2>
            {treasury?.contractors && treasury.contractors.length > 0 ? (
              <div className="bg-gray-900 rounded-xl border border-gray-800 overflow-hidden">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-gray-500 border-b border-gray-800 bg-gray-900/50">
                      <th className="text-left px-4 py-3">Email</th>
                      <th className="text-left px-4 py-3">Wallet</th>
                      <th className="text-right px-4 py-3">Amount/Period</th>
                    </tr>
                  </thead>
                  <tbody>
                    {treasury.contractors.map((c, i) => (
                      <tr key={i} className="border-b border-gray-800/50">
                        <td className="px-4 py-3">{c.email}</td>
                        <td className="px-4 py-3 font-mono text-gray-400">
                          {c.wallet}
                        </td>
                        <td className="px-4 py-3 text-right text-[#00ef8b]">
                          {parseFloat(c.paymentAmount).toFixed(4)} FLOW
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <div className="px-4 py-3 bg-gray-900/50 border-t border-gray-800 text-right text-sm">
                  Total per period:{" "}
                  <span className="text-[#00ef8b] font-semibold">
                    {treasury.contractors
                      .reduce((s, c) => s + parseFloat(c.paymentAmount), 0)
                      .toFixed(4)}{" "}
                    FLOW
                  </span>
                </div>
              </div>
            ) : (
              <div className="bg-gray-900 rounded-xl p-8 border border-gray-800 text-center text-gray-500">
                No contractors registered on-chain yet. Schedule a payroll to register contractors.
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

// ── Manual Contractor Form Component ────────────────────────────────
function ManualContractorForm({
  onAdd,
}: {
  onAdd: (c: Contractor) => void;
}) {
  const [email, setEmail] = useState("");
  const [contractorWallet, setContractorWallet] = useState("");
  const [amount, setAmount] = useState("");

  const handleAdd = () => {
    if (!email || !contractorWallet.startsWith("0x") || !amount || parseFloat(amount) <= 0) {
      return;
    }
    onAdd({ email, wallet: contractorWallet, amount: parseFloat(amount) });
    setEmail("");
    setContractorWallet("");
    setAmount("");
  };

  return (
    <div className="flex gap-2 items-end">
      <div className="flex-1">
        <input
          type="email"
          placeholder="Email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          className="w-full px-3 py-2 bg-gray-800 border border-gray-700 rounded-lg text-white text-sm placeholder-gray-500 focus:outline-none focus:border-[#00ef8b]"
        />
      </div>
      <div className="flex-1">
        <input
          type="text"
          placeholder="0x wallet"
          value={contractorWallet}
          onChange={(e) => setContractorWallet(e.target.value)}
          className="w-full px-3 py-2 bg-gray-800 border border-gray-700 rounded-lg text-white text-sm placeholder-gray-500 focus:outline-none focus:border-[#00ef8b]"
        />
      </div>
      <div className="w-32">
        <input
          type="number"
          step="0.01"
          placeholder="Amount"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
          className="w-full px-3 py-2 bg-gray-800 border border-gray-700 rounded-lg text-white text-sm placeholder-gray-500 focus:outline-none focus:border-[#00ef8b]"
        />
      </div>
      <button
        onClick={handleAdd}
        className="px-4 py-2 bg-gray-700 text-white text-sm rounded-lg hover:bg-gray-600 transition-colors"
      >
        Add
      </button>
    </div>
  );
}
