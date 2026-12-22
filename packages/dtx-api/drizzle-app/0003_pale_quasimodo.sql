CREATE TABLE `drive_publications` (
	`simfile_id` integer PRIMARY KEY NOT NULL,
	`job_id` text NOT NULL,
	`user_id` text NOT NULL,
	`status` text NOT NULL,
	`google_account_row_id` text NOT NULL,
	`backup_root_folder_id` text NOT NULL,
	`source_folder_id` text NOT NULL,
	`destination_folder_id` text NOT NULL,
	`previous_drive_file_id` text,
	`previous_download_url` text,
	`archive_file_id` text,
	`source_fingerprint` text,
	`pending_md5` text,
	`archive_md5` text,
	`make_visible` integer DEFAULT 0 NOT NULL,
	`published_at` text,
	`error_code` text,
	`error_paths` text,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')) NOT NULL,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')) NOT NULL,
	FOREIGN KEY (`simfile_id`) REFERENCES `simfiles`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `drive_backup_settings` ADD `publish_folder_id` text;