-- Additive only: regression alert de-duplication / resolution and Fix
-- Center status history. No existing column or row is changed.
ALTER TABLE `AuditAlert` ADD COLUMN `latestAuditId` VARCHAR(32) NULL,
    ADD COLUMN `resolvedAt` DATETIME(3) NULL;

ALTER TABLE `FixAction` ADD COLUMN `history` JSON NULL;
