-- Phase 3: optional storefront optimizations and the resource inventory.
-- Additive only: two new settings columns (both default off) and two new
-- tables. No existing data is changed.
-- Table names are written in their Prisma case: MySQL on Linux is
-- case-sensitive (this SQL was generated on Windows, which is not).

-- AlterTable
ALTER TABLE `ShopSettings` ADD COLUMN `lazyEmbedsEnabled` BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN `prefetchEnabled` BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE `ResourceScan` (
    `id` VARCHAR(191) NOT NULL,
    `shopId` VARCHAR(191) NOT NULL,
    `source` ENUM('SERVER', 'BROWSER_REPORT') NOT NULL,
    `status` ENUM('COMPLETED', 'FAILED') NOT NULL,
    `pages` JSON NOT NULL,
    `summary` JSON NULL,
    `resourceCount` INTEGER NOT NULL DEFAULT 0,
    `hasTiming` BOOLEAN NOT NULL DEFAULT false,
    `runtimeVersion` VARCHAR(20) NULL,
    `errorCode` VARCHAR(64) NULL,
    `errorMessage` VARCHAR(500) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `ResourceScan_shopId_createdAt_idx`(`shopId`, `createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ScannedResource` (
    `id` VARCHAR(191) NOT NULL,
    `scanId` VARCHAR(191) NOT NULL,
    `url` VARCHAR(2048) NOT NULL,
    `host` VARCHAR(255) NOT NULL,
    `kind` VARCHAR(16) NOT NULL,
    `loading` VARCHAR(32) NULL,
    `vendor` VARCHAR(120) NOT NULL,
    `category` VARCHAR(32) NOT NULL,
    `party` VARCHAR(16) NOT NULL,
    `risk` VARCHAR(24) NOT NULL,
    `confidence` INTEGER NOT NULL,
    `action` VARCHAR(24) NOT NULL,
    `outcome` VARCHAR(24) NOT NULL,
    `recommendation` VARCHAR(500) NOT NULL,
    `reason` VARCHAR(500) NOT NULL,
    `sizeBytes` INTEGER NULL,
    `durationMs` INTEGER NULL,
    `details` JSON NULL,

    INDEX `ScannedResource_scanId_idx`(`scanId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `ResourceScan` ADD CONSTRAINT `ResourceScan_shopId_fkey` FOREIGN KEY (`shopId`) REFERENCES `Shop`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ScannedResource` ADD CONSTRAINT `ScannedResource_scanId_fkey` FOREIGN KEY (`scanId`) REFERENCES `ResourceScan`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

