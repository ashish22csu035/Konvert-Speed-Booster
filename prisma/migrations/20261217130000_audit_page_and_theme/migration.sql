-- Audits page redesign: what each audit tested (page type and theme).
-- All columns are nullable, so existing audits are kept unchanged and show
-- as "Not recorded". Generated with `prisma migrate diff`; the table name is
-- written as `AuditRun` (MySQL on Windows reports it in lower case).

-- AlterTable
ALTER TABLE `AuditRun` ADD COLUMN `pageType` VARCHAR(20) NULL,
    ADD COLUMN `themeId` VARCHAR(32) NULL,
    ADD COLUMN `themeName` VARCHAR(255) NULL,
    ADD COLUMN `themeRole` VARCHAR(20) NULL;
