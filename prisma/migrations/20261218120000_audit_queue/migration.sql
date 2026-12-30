-- T-12: audits run on the background worker.
-- QUEUED: waiting for the worker. startedAt: when the worker last started an
-- attempt (detects interrupted runs). attempts: PageSpeed attempts made.
-- Existing rows keep their status; the default stays RUNNING for in-process runs.
ALTER TABLE `AuditRun` ADD COLUMN `attempts` INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN `startedAt` DATETIME(3) NULL,
    MODIFY `status` ENUM('QUEUED', 'RUNNING', 'COMPLETED', 'FAILED') NOT NULL DEFAULT 'RUNNING';
