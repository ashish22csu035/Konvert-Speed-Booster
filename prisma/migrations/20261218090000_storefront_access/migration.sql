-- Settings redesign: an encrypted storefront password per shop, used only by
-- the Resources scanner (app/services/storefront-access.server.js). New table
-- only; no existing data changes. Generated with `prisma migrate diff`.

-- CreateTable
CREATE TABLE `StorefrontAccess` (
    `id` VARCHAR(191) NOT NULL,
    `shopId` VARCHAR(191) NOT NULL,
    `passwordCipher` TEXT NOT NULL,
    `status` VARCHAR(20) NOT NULL DEFAULT 'UNTESTED',
    `statusMessage` VARCHAR(300) NULL,
    `checkedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `StorefrontAccess_shopId_key`(`shopId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `StorefrontAccess` ADD CONSTRAINT `StorefrontAccess_shopId_fkey` FOREIGN KEY (`shopId`) REFERENCES `Shop`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

