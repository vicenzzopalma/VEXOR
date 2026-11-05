BEGIN;
SET LOCAL lock_timeout = '10s';
-- Additive (slice 4): canceled and crashed states, stop and retry. No data is rewritten.
-- The new enum values are not used in this transaction (only as text inside the function body).
ALTER TYPE "ExecutionStatus" ADD VALUE 'CANCELED';
ALTER TYPE "ExecutionStatus" ADD VALUE 'CRASHED';

-- Retry point: block where a retry starts and the minimal state before it (never exposed by the API).
ALTER TABLE "Execution" ADD COLUMN "failedNodeId" TEXT;
ALTER TABLE "Execution" ADD COLUMN "retryState" JSONB;
-- On a retry: copy of the original retryState, used by the worker in the first segment.
ALTER TABLE "Execution" ADD COLUMN "startState" JSONB;
-- A retry always points to an execution of the same organization and workflow.
ALTER TABLE "Execution" ADD COLUMN "retry_of_id" TEXT;
ALTER TABLE "Execution" ADD COLUMN "retryMode" TEXT;
-- On the original: the retry that finished successfully (written by the runtime in the same transaction).
ALTER TABLE "Execution" ADD COLUMN "retry_success_id" TEXT;
-- Details of CANCELED (who stopped it) and CRASHED (detector).
ALTER TABLE "Execution" ADD COLUMN "termination" JSONB;
ALTER TABLE "Execution" ADD CONSTRAINT "Execution_retry_mode_check"
  CHECK ("retryMode" IS NULL OR "retryMode" IN ('original','current'));
CREATE UNIQUE INDEX "Execution_id_organization_id_workflow_id_key"
  ON "Execution"("id", "organization_id", "workflow_id");
CREATE INDEX "Execution_retry_of_id_idx" ON "Execution"("retry_of_id");
ALTER TABLE "Execution" ADD CONSTRAINT "Execution_retry_of_id_organization_id_workflow_id_fkey"
  FOREIGN KEY ("retry_of_id", "organization_id", "workflow_id")
  REFERENCES "Execution"("id", "organization_id", "workflow_id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- Stopping a waiting execution cancels its checkpoint. The one-active partial index is unchanged.
ALTER TABLE "ExecutionCheckpoint" DROP CONSTRAINT "checkpoint_status";
ALTER TABLE "ExecutionCheckpoint" ADD CONSTRAINT "checkpoint_status"
  CHECK ("status" IN ('WAITING','READY','CONSUMED','EXPIRED','FAILED','CANCELED'));

-- QUEUED, RUNNING and SUSPENDED can be canceled; QUEUED and RUNNING can crash.
-- COMPLETED, FAILED, CANCELED and CRASHED are terminal. The other guards of migration 14 stay.
CREATE OR REPLACE FUNCTION validate_execution_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status <> NEW.status AND NOT (
    (OLD.status::text = 'QUEUED' AND NEW.status::text IN ('RUNNING','FAILED','CANCELED','CRASHED')) OR
    (OLD.status::text = 'RUNNING' AND NEW.status::text IN ('QUEUED','SUSPENDED','COMPLETED','FAILED','CANCELED','CRASHED')) OR
    (OLD.status::text = 'SUSPENDED' AND NEW.status::text IN ('QUEUED','FAILED','CANCELED'))
  ) THEN RAISE EXCEPTION 'INVALID_EXECUTION_TRANSITION'; END IF;
  IF EXISTS (SELECT 1 FROM "ExecutionCheckpoint" WHERE execution_id=OLD.id) AND
    (NEW.version_id IS DISTINCT FROM OLD.version_id OR NEW.workflow_id <> OLD.workflow_id OR NEW.organization_id <> OLD.organization_id)
  THEN RAISE EXCEPTION 'CHECKPOINT_VERSION_IS_PINNED'; END IF;
  IF NEW.status::text='SUSPENDED' AND (NEW."leaseToken" IS NOT NULL OR NEW."leaseUntil" IS NOT NULL)
  THEN RAISE EXCEPTION 'SUSPENDED_EXECUTION_CANNOT_HOLD_LEASE'; END IF;
  IF OLD.status::text='SUSPENDED' AND NEW.status::text='QUEUED' AND NOT EXISTS (
    SELECT 1 FROM "ExecutionCheckpoint" WHERE execution_id=NEW.id AND status='READY' AND "resumeAt" <= (NOW() AT TIME ZONE 'UTC')
  ) THEN RAISE EXCEPTION 'CHECKPOINT_NOT_READY'; END IF;
  RETURN NEW;
END $$;
COMMIT;
