ALTER TABLE `storage_items`
  ADD COLUMN `provider` enum('onedrive','googleDrive') NOT NULL DEFAULT 'onedrive' AFTER `fileId`,
  ADD INDEX `storage_items_filename` (`filename`);

CREATE TABLE IF NOT EXISTS `storage_uploads` (
  `filename` varchar(64) NOT NULL,
  `byUserId` int NOT NULL,
  `size` int unsigned NOT NULL,
  `mimeType` varchar(100) NOT NULL,
  `fileId` varchar(255) NOT NULL,
  `uploadUrl` text NOT NULL,
  `nextOffset` int unsigned NOT NULL DEFAULT 0,
  `expiresAt` datetime NOT NULL,
  PRIMARY KEY (`filename`),
  KEY `storage_uploads_user_expiry` (`byUserId`, `expiresAt`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
