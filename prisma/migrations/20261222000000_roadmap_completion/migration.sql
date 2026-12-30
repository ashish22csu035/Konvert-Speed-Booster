-- AlterTable
ALTER TABLE `AuditRun` ADD COLUMN `completedRuns` INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN `progressAt` DATETIME(3) NULL,
    ADD COLUMN `psiRequests` INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN `runCount` INTEGER NOT NULL DEFAULT 1,
    ADD COLUMN `runResults` JSON NULL,
    ADD COLUMN `scheduleId` VARCHAR(191) NULL;

-- AlterTable
ALTER TABLE `ShopSettings` ADD COLUMN `rumEnabled` BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN `rumSampleRate` INTEGER NOT NULL DEFAULT 10;

-- CreateTable
CREATE TABLE `CruxSnapshot` (
    `id` VARCHAR(191) NOT NULL,
    `shopId` VARCHAR(191) NOT NULL,
    `cacheKey` VARCHAR(64) NOT NULL,
    `url` VARCHAR(2048) NOT NULL,
    `formFactor` VARCHAR(10) NOT NULL,
    `status` VARCHAR(20) NOT NULL,
    `data` JSON NULL,
    `fetchedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `CruxSnapshot_shopId_cacheKey_key`(`shopId`, `cacheKey`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `RumSample` (
    `id` VARCHAR(191) NOT NULL,
    `shopId` VARCHAR(191) NOT NULL,
    `pageType` VARCHAR(20) NOT NULL,
    `device` VARCHAR(10) NOT NULL,
    `metric` VARCHAR(8) NOT NULL,
    `value` DOUBLE NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `RumSample_shopId_createdAt_idx`(`shopId`, `createdAt`),
    INDEX `RumSample_createdAt_idx`(`createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `RumDaily` (
    `id` VARCHAR(191) NOT NULL,
    `shopId` VARCHAR(191) NOT NULL,
    `day` DATE NOT NULL,
    `pageType` VARCHAR(20) NOT NULL,
    `device` VARCHAR(10) NOT NULL,
    `metric` VARCHAR(8) NOT NULL,
    `count` INTEGER NOT NULL,
    `p75` DOUBLE NOT NULL,
    `good` INTEGER NOT NULL,
    `needsWork` INTEGER NOT NULL,
    `poor` INTEGER NOT NULL,
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `RumDaily_day_idx`(`day`),
    UNIQUE INDEX `RumDaily_shopId_day_pageType_device_metric_key`(`shopId`, `day`, `pageType`, `device`, `metric`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `AuditSchedule` (
    `id` VARCHAR(191) NOT NULL,
    `shopId` VARCHAR(191) NOT NULL,
    `url` VARCHAR(2048) NOT NULL,
    `pageType` VARCHAR(20) NOT NULL,
    `device` ENUM('MOBILE', 'DESKTOP') NOT NULL,
    `frequency` ENUM('DAILY', 'WEEKLY') NOT NULL,
    `hour` INTEGER NOT NULL,
    `weekday` INTEGER NULL,
    `timezone` VARCHAR(64) NOT NULL,
    `enabled` BOOLEAN NOT NULL DEFAULT true,
    `nextRunAt` DATETIME(3) NOT NULL,
    `lastRunAt` DATETIME(3) NULL,
    `lastAuditId` VARCHAR(32) NULL,
    `lastOutcome` VARCHAR(20) NULL,
    `lastMessage` VARCHAR(300) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `AuditSchedule_enabled_nextRunAt_idx`(`enabled`, `nextRunAt`),
    INDEX `AuditSchedule_shopId_idx`(`shopId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `AuditAlert` (
    `id` VARCHAR(191) NOT NULL,
    `shopId` VARCHAR(191) NOT NULL,
    `auditId` VARCHAR(191) NOT NULL,
    `metric` VARCHAR(32) NOT NULL,
    `message` VARCHAR(500) NOT NULL,
    `details` JSON NOT NULL,
    `dismissedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `AuditAlert_shopId_createdAt_idx`(`shopId`, `createdAt`),
    UNIQUE INDEX `AuditAlert_auditId_metric_key`(`auditId`, `metric`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `FixAction` (
    `id` VARCHAR(191) NOT NULL,
    `shopId` VARCHAR(191) NOT NULL,
    `issueKey` VARCHAR(64) NOT NULL,
    `fixType` VARCHAR(20) NOT NULL,
    `status` VARCHAR(24) NOT NULL,
    `title` VARCHAR(255) NOT NULL,
    `proposal` JSON NOT NULL,
    `auditId` VARCHAR(32) NULL,
    `verificationAuditId` VARCHAR(32) NULL,
    `themeId` VARCHAR(32) NULL,
    `fileKey` VARCHAR(255) NULL,
    `backupContent` LONGTEXT NULL,
    `backupChecksum` VARCHAR(64) NULL,
    `error` VARCHAR(500) NULL,
    `approvedAt` DATETIME(3) NULL,
    `appliedAt` DATETIME(3) NULL,
    `verifiedAt` DATETIME(3) NULL,
    `rolledBackAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `FixAction_shopId_createdAt_idx`(`shopId`, `createdAt`),
    INDEX `FixAction_shopId_issueKey_idx`(`shopId`, `issueKey`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateIndex
CREATE INDEX `AuditRun_scheduleId_idx` ON `AuditRun`(`scheduleId`);

-- AddForeignKey
ALTER TABLE `AuditRun` ADD CONSTRAINT `AuditRun_scheduleId_fkey` FOREIGN KEY (`scheduleId`) REFERENCES `AuditSchedule`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `CruxSnapshot` ADD CONSTRAINT `CruxSnapshot_shopId_fkey` FOREIGN KEY (`shopId`) REFERENCES `Shop`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `RumSample` ADD CONSTRAINT `RumSample_shopId_fkey` FOREIGN KEY (`shopId`) REFERENCES `Shop`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `RumDaily` ADD CONSTRAINT `RumDaily_shopId_fkey` FOREIGN KEY (`shopId`) REFERENCES `Shop`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `AuditSchedule` ADD CONSTRAINT `AuditSchedule_shopId_fkey` FOREIGN KEY (`shopId`) REFERENCES `Shop`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `AuditAlert` ADD CONSTRAINT `AuditAlert_shopId_fkey` FOREIGN KEY (`shopId`) REFERENCES `Shop`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `AuditAlert` ADD CONSTRAINT `AuditAlert_auditId_fkey` FOREIGN KEY (`auditId`) REFERENCES `AuditRun`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `FixAction` ADD CONSTRAINT `FixAction_shopId_fkey` FOREIGN KEY (`shopId`) REFERENCES `Shop`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

