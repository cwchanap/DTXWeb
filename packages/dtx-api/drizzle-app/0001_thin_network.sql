CREATE TABLE `simfile_objects` (
	`key` text PRIMARY KEY NOT NULL,
	`simfile_id` integer NOT NULL,
	`size` integer NOT NULL,
	`uploaded` text NOT NULL,
	FOREIGN KEY (`simfile_id`) REFERENCES `simfiles`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_simfile_objects_simfile_id` ON `simfile_objects` (`simfile_id`);--> statement-breakpoint
ALTER TABLE `dtx_files` ADD `r2_key` text;--> statement-breakpoint
ALTER TABLE `simfiles` ADD `r2_preview_key` text;