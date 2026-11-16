/**
 * GET  /api/finance/expense-attachments?studentId=  — List attachments for a student (or all)
 * POST /api/finance/expense-attachments             — Attach expense item(s) to student(s)
 *
 *   Body (single):  { studentId: string,   expenseItemId: string, customAmount?: number }
 *   Body (bulk):    { studentIds: string[], expenseItemId: string, customAmount?: number }
 *
 * customAmount behaviour:
 *   - When provided (>= 0), it is used as-is for the DEBIT_ADJUSTMENT ledger entry.
 *   - When omitted the item's currentPrice is used as-is (no auto-proration).
 *   - Either way, no proration formula is applied — the bursar controls the amount.
 */
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { Decimal } from "@prisma/client/runtime/library";
import { prisma } from "@/lib/prisma";
import { requireBursarOrPrincipal } from "@/lib/apiAuth";
import { postLedgerEntry } from "@/lib/finance/ledger";

const attachSchema = z.union([
  z.object({
    studentId:     z.string().trim().min(1),
    expenseItemId: z.string().trim().min(1),
    customAmount:  z.number().min(0).optional(),
  }),
  z.object({
    studentIds:    z.array(z.string().trim().min(1)).min(1),
    expenseItemId: z.string().trim().min(1),
    customAmount:  z.number().min(0).optional(),
  }),
]);

export async function GET(req: NextRequest) {
  const auth = await requireBursarOrPrincipal();
  if (auth.error) return auth.error;
  const { schoolId } = auth;

  const { searchParams } = new URL(req.url);
  const studentId     = searchParams.get("studentId");
  const expenseItemId = searchParams.get("expenseItemId");

  const attachments = await prisma.studentExpenseAttachment.findMany({
    where:   {
      schoolId,
      detachedAt: null,
      ...(studentId     ? { studentId }     : {}),
      ...(expenseItemId ? { expenseItemId } : {}),
    },
    orderBy: { attachedAt: "desc" },
    select: {
      id:            true,
      studentId:     true,
      expenseItemId: true,
      attachedAt:    true,
      student: {
        select: {
          fullName:        true,
          admissionNumber: true,
          schoolClass:     { select: { name: true } },
        },
      },
      expenseItem: {
        select: {
          name:         true,
          currentPrice: true,
          category:     { select: { name: true } },
        },
      },
    },
  });

  return NextResponse.json({
    attachments: attachments.map((a) => ({
      ...a,
      student: {
        fullName:        a.student.fullName,
        admissionNumber: a.student.admissionNumber,
        className:       a.student.schoolClass?.name ?? "—",
      },
      expenseItem: {
        ...a.expenseItem,
        currentPrice: a.expenseItem.currentPrice.toString(),
      },
    })),
  });
}

export async function POST(req: NextRequest) {
  const auth = await requireBursarOrPrincipal();
  if (auth.error) return auth.error;
  const { schoolId, user } = auth;

  if (user.role === "PRINCIPAL") {
    return NextResponse.json({ error: "Forbidden." }, { status: 403 });
  }

  let body: unknown;
  try { body = await req.json(); }
  catch { return NextResponse.json({ error: "Invalid request body." }, { status: 400 }); }

  const parsed = attachSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.errors[0]?.message ?? "Invalid input." }, { status: 400 });
  }

  const data       = parsed.data;
  const studentIds = "studentIds" in data ? data.studentIds : [data.studentId];
  const { expenseItemId } = data;
  const customAmount = data.customAmount;

  // Verify expense item belongs to this school and is active
  const expenseItem = await prisma.expenseItem.findFirst({
    where:  { id: expenseItemId, schoolId, isActive: true },
    select: { id: true, name: true, currentPrice: true },
  });
  if (!expenseItem) {
    return NextResponse.json({ error: "Expense item not found or inactive." }, { status: 404 });
  }

  // Determine the charge amount:
  //   - If the bursar supplied a customAmount, use it exactly.
  //   - Otherwise fall back to the item's currentPrice (no proration).
  const chargeAmount: Decimal =
    customAmount !== undefined
      ? new Decimal(customAmount)
      : new Decimal(expenseItem.currentPrice.toString());

  // Get the active term so the ledger entry can be linked to it.
  // We no longer require invoicingCompletedAt — the attachment can happen at
  // any point during an active term.
  const activeTerm = await prisma.term.findFirst({
    where:   { schoolId, isActive: true },
    orderBy: { createdAt: "desc" },
    select:  { id: true, name: true },
  });

  const created: string[] = [];
  const errors:  string[] = [];

  for (const studentId of studentIds) {
    // Verify student belongs to this school and is not archived
    const student = await prisma.student.findFirst({
      where:  { id: studentId, schoolId, archivedAt: null },
      select: { id: true },
    });
    if (!student) {
      errors.push(`Student ${studentId} not found.`);
      continue;
    }

    // Check for existing active attachment (idempotency guard)
    const existing = await prisma.studentExpenseAttachment.findFirst({
      where: { studentId, expenseItemId, schoolId, detachedAt: null },
    });
    if (existing) {
      errors.push(`Student ${studentId} already has this expense attached.`);
      continue;
    }

    try {
      await prisma.$transaction(async (tx) => {
        // schoolId is a server-controlled value — safe to inline after stripping non-alphanumeric chars
        // SAFE: SET LOCAL cannot take bind parameters; the id is stripped to [A-Za-z0-9_-] before interpolation.
        await tx.$executeRawUnsafe(`SET LOCAL "app.current_school_id" = '${schoolId.replace(/[^a-zA-Z0-9_\-]/g, "")}'`);

        await tx.studentExpenseAttachment.create({
          data: { studentId, expenseItemId, schoolId, attachedById: user.id },
        });

        // Post a DEBIT_ADJUSTMENT for the agreed amount (standard price or
        // bursar-supplied custom amount). No proration — the bursar controls
        // exactly what the student is charged.
        if (chargeAmount.greaterThan(0) && activeTerm) {
          await postLedgerEntry(tx, {
            schoolId,
            studentId,
            termId:      activeTerm.id,
            entryType:   "DEBIT_ADJUSTMENT",
            amount:      chargeAmount,
            description: `Expense attached: ${expenseItem.name}${customAmount !== undefined ? " (custom amount)" : ""}`,
            postedById:  user.id,
          });
        }
      });

      created.push(studentId);
    } catch (err) {
      errors.push(
        `Failed to attach for student ${studentId}: ${err instanceof Error ? err.message : "unknown error"}`
      );
    }
  }

  const allFailed = errors.length > 0 && created.length === 0;
  return NextResponse.json(
    { created: created.length, errors },
    { status: allFailed ? 422 : 201 }
  );
}
