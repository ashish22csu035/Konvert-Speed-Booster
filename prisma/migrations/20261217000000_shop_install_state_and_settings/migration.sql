-- Adds install state to Shop and the ShopSettings table (T-05).
-- Additive only: no existing column or row is removed or rewritten, apart from
-- the backfill below.

-- AlterTable
ALTER TABLE `Shop` ADD COLUMN `installedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    ADD COLUMN `status` ENUM('INSTALLED', 'UNINSTALLED') NOT NULL DEFAULT 'INSTALLED',
    ADD COLUMN `uninstalledAt` DATETIME(3) NULL;

-- Existing shops were installed when they were first recorded, not when this
-- migration ran.
UPDATE `Shop` SET `installedAt` = `createdAt`;

-- CreateTable
CREATE TABLE `ShopSettings` (
    `id` VARCHAR(191) NOT NULL,
    `shopId` VARCHAR(191) NOT NULL,
    `optimizationEnabled` BOOLEAN NOT NULL DEFAULT false,
    `excludedScripts` JSON NOT NULL,
    `configVersion` INTEGER NOT NULL DEFAULT 1,
    `syncedVersion` INTEGER NULL,
    `syncedAt` DATETIME(3) NULL,
    `syncError` VARCHAR(500) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `ShopSettings_shopId_key`(`shopId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `ShopSettings` ADD CONSTRAINT `ShopSettings_shopId_fkey` FOREIGN KEY (`shopId`) REFERENCES `Shop`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
