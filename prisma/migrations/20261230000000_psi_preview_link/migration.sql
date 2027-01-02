-- PageSpeed audits of password-protected stores: an encrypted Shopify theme
-- preview link per shop (app/services/storefront-access.server.js), and on
-- each audit how PageSpeed reached the page and whether the result showed the
-- storefront (app/audits/storefront-check.js). Adds nullable columns and
-- makes passwordCipher nullable (a shop may save only a preview link); no
-- existing data changes. Generated with `prisma migrate diff`.

-- AlterTable
ALTER TABLE `StorefrontAccess` ADD COLUMN `previewLinkCheckedAt` DATETIME(3) NULL,
    ADD COLUMN `previewLinkCipher` TEXT NULL,
    ADD COLUMN `previewLinkMessage` VARCHAR(300) NULL,
    ADD COLUMN `previewLinkSavedAt` DATETIME(3) NULL,
    ADD COLUMN `previewLinkStatus` VARCHAR(20) NULL,
    MODIFY `passwordCipher` TEXT NULL;

-- AlterTable
ALTER TABLE `AuditRun` ADD COLUMN `accessMode` VARCHAR(20) NULL,
    ADD COLUMN `storefrontCheck` VARCHAR(30) NULL;
