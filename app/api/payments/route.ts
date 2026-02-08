import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import prisma from "@/lib/db";
import {
  initializePaymentHandler,
  schedulePayroll,
  cancelSchedule,
  queryTreasuryInfo,
  depositToTreasury,
  getPaymentEvents,
  getLatestBlockHeight,
} from "@/lib/flow";

// ── Validation Schemas ──────────────────────────────────────────────
const ScheduleSchema = z.object({
  action: z.literal("schedule"),
  companyWallet: z.string().startsWith("0x"),
  companyName: z.string().optional(),
  contractors: z.array(
    z.object({
      email: z.string().email(),
      wallet: z.string().startsWith("0x"),
      amount: z.number().positive(),
    })
  ).min(1),
  frequency: z.enum(["WEEKLY", "BIWEEKLY", "MONTHLY"]),
  cronExpression: z.string().min(9),
});

const CancelSchema = z.object({
  action: z.literal("cancel"),
  scheduleId: z.string(),
});

const DepositSchema = z.object({
  action: z.literal("deposit"),
  companyWallet: z.string().startsWith("0x"),
  amount: z.number().positive(),
});

const InitSchema = z.object({
  action: z.literal("init"),
  companyWallet: z.string().startsWith("0x"),
  companyName: z.string().optional(),
});

const SyncSchema = z.object({
  action: z.literal("sync"),
  companyWallet: z.string().startsWith("0x"),
});

// ── POST Handler ────────────────────────────────────────────────────
export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const action = body.action;

    switch (action) {
      case "init":
        return handleInit(body);
      case "schedule":
        return handleSchedule(body);
      case "cancel":
        return handleCancel(body);
      case "deposit":
        return handleDeposit(body);
      case "sync":
        return handleSync(body);
      default:
        return NextResponse.json(
          { error: `Unknown action: ${action}` },
          { status: 400 }
        );
    }
  } catch (error) {
    console.error("API Error:", error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Internal server error" },
      { status: 500 }
    );
  }
}

// ── Initialize Payment Handler ──────────────────────────────────────
async function handleInit(body: unknown) {
  const parsed = InitSchema.parse(body);

  // Initialize on-chain resources
  const txHash = await initializePaymentHandler();

  // Ensure company exists in database
  await prisma.company.upsert({
    where: { walletAddress: parsed.companyWallet },
    update: { name: parsed.companyName || "" },
    create: {
      walletAddress: parsed.companyWallet,
      name: parsed.companyName || "",
    },
  });

  return NextResponse.json({
    success: true,
    txHash,
    message: "Payment handler initialized",
  });
}

// ── Schedule Payroll ────────────────────────────────────────────────
async function handleSchedule(body: unknown) {
  const parsed = ScheduleSchema.parse(body);

  // Ensure company exists
  const company = await prisma.company.upsert({
    where: { walletAddress: parsed.companyWallet },
    update: { name: parsed.companyName || "" },
    create: {
      walletAddress: parsed.companyWallet,
      name: parsed.companyName || "",
    },
  });

  // Upsert contractors in database
  for (const contractor of parsed.contractors) {
    await prisma.contractor.upsert({
      where: {
        companyId_walletAddress: {
          companyId: company.id,
          walletAddress: contractor.wallet,
        },
      },
      update: {
        email: contractor.email,
        monthlyAmount: contractor.amount,
        active: true,
      },
      create: {
        companyId: company.id,
        email: contractor.email,
        walletAddress: contractor.wallet,
        monthlyAmount: contractor.amount,
      },
    });
  }

  // Schedule on-chain
  const txHash = await schedulePayroll({
    contractors: parsed.contractors.map((c) => ({
      wallet: c.wallet,
      email: c.email,
      amount: c.amount,
    })),
    frequency: parsed.frequency,
    cronExpression: parsed.cronExpression,
  });

  // Calculate next execution from cron expression
  const nextExecution = calculateNextExecution(parsed.cronExpression);

  // Create schedule in database
  const schedule = await prisma.payrollSchedule.create({
    data: {
      companyId: company.id,
      frequency: parsed.frequency,
      cronExpression: parsed.cronExpression,
      nextExecution,
      status: "ACTIVE",
    },
  });

  return NextResponse.json({
    success: true,
    txHash,
    scheduleId: schedule.id,
    nextExecution: nextExecution?.toISOString(),
    message: "Payroll scheduled on-chain",
  });
}

// ── Cancel Schedule ─────────────────────────────────────────────────
async function handleCancel(body: unknown) {
  const parsed = CancelSchema.parse(body);

  const schedule = await prisma.payrollSchedule.findUnique({
    where: { id: parsed.scheduleId },
  });

  if (!schedule) {
    return NextResponse.json(
      { error: "Schedule not found" },
      { status: 404 }
    );
  }

  // Cancel on-chain
  const txHash = await cancelSchedule(
    schedule.executorTxId,
    schedule.keeperTxId
  );

  // Update database
  await prisma.payrollSchedule.update({
    where: { id: parsed.scheduleId },
    data: { status: "CANCELLED" },
  });

  return NextResponse.json({
    success: true,
    txHash,
    message: "Schedule cancelled",
  });
}

// ── Deposit to Treasury ─────────────────────────────────────────────
async function handleDeposit(body: unknown) {
  const parsed = DepositSchema.parse(body);

  const txHash = await depositToTreasury(parsed.amount);

  return NextResponse.json({
    success: true,
    txHash,
    message: `Deposited ${parsed.amount} FLOW to treasury`,
  });
}

// ── Sync On-Chain State ─────────────────────────────────────────────
async function handleSync(body: unknown) {
  const parsed = SyncSchema.parse(body);

  // Query on-chain treasury state
  const treasuryInfo = await queryTreasuryInfo(parsed.companyWallet);

  // Fetch recent payment events
  const latestBlock = await getLatestBlockHeight();
  const startBlock = Math.max(0, latestBlock - 1000);
  let events: Array<Record<string, unknown>> = [];
  try {
    events = await getPaymentEvents(startBlock, latestBlock);
  } catch {
    // Events may not be available in all cases
  }

  // Record payment events in database
  const company = await prisma.company.findUnique({
    where: { walletAddress: parsed.companyWallet },
    include: {
      schedules: { where: { status: "ACTIVE" } },
      contractors: true,
    },
  });

  if (company && events.length > 0) {
    for (const event of events) {
      const data = event as {
        successCount?: number;
        failCount?: number;
        totalAmount?: number;
        transactionId?: string;
      };
      const schedule = company.schedules[0];
      if (schedule) {
        await prisma.scheduleExecution.create({
          data: {
            scheduleId: schedule.id,
            status:
              (data.failCount || 0) === 0
                ? "SUCCESS"
                : (data.successCount || 0) > 0
                ? "PARTIAL"
                : "FAILED",
            txHash: (data.transactionId as string) || null,
            successCount: (data.successCount as number) || 0,
            failCount: (data.failCount as number) || 0,
            totalAmount: parseFloat(String(data.totalAmount || 0)),
          },
        });
      }
    }
  }

  return NextResponse.json({
    success: true,
    treasury: treasuryInfo,
    recentEvents: events.length,
  });
}

// ── GET Handler ─────────────────────────────────────────────────────
export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const action = searchParams.get("action");
  const companyWallet = searchParams.get("wallet");

  try {
    switch (action) {
      case "schedules": {
        if (!companyWallet) {
          return NextResponse.json(
            { error: "wallet parameter required" },
            { status: 400 }
          );
        }
        const company = await prisma.company.findUnique({
          where: { walletAddress: companyWallet },
          include: {
            schedules: {
              include: {
                executions: { orderBy: { executedAt: "desc" }, take: 10 },
              },
              orderBy: { createdAt: "desc" },
            },
          },
        });
        return NextResponse.json({
          schedules: company?.schedules || [],
        });
      }

      case "history": {
        if (!companyWallet) {
          return NextResponse.json(
            { error: "wallet parameter required" },
            { status: 400 }
          );
        }
        const company = await prisma.company.findUnique({
          where: { walletAddress: companyWallet },
        });
        if (!company) {
          return NextResponse.json({ payments: [] });
        }
        const payments = await prisma.payment.findMany({
          where: {
            schedule: { companyId: company.id },
          },
          include: { contractor: true },
          orderBy: { createdAt: "desc" },
          take: 100,
        });
        return NextResponse.json({ payments });
      }

      case "contractors": {
        if (!companyWallet) {
          return NextResponse.json(
            { error: "wallet parameter required" },
            { status: 400 }
          );
        }
        const company = await prisma.company.findUnique({
          where: { walletAddress: companyWallet },
          include: { contractors: { where: { active: true } } },
        });
        return NextResponse.json({
          contractors: company?.contractors || [],
        });
      }

      case "treasury": {
        if (!companyWallet) {
          return NextResponse.json(
            { error: "wallet parameter required" },
            { status: 400 }
          );
        }
        const treasuryInfo = await queryTreasuryInfo(companyWallet);
        return NextResponse.json({ treasury: treasuryInfo });
      }

      case "next": {
        if (!companyWallet) {
          return NextResponse.json(
            { error: "wallet parameter required" },
            { status: 400 }
          );
        }
        const company2 = await prisma.company.findUnique({
          where: { walletAddress: companyWallet },
          include: {
            schedules: {
              where: { status: "ACTIVE" },
              orderBy: { nextExecution: "asc" },
              take: 1,
            },
          },
        });
        const nextSchedule = company2?.schedules[0] || null;
        return NextResponse.json({
          nextPayment: nextSchedule
            ? {
                scheduleId: nextSchedule.id,
                nextExecution: nextSchedule.nextExecution?.toISOString(),
                frequency: nextSchedule.frequency,
                cronExpression: nextSchedule.cronExpression,
              }
            : null,
        });
      }

      default:
        return NextResponse.json(
          { error: "action parameter required (schedules|history|contractors|treasury|next)" },
          { status: 400 }
        );
    }
  } catch (error) {
    console.error("GET API Error:", error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Internal server error" },
      { status: 500 }
    );
  }
}

// ── DELETE Handler ──────────────────────────────────────────────────
export async function DELETE(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const scheduleId = searchParams.get("scheduleId");

  if (!scheduleId) {
    return NextResponse.json(
      { error: "scheduleId parameter required" },
      { status: 400 }
    );
  }

  try {
    const schedule = await prisma.payrollSchedule.findUnique({
      where: { id: scheduleId },
    });

    if (!schedule) {
      return NextResponse.json(
        { error: "Schedule not found" },
        { status: 404 }
      );
    }

    const txHash = await cancelSchedule(
      schedule.executorTxId,
      schedule.keeperTxId
    );

    await prisma.payrollSchedule.update({
      where: { id: scheduleId },
      data: { status: "CANCELLED" },
    });

    return NextResponse.json({
      success: true,
      txHash,
      message: "Schedule cancelled",
    });
  } catch (error) {
    console.error("DELETE API Error:", error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Internal server error" },
      { status: 500 }
    );
  }
}

// ── Helpers ─────────────────────────────────────────────────────────
function calculateNextExecution(cronExpression: string): Date | null {
  // Parse cron expression: minute hour day-of-month month day-of-week
  const parts = cronExpression.trim().split(/\s+/);
  if (parts.length !== 5) return null;

  const [minuteStr, hourStr, domStr, monthStr, dowStr] = parts;
  const now = new Date();

  const minute = minuteStr === "*" ? 0 : parseInt(minuteStr, 10);
  const hour = hourStr === "*" ? 0 : parseInt(hourStr, 10);

  // For monthly schedules (specific day-of-month)
  if (domStr !== "*") {
    const dom = parseInt(domStr, 10);
    const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), dom, hour, minute, 0));

    // If the date is in the past, move to next month
    if (next <= now) {
      next.setUTCMonth(next.getUTCMonth() + 1);
    }

    // Handle month filter
    if (monthStr !== "*") {
      const targetMonth = parseInt(monthStr, 10) - 1;
      next.setUTCMonth(targetMonth);
      if (next <= now) {
        next.setUTCFullYear(next.getUTCFullYear() + 1);
      }
    }

    return next;
  }

  // For weekly schedules (specific day-of-week)
  if (dowStr !== "*") {
    const targetDow = parseInt(dowStr, 10); // 0=Sunday
    const next = new Date(now);
    next.setUTCHours(hour, minute, 0, 0);
    const currentDow = next.getUTCDay();
    let daysUntil = targetDow - currentDow;
    if (daysUntil < 0) daysUntil += 7;
    if (daysUntil === 0 && next <= now) daysUntil = 7;
    next.setUTCDate(next.getUTCDate() + daysUntil);
    return next;
  }

  // Default: next occurrence at specified time
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hour, minute, 0));
  if (next <= now) {
    next.setUTCDate(next.getUTCDate() + 1);
  }
  return next;
}
