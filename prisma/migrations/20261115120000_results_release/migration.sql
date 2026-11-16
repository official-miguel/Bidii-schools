-- Exam results are shown to parents only after someone with the
-- "Release exam results" permission releases them for that exam period.

ALTER TYPE "Module" ADD VALUE IF NOT EXISTS 'RESULTS_RELEASE';

ALTER TABLE "AssessmentPeriod" ADD COLUMN IF NOT EXISTS "resultsReleasedAt" TIMESTAMP(3);
ALTER TABLE "AssessmentPeriod" ADD COLUMN IF NOT EXISTS "resultsReleasedById" TEXT;

-- Parents could already see every existing period before this change, so
-- mark existing periods released: nothing parents see today disappears.
UPDATE "AssessmentPeriod"
SET "resultsReleasedAt" = COALESCE("resultsSmsSentAt", CURRENT_TIMESTAMP)
WHERE "resultsReleasedAt" IS NULL;
