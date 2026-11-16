import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { requireSchoolPermission } from "@/lib/permissions";
import { buildResultsMessage } from "@/lib/messaging/examResults";
import { deliverMessage } from "@/lib/messaging/deliver";
import {
  initBatch, incrementSent, incrementFailed, addSkipped, markDone,
} from "@/lib/messaging/batchProgress";
import { notifyParents } from "@/lib/parentNotifications";
import { randomBytes } from "crypto";
import type { MessageChannel } from "@prisma/client";
import { waitUntil } from "@vercel/functions";

/** GET /api/messaging/exam-results?periodId=xxx — summary stats */
export async function GET(req: NextRequest) {
  const user = await requireSchoolPermission("COMMUNICATION", "manage");
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const periodId = req.nextUrl.searchParams.get("periodId");
  if (!periodId) return NextResponse.json({ error: "periodId required." }, { status: 400 });

  const period = await prisma.assessmentPeriod.findUnique({
    where: { id: periodId },
    select: { id: true, name: true, academicYear: true, schoolId: true },
  });
  if (!period || period.schoolId !== user.schoolId!) {
    return NextResponse.json({ error: "Period not found." }, { status: 404 });
  }

  // Count distinct students with at least one result in this period
  const studentIds = await prisma.assessmentItem.findMany({
    where:  { periodId, schoolId: user.schoolId! },
    select: { studentId: true },
    distinct: ["studentId"],
  });

  const total = studentIds.length;
  const ids   = studentIds.map((s) => s.studentId);

  const withContact = await prisma.student.count({
    // An empty string is as unreachable as a null, so both count as "no contact".
    where: { id: { in: ids }, parentContact: { not: null, notIn: [""] } },
  });

  return NextResponse.json({
    period,
    totalStudents:  total,
    withContact,
    withoutContact: total - withContact,
  });
}

const sendSchema = z.object({
  periodId:    z.string().cuid(),
  channel:     z.enum(["SMS", "WHATSAPP"]),
  closingLine: z.string().trim().optional(),
});

/** POST /api/messaging/exam-results — bulk send results */
export async function POST(req: NextRequest) {
  const user = await requireSchoolPermission("COMMUNICATION", "manage");
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const parsed = sendSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.errors[0]?.message ?? "Invalid input." }, { status: 400 });
  }

  const { periodId, channel, closingLine } = parsed.data;

  const period = await prisma.assessmentPeriod.findUnique({ where: { id: periodId } });
  if (!period || period.schoolId !== user.schoolId!) {
    return NextResponse.json({ error: "Period not found." }, { status: 404 });
  }
  if (!period.resultsReleasedAt) {
    return NextResponse.json(
      { error: `Release  results first. Parents would get an SMS for results they cannot see in the app.` },
      { status: 409 }
    );
  }

  if (!period.resultsReleasedAt) {
    return NextResponse.json(
      { error: `Release ${period.name} results first — parents would get an SMS for results they cannot see in the app.` },
      { status: 409 }
    );
  }

  const settings = await prisma.messagingSettings.findUnique({ where: { schoolId: user.schoolId! } });
  const closing  = closingLine ?? settings?.resultsClosing ?? "Thank you for your continued support.";
  const batchSize = settings?.batchSize ?? 50;

  const studentRows = await prisma.assessmentItem.findMany({
    where:    { periodId, schoolId: user.schoolId! },
    select:   { studentId: true },
    distinct: ["studentId"],
  });
  const studentIds = studentRows.map((s) => s.studentId);

  const batchId = randomBytes(8).toString("hex");
  initBatch(batchId, studentIds.length);

  // Fire-and-forget bulk send
  (async () => {
    let sentAny = false;
    for (let i = 0; i < studentIds.length; i += batchSize) {
      const slice = studentIds.slice(i, i + batchSize);

      await Promise.all(slice.map(async (studentId) => {
        const payload = await buildResultsMessage(studentId, periodId, user.schoolId!, closing);

        if (!payload.phone) {
          addSkipped(batchId, payload.recipientLabel, "no contact number on file");
          return;
        }

        // Create a per-student message row for history
        const message = await prisma.message.create({
          data: {
            schoolId: user.schoolId!,
            senderUserId:        user.id,
            channel:             channel as MessageChannel,
            body:                payload.body,
            recipientDescriptor: [{ type: "student", studentId }],
            recipientSummary:    payload.recipientLabel,
            status:              "PENDING",
          },
        });

        // Shared delivery path: platform SMS key + logging.
        const outcome = await deliverMessage(message.id, undefined, { keepSummary: true });

        if (outcome.sent > 0) {
          incrementSent(batchId);
          sentAny = true;

          // Results Analysis is now visible in the app for this child — tell
          // their parent(s) via the in-app bell, not just the SMS itself.
          waitUntil(notifyParents({
            schoolId: user.schoolId!,
            studentId,
            module:   "ACADEMIC",
            priority: "NORMAL",
            title:    `${period.name} results are ready to view`,
            body:     `Your child's results and analysis for ${period.name} (${period.academicYear}) are now available in the app.`,
            dedupKey: `results-analysis:${periodId}:${studentId}`,
          }));
        } else {
          incrementFailed(batchId);
        }
      }));
    }
    if (sentAny) {
      await prisma.assessmentPeriod.update({
        where: { id: periodId },
        data:  { resultsSmsSentAt: new Date() },
      }).catch(() => {});
    }
    markDone(batchId);
  })().catch(() => markDone(batchId));

  return NextResponse.json({ batchId }, { status: 202 });
}
