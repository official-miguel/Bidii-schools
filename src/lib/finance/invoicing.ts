/**
 * src/lib/finance/invoicing.ts
 *
 * Batch invoicing engine for the Fees & Ledger module.
 *
 * runBatchInvoicing — processes all non-archived students for a term,
 * generating one Invoice + one LedgerEntry per student. Idempotent:
 * students who already have an invoice for the term are skipped.
 *
 * Fee structure specificity (most-specific wins):
 *   termNameId match = +4
 *   stream match     = +2
 *   boardingStatus   = +1 (legacy, kept for compatibility)
 */

import { Decimal } from "@prisma/client/runtime/library";
import { prisma } from "@/lib/prisma";
import { postLedgerEntry } from "./ledger";
import { nextInvoiceNumber } from "./receipts";
import { computeProratedAmount } from "./proration";
import { notifyParents } from "@/lib/parentNotifications";
import { CLASS_LABEL_SELECT, classLevelLabel } from "@/lib/curriculum/classLabels";
import { waitUntil } from "@vercel/functions";

export interface BatchInvoicingResult {
  succeeded:          number;
  skipped:            number;
  carriedForward:     number;  // students who had a previous debt carried into this term
  errors:             Array<{ studentId: string; admissionNumber: string; reason: string }>;
  classesWithoutFees: Array<{ form: number; stream: string | null; className: string }>;
}

export interface BatchError {
  studentId:       string;
  admissionNumber: string;
  reason:          string;
}

/**
 * Selects the most-specific FeeStructure for a student's form/stream/boardingStatus/termNameId.
 * Specificity scoring (higher = better match):
 *   termNameId match = +4
 *   stream match     = +2
 *   boardingStatus   = +1 (legacy, kept for compatibility)
 * Returns null if no matching structure is found.
 */
function selectFeeStructure(
  structures: Array<{
    id: string;
    form: number;
    stream: string | null;
    boardingStatus: string | null;
    termNameId: string | null;
    amountPerTerm: Decimal;
  }>,
  form: number,
  stream: string | null,
  boardingStatus: string | null,
  termNameId: string | null = null
) {
  const scored = structures
    .filter((s) => s.form === form)
    .filter((s) => s.stream === null || s.stream === stream)
    .filter((s) => s.boardingStatus === null || s.boardingStatus === boardingStatus)
    .filter((s) => s.termNameId === null || s.termNameId === termNameId)
    .map((s) => ({
      structure: s,
      score:
        (s.termNameId    !== null ? 4 : 0) +
        (s.stream        !== null ? 2 : 0) +
        (s.boardingStatus !== null ? 1 : 0),
    }))
    .sort((a, b) => b.score - a.score);

  return scored[0]?.structure ?? null;
}

/**
 * Runs the batch invoicing job for a term.
 *
 * For each non-archived student in the school:
 *  1. Skip if an Invoice already exists for (studentId, termId).
 *  2. Select the best-matching FeeStructure (term-specific structures win).
 *  3. Sum all active (non-detached) StudentExpenseAttachment prices.
 *  4. Create Invoice + LedgerEntry(INVOICE) + FinanceNotification — all in one transaction per student.
 *  5. Record errors for students without a matching fee structure but continue processing.
 */
export async function runBatchInvoicing(
  termId:   string,
  schoolId: string,
  userId:   string
): Promise<BatchInvoicingResult> {
  // Load term details
  const term = await prisma.term.findUnique({
    where: { id: termId },
    select: { id: true, name: true, startDate: true, endDate: true, academicYear: true, schoolId: true, termNameId: true },
  });

  if (!term || term.schoolId !== schoolId) {
    throw new Error("Term not found or does not belong to this school.");
  }

  // Load all fee structures for this school
  const allStructures = await prisma.feeStructure.findMany({
    where:  { schoolId },
    select: { id: true, form: true, stream: true, boardingStatus: true, termNameId: true, amountPerTerm: true },
  });

  // Load all non-archived students with their class info
  const students = await prisma.student.findMany({
    where: { schoolId, archivedAt: null },
    select: {
      id: true,
      admissionNumber: true,
      fullName: true,
      boardingStatus: true,
      schoolClass: { select: { ...CLASS_LABEL_SELECT } },
    },
  });

  // Load all active expense attachments for this school (non-detached).
  // Only include expenses that apply to ALL terms (termNameId = null) OR
  // specifically to the term being invoiced (termNameId = term.termNameId).
  const attachments = await prisma.studentExpenseAttachment.findMany({
    where: {
      schoolId,
      detachedAt: null,
      expenseItem: {
        OR: [
          { termNameId: null },
          { termNameId: term.termNameId ?? undefined },
        ],
      },
    },
    select: {
      studentId:   true,
      expenseItem: { select: { currentPrice: true, name: true, termNameId: true } },
    },
  });

  // Index attachments by studentId for O(1) lookup
  const attachmentsByStudent = new Map<string, Array<{ name: string; price: Decimal }>>();
  for (const a of attachments) {
    const list = attachmentsByStudent.get(a.studentId) ?? [];
    list.push({ name: a.expenseItem.name, price: new Decimal(a.expenseItem.currentPrice.toString()) });
    attachmentsByStudent.set(a.studentId, list);
  }

  // Check which students already have invoices for this term (idempotency)
  const existingInvoices = await prisma.invoice.findMany({
    where:  { schoolId, termId },
    select: { studentId: true },
  });
  const alreadyInvoiced = new Set(existingInvoices.map((i) => i.studentId));

  // Fetch current balances for all students to determine carry-forward amounts
  const financeAccounts = await prisma.studentFinanceAccount.findMany({
    where:  { schoolId },
    select: { studentId: true, currentBalance: true },
  });
  const balanceByStudent = new Map<string, Decimal>(
    financeAccounts.map(a => [a.studentId, new Decimal(a.currentBalance.toString())])
  );

  // Load finance settings for invoice prefix
  const settings = await prisma.financeSettings.findUnique({
    where:  { schoolId },
    select: { invoicePrefix: true },
  });
  const invoicePrefix = settings?.invoicePrefix ?? "INV-";

  const missingFeeClasses = new Map<string, { form: number; stream: string | null; className: string }>();
  const result: BatchInvoicingResult = { succeeded: 0, skipped: 0, carriedForward: 0, errors: [], classesWithoutFees: [] };

  for (const student of students) {
    // Skip already-invoiced students (idempotency)
    if (alreadyInvoiced.has(student.id)) {
      result.skipped++;
      continue;
    }

    const form    = student.schoolClass.form;
    const stream  = student.schoolClass.stream ?? null;
    const boarding = student.boardingStatus ?? null;

    // Select the best-matching fee structure (term-specific wins)
    const structure = selectFeeStructure(allStructures, form, stream, boarding, term.termNameId ?? null);

    if (!structure) {
      result.errors.push({
        studentId:       student.id,
        admissionNumber: student.admissionNumber,
        reason: `No fee structure found for form=${form}, stream=${stream ?? "any"}, boardingStatus=${boarding ?? "any"}`,
      });
      const classKey = `${form}:${stream ?? ""}`;
      if (!missingFeeClasses.has(classKey)) {
        missingFeeClasses.set(classKey, {
          form,
          stream,
          className: student.schoolClass.name,
        });
      }
      continue;
    }

    // Build invoice line items
    const lineItems: Array<{ description: string; amount: number; type: string }> = [
      {
        description: `Term fees — ${classLevelLabel(student.schoolClass)}`,
        amount:      parseFloat(structure.amountPerTerm.toString()),
        type:        "BASE_FEE",
      },
    ];

    let totalAmount = new Decimal(structure.amountPerTerm.toString());

    // Add expense items
    const studentAttachments = attachmentsByStudent.get(student.id) ?? [];
    for (const att of studentAttachments) {
      lineItems.push({
        description: att.name,
        amount:      parseFloat(att.price.toString()),
        type:        "EXPENSE",
      });
      totalAmount = totalAmount.plus(att.price);
    }

    try {
      const txResult = await prisma.$transaction(async (tx) => {
        // Set RLS for this transaction
        // SAFE: SET LOCAL cannot take bind parameters; the id is stripped to [A-Za-z0-9_-] before interpolation.
        await tx.$executeRawUnsafe(`SET LOCAL "app.current_school_id" = '${schoolId.replace(/[^a-zA-Z0-9_\-]/g, "")}'`);
        // If the student has an outstanding debt from previous terms, record it
        // as an opening balance entry on this new term's ledger so the bursar can
        // see the term starting position. This does NOT change currentBalance
        // (which already carries the debt) — it's a display-only journal entry.
        const previousBalance = balanceByStudent.get(student.id) ?? new Decimal(0);
        if (!previousBalance.isZero()) {
          if (previousBalance.isNegative()) {
            // Student owes money — post informational debt carry-forward
            await tx.ledgerEntry.create({
              data: {
                schoolId,
                studentId:    student.id,
                termId,
                entryType:    "OPENING_BALANCE",
                amount:       previousBalance.abs(),
                description:  `Opening balance (debt) carried forward to ${term.name}`,
                referenceId:  null,
                referenceType: "CARRY_FORWARD",
                postedById:   userId,
                isVoided:     false,
              },
            });
          } else {
            // Student has a credit (overpayment) — post informational credit carry-forward
            await tx.ledgerEntry.create({
              data: {
                schoolId,
                studentId:    student.id,
                termId,
                entryType:    "CREDIT_ADJUSTMENT",
                amount:       previousBalance,
                description:  `Opening balance (credit) carried forward to ${term.name}`,
                referenceId:  null,
                referenceType: "CARRY_FORWARD",
                postedById:   userId,
                isVoided:     false,
              },
            });
          }
        }
        // ── End carry-forward ────────────────────────────────────────────────────

        // Generate sequential invoice number
        const invoiceNumber = await nextInvoiceNumber(tx, schoolId, invoicePrefix);

        // Create Invoice row
        const createdInvoice = await tx.invoice.create({
          data: {
            schoolId,
            studentId:    student.id,
            termId,
            totalAmount,
            lineItems:    lineItems,
            invoiceNumber,
            isProrated:   false,
            generatedById: userId,
          },
          select: { id: true },
        });

        // Post the ledger entry (also updates balance + debtor flag)
        await postLedgerEntry(tx, {
          schoolId,
          studentId:    student.id,
          termId,
          entryType:    "INVOICE",
          amount:       totalAmount,
          description:  `Invoice ${invoiceNumber} — ${term.name}`,
          referenceId:  invoiceNumber,
          referenceType: "INVOICE",
          postedById:   userId,
        });

        return { id: createdInvoice.id, invoiceNumber };
      });

      result.succeeded++;
      // Count students who had a carry-forward posted
      const bal = balanceByStudent.get(student.id) ?? new Decimal(0);
      if (!bal.isZero()) result.carriedForward++;

      // Parent notification outside the transaction. waitUntil keeps the
      // function alive until it is written and pushed, without delaying the response.
      waitUntil(notifyParents({
        schoolId,
        studentId:  student.id,
        module:     "FEES",
        priority:   "NORMAL",
        title:      "Fee Invoice",
        body:       `A new invoice of KSh ${totalAmount.toFixed(2)} has been issued.`,
        dedupKey:   `invoice-${txResult.invoiceNumber}`,
      }));
    } catch (err) {
      result.errors.push({
        studentId:       student.id,
        admissionNumber: student.admissionNumber,
        reason:          err instanceof Error ? err.message : "Unknown error",
      });
    }
  }

  result.classesWithoutFees = Array.from(missingFeeClasses.values());
  return result;
}

/**
 * Creates a single custom invoice for a student who was added after batch invoicing ran.
 * The bursar supplies explicit basic-fees and (optional) expense amounts.
 *
 * When both basicFeesAmount and expenseAmount are provided the invoice will carry two
 * line items so the ledger breakdown is transparent.  Either amount may be zero but
 * the combined total must be > 0.
 *
 * Legacy callers that pass a single `customAmount` continue to work unchanged.
 */
export async function createProratedInvoice(opts: {
  schoolId:         string;
  studentId:        string;
  termId:           string;
  userId:           string;
  /** @deprecated Use basicFeesAmount + expenseAmount instead. */
  customAmount?:    Decimal;
  /** Custom base-fees component (skips fee-structure lookup). */
  basicFeesAmount?: Decimal;
  /** Custom expense component added on top of basicFeesAmount. */
  expenseAmount?:   Decimal;
}): Promise<{ invoiceNumber: string; amount: Decimal }> {
  const { schoolId, studentId, termId, userId, customAmount, basicFeesAmount, expenseAmount } = opts;

  const [student, term, settings] = await Promise.all([
    prisma.student.findUnique({
      where:  { id: studentId },
      select: { admissionNumber: true, fullName: true, boardingStatus: true, schoolClass: { select: { form: true, stream: true } } },
    }),
    prisma.term.findUnique({
      where:  { id: termId },
      select: { name: true, startDate: true, endDate: true, academicYear: true, termNameId: true },
    }),
    prisma.financeSettings.findUnique({
      where:  { schoolId },
      select: { invoicePrefix: true },
    }),
  ]);

  if (!student || !term) throw new Error("Student or term not found.");

  let invoiceAmount: Decimal;
  let isProrated = false;
  let proratedDays: number | undefined;

  // ── Determine line items ──────────────────────────────────────────────────
  type LineItem = { description: string; amount: number; type: string };
  let lineItems: LineItem[];

  if (basicFeesAmount !== undefined) {
    // Explicit two-component invoice from the bursar setup flow
    const expAmt = expenseAmount ?? new Decimal(0);
    invoiceAmount = basicFeesAmount.plus(expAmt);

    lineItems = [
      { description: "Basic fees", amount: basicFeesAmount.toNumber(), type: "BASE_FEE" },
    ];
    if (expAmt.greaterThan(0)) {
      lineItems.push({ description: "Expenses", amount: expAmt.toNumber(), type: "EXPENSE" });
    }
  } else if (customAmount) {
    // Legacy single-amount path
    invoiceAmount = customAmount;
    lineItems = [{ description: "Term fees", amount: invoiceAmount.toNumber(), type: "BASE_FEE" }];
  } else {
    // Auto-prorate from fee structure
    const structures = await prisma.feeStructure.findMany({
      where:  { schoolId },
      select: { id: true, form: true, stream: true, boardingStatus: true, termNameId: true, amountPerTerm: true },
    });

    const structure = selectFeeStructure(
      structures,
      student.schoolClass.form,
      student.schoolClass.stream ?? null,
      student.boardingStatus ?? null,
      term.termNameId ?? null
    );

    if (!structure) throw new Error("No fee structure found for this student.");

    const now = new Date();
    const termStart = term.startDate ?? new Date(term.academicYear, 0, 1);
    const termEnd   = term.endDate   ?? new Date(term.academicYear, 11, 31);
    invoiceAmount = computeProratedAmount(
      { startDate: termStart, endDate: termEnd },
      structure.amountPerTerm,
      now
    );
    isProrated    = true;
    proratedDays  = Math.max(
      0,
      Math.floor((termEnd.getTime() - now.getTime()) / (1000 * 60 * 60 * 24))
    );
    lineItems = [{ description: "Prorated term fees", amount: invoiceAmount.toNumber(), type: "BASE_FEE" }];
  }
  // ── End line items ────────────────────────────────────────────────────────

  const invoicePrefix = settings?.invoicePrefix ?? "INV-";
  let invoiceNumber = "";

  await prisma.$transaction(async (tx) => {
    // SAFE: SET LOCAL cannot take bind parameters; the id is stripped to [A-Za-z0-9_-] before interpolation.
    await tx.$executeRawUnsafe(`SET LOCAL "app.current_school_id" = '${schoolId.replace(/[^a-zA-Z0-9_\-]/g, "")}'`);

    invoiceNumber = await nextInvoiceNumber(tx, schoolId, invoicePrefix);

    await tx.invoice.create({
      data: {
        schoolId,
        studentId,
        termId,
        totalAmount:   invoiceAmount,
        lineItems,
        invoiceNumber,
        isProrated,
        proratedDays:  proratedDays ?? null,
        generatedById: userId,
      },
    });

    await postLedgerEntry(tx, {
      schoolId,
      studentId,
      termId,
      entryType:     "INVOICE",
      amount:        invoiceAmount,
      description:   `Invoice ${invoiceNumber} — ${term.name}`,
      referenceId:   invoiceNumber,
      referenceType: "INVOICE",
      postedById:    userId,
    });
  });

  // Parent notification outside the transaction. waitUntil keeps the
  // function alive until it is written and pushed, without delaying the response.
  waitUntil(notifyParents({
    schoolId,
    studentId,
    module:   "FEES",
    priority: "NORMAL",
    title:    "Fee Invoice",
    body:     `A new invoice of KSh ${invoiceAmount.toFixed(2)} has been issued.`,
    dedupKey: `invoice-${invoiceNumber}`,
  }));

  return { invoiceNumber, amount: invoiceAmount };
}
