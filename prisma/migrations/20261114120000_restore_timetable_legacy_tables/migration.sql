-- Restore three timetable tables on databases that do not have them.
--
-- "OperatingDay", "SpecialPeriod" and "SubjectWorkloadRule" were created by
-- 20260725000000_enterprise_timetable_engine and are still read and written by
-- raw SQL in /api/timetable/v2/config and /api/timetable/v2/versions/[id]/move.
-- They are not in schema.prisma, so a database built from scripts/baseline.sql
-- (fresh installs) never got them, and those two routes failed with
-- "relation does not exist".
--
-- Every statement is guarded, so this is a no-op on databases that already
-- have the tables (the existing production database).

DO $$ BEGIN
  CREATE TYPE "SpecialPeriodType" AS ENUM ('ASSEMBLY', 'BREAK', 'LUNCH', 'GAMES', 'CLUBS', 'REMEDIAL', 'CHAPEL', 'LIBRARY', 'CUSTOM');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "OperatingDay" (
  "id"           TEXT    NOT NULL,
  "schoolId"     TEXT    NOT NULL,
  "dayOfWeek"    INTEGER NOT NULL,
  "isActive"     BOOLEAN NOT NULL DEFAULT TRUE,
  "isHalfDay"    BOOLEAN NOT NULL DEFAULT FALSE,
  "halfDayEndsAfterPeriod" INTEGER,
  "label"        TEXT,
  "createdAt"    TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"    TIMESTAMP(3) NOT NULL,
  CONSTRAINT "OperatingDay_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "OperatingDay_schoolId_dayOfWeek_key" ON "OperatingDay"("schoolId", "dayOfWeek");
CREATE INDEX IF NOT EXISTS "OperatingDay_schoolId_idx" ON "OperatingDay"("schoolId");

CREATE TABLE IF NOT EXISTS "SpecialPeriod" (
  "id"          TEXT             NOT NULL,
  "schoolId"    TEXT             NOT NULL,
  "type"        "SpecialPeriodType" NOT NULL DEFAULT 'BREAK',
  "label"       TEXT             NOT NULL,
  "dayOfWeek"   INTEGER,
  "period"      INTEGER          NOT NULL,
  "durationMinutes" INTEGER,
  "appliesToForms"  INTEGER[],
  "appliesToClasses" TEXT[],
  "isActive"    BOOLEAN          NOT NULL DEFAULT TRUE,
  "sortOrder"   INTEGER          NOT NULL DEFAULT 0,
  "createdAt"   TIMESTAMP(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"   TIMESTAMP(3)     NOT NULL,
  CONSTRAINT "SpecialPeriod_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "SpecialPeriod_schoolId_idx" ON "SpecialPeriod"("schoolId");
CREATE INDEX IF NOT EXISTS "SpecialPeriod_schoolId_period_idx" ON "SpecialPeriod"("schoolId", "period");

CREATE TABLE IF NOT EXISTS "SubjectWorkloadRule" (
  "id"               TEXT    NOT NULL,
  "schoolId"         TEXT    NOT NULL,
  "subjectId"        TEXT    NOT NULL,
  "form"             INTEGER NOT NULL,
  "lessonsPerWeek"   INTEGER NOT NULL DEFAULT 5,
  "doubleLesson"     BOOLEAN NOT NULL DEFAULT FALSE,
  "consecutiveDouble" BOOLEAN NOT NULL DEFAULT FALSE,
  "requiresSpecialRoom" TEXT,
  "maxPerDay"        INTEGER,
  "minSpreadDays"    INTEGER,
  "preferMorning"    BOOLEAN    NOT NULL DEFAULT FALSE,
  "preferAfternoon"  BOOLEAN    NOT NULL DEFAULT FALSE,
  "createdAt"        TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"        TIMESTAMP(3) NOT NULL,
  CONSTRAINT "SubjectWorkloadRule_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "SubjectWorkloadRule_schoolId_subjectId_form_key" ON "SubjectWorkloadRule"("schoolId", "subjectId", "form");
CREATE INDEX IF NOT EXISTS "SubjectWorkloadRule_schoolId_idx" ON "SubjectWorkloadRule"("schoolId");
CREATE INDEX IF NOT EXISTS "SubjectWorkloadRule_subjectId_idx" ON "SubjectWorkloadRule"("subjectId");

-- Foreign keys (added only when missing)
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'OperatingDay_schoolId_fkey') THEN
    ALTER TABLE "OperatingDay" ADD CONSTRAINT "OperatingDay_schoolId_fkey"
      FOREIGN KEY ("schoolId") REFERENCES "School"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'SpecialPeriod_schoolId_fkey') THEN
    ALTER TABLE "SpecialPeriod" ADD CONSTRAINT "SpecialPeriod_schoolId_fkey"
      FOREIGN KEY ("schoolId") REFERENCES "School"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'SubjectWorkloadRule_schoolId_fkey') THEN
    ALTER TABLE "SubjectWorkloadRule" ADD CONSTRAINT "SubjectWorkloadRule_schoolId_fkey"
      FOREIGN KEY ("schoolId") REFERENCES "School"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'SubjectWorkloadRule_subjectId_fkey') THEN
    ALTER TABLE "SubjectWorkloadRule" ADD CONSTRAINT "SubjectWorkloadRule_subjectId_fkey"
      FOREIGN KEY ("subjectId") REFERENCES "Subject"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
