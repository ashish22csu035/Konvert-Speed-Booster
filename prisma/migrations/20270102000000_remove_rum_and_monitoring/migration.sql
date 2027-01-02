-- Removes real-user monitoring (RUM) and the Monitoring page's scheduled
-- audits and regression alerts, which no longer exist in the app.
--
-- Deleted for good: the contents of RumSample, RumDaily, AuditSchedule and
-- AuditAlert, and the RUM settings. Nothing else in the app reads them.
-- Kept: every AuditRun row and its report. Only its link to the schedule
-- that started it (scheduleId) goes.
--
-- Back up the database before applying this in production.

-- DropForeignKey
ALTER TABLE `AuditRun` DROP FOREIGN KEY `AuditRun_scheduleId_fkey`;

-- DropForeignKey
ALTER TABLE `RumSample` DROP FOREIGN KEY `RumSample_shopId_fkey`;

-- DropForeignKey
ALTER TABLE `RumDaily` DROP FOREIGN KEY `RumDaily_shopId_fkey`;

-- DropForeignKey
ALTER TABLE `AuditSchedule` DROP FOREIGN KEY `AuditSchedule_shopId_fkey`;

-- DropForeignKey
ALTER TABLE `AuditAlert` DROP FOREIGN KEY `AuditAlert_shopId_fkey`;

-- DropForeignKey
ALTER TABLE `AuditAlert` DROP FOREIGN KEY `AuditAlert_auditId_fkey`;

-- DropIndex
DROP INDEX `AuditRun_scheduleId_idx` ON `AuditRun`;

-- AlterTable
ALTER TABLE `ShopSettings` DROP COLUMN `rumEnabled`,
    DROP COLUMN `rumSampleRate`;

-- AlterTable
ALTER TABLE `AuditRun` DROP COLUMN `scheduleId`;

-- DropTable
DROP TABLE `RumSample`;

-- DropTable
DROP TABLE `RumDaily`;

-- DropTable
DROP TABLE `AuditSchedule`;

-- DropTable
DROP TABLE `AuditAlert`;

