CREATE TABLE `drive_backup_settings` (
	`user_id` text PRIMARY KEY NOT NULL,
	`google_account_row_id` text NOT NULL,
	`backup_root_folder_id` text NOT NULL
);
--> statement-breakpoint
ALTER TABLE `simfiles` ADD `google_drive_source_folder_id` text;--> statement-breakpoint
CREATE UNIQUE INDEX `idx_simfiles_user_drive_source` ON `simfiles` (`user_id`,`google_drive_source_folder_id`) WHERE "simfiles"."google_drive_source_folder_id" IS NOT NULL;