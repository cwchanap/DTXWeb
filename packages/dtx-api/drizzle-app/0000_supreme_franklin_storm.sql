CREATE TABLE `chart_scores` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`chart_id` integer NOT NULL,
	`user_id` text NOT NULL,
	`play_count` integer DEFAULT 0 NOT NULL,
	`clear_count` integer DEFAULT 0 NOT NULL,
	`full_combo` integer DEFAULT 0 NOT NULL,
	`max_combo` integer DEFAULT 0 NOT NULL,
	`best_achievement_rate` real,
	`best_rank_label` text,
	`last_played_at` text,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')) NOT NULL,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')) NOT NULL,
	FOREIGN KEY (`chart_id`) REFERENCES `dtx_files`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "chart_scores_play_count_check" CHECK("chart_scores"."play_count" >= 0),
	CONSTRAINT "chart_scores_clear_count_check" CHECK("chart_scores"."clear_count" >= 0 AND "chart_scores"."clear_count" <= "chart_scores"."play_count"),
	CONSTRAINT "chart_scores_full_combo_check" CHECK("chart_scores"."full_combo" IN (0, 1)),
	CONSTRAINT "chart_scores_max_combo_check" CHECK("chart_scores"."max_combo" >= 0),
	CONSTRAINT "chart_scores_best_achievement_rate_check" CHECK("chart_scores"."best_achievement_rate" IS NULL OR ("chart_scores"."best_achievement_rate" >= 0 AND "chart_scores"."best_achievement_rate" <= 100)),
	CONSTRAINT "chart_scores_best_rank_label_check" CHECK("chart_scores"."best_rank_label" IS NULL OR "chart_scores"."best_rank_label" IN ('SS', 'S', 'A', 'B', 'C', 'D', 'E', 'F'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_chart_scores_user_chart` ON `chart_scores` (`user_id`,`chart_id`);--> statement-breakpoint
CREATE INDEX `idx_chart_scores_chart` ON `chart_scores` (`chart_id`);--> statement-breakpoint
CREATE INDEX `idx_chart_scores_user_updated` ON `chart_scores` (`user_id`,`updated_at`);--> statement-breakpoint
CREATE TABLE `dtx_files` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`label` text DEFAULT '' NOT NULL,
	`level` integer DEFAULT 0 NOT NULL,
	`simfile_id` integer NOT NULL,
	FOREIGN KEY (`simfile_id`) REFERENCES `simfiles`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_dtx_files_simfile_id` ON `dtx_files` (`simfile_id`);--> statement-breakpoint
CREATE TABLE `scores` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`chart_score_id` integer NOT NULL,
	`is_best` integer DEFAULT 0 NOT NULL,
	`score` integer,
	`achievement_rate` real,
	`rank_label` text,
	`cleared` integer,
	`perfect` integer,
	`great` integer,
	`good` integer,
	`poor` integer,
	`miss` integer,
	`performed_at` text,
	`display_order` integer,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')) NOT NULL,
	FOREIGN KEY (`chart_score_id`) REFERENCES `chart_scores`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "scores_is_best_check" CHECK("scores"."is_best" IN (0, 1)),
	CONSTRAINT "scores_score_check" CHECK("scores"."score" IS NULL OR "scores"."score" >= 0),
	CONSTRAINT "scores_achievement_rate_check" CHECK("scores"."achievement_rate" IS NULL OR ("scores"."achievement_rate" >= 0 AND "scores"."achievement_rate" <= 100)),
	CONSTRAINT "scores_rank_label_check" CHECK("scores"."rank_label" IS NULL OR "scores"."rank_label" IN ('SS', 'S', 'A', 'B', 'C', 'D', 'E', 'F')),
	CONSTRAINT "scores_cleared_check" CHECK("scores"."cleared" IS NULL OR "scores"."cleared" IN (0, 1)),
	CONSTRAINT "scores_perfect_check" CHECK("scores"."perfect" IS NULL OR "scores"."perfect" >= 0),
	CONSTRAINT "scores_great_check" CHECK("scores"."great" IS NULL OR "scores"."great" >= 0),
	CONSTRAINT "scores_good_check" CHECK("scores"."good" IS NULL OR "scores"."good" >= 0),
	CONSTRAINT "scores_poor_check" CHECK("scores"."poor" IS NULL OR "scores"."poor" >= 0),
	CONSTRAINT "scores_miss_check" CHECK("scores"."miss" IS NULL OR "scores"."miss" >= 0),
	CONSTRAINT "scores_display_order_check" CHECK("scores"."display_order" IS NULL OR ("scores"."display_order" >= 1 AND "scores"."display_order" <= 5)),
	CONSTRAINT "scores_best_metadata_check" CHECK("scores"."is_best" = 0 OR ("scores"."achievement_rate" IS NULL AND "scores"."rank_label" IS NULL AND "scores"."cleared" IS NULL AND "scores"."performed_at" IS NULL AND "scores"."display_order" IS NULL))
);
--> statement-breakpoint
CREATE INDEX `idx_scores_chart_score` ON `scores` (`chart_score_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `idx_scores_one_best` ON `scores` (`chart_score_id`) WHERE "scores"."is_best" = 1;--> statement-breakpoint
CREATE UNIQUE INDEX `idx_scores_display_order` ON `scores` (`chart_score_id`,`display_order`) WHERE "scores"."display_order" IS NOT NULL;--> statement-breakpoint
CREATE TABLE `simfiles` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`title` text DEFAULT '' NOT NULL,
	`artist` text DEFAULT '' NOT NULL,
	`bpm` real NOT NULL,
	`user_id` text NOT NULL,
	`is_published` integer DEFAULT 0 NOT NULL,
	`display_id` integer,
	`download_url` text,
	`google_drive_file_id` text,
	`preview_url` text,
	`video_preview_url` text,
	`publish_date` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')) NOT NULL,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')) NOT NULL,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')) NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_simfiles_user_id` ON `simfiles` (`user_id`);--> statement-breakpoint
CREATE INDEX `idx_simfiles_is_published` ON `simfiles` (`is_published`);--> statement-breakpoint
CREATE INDEX `idx_simfiles_publish_date` ON `simfiles` (`publish_date`);--> statement-breakpoint
CREATE TABLE `user_profiles` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` text NOT NULL,
	`username` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `user_profiles_user_id_unique` ON `user_profiles` (`user_id`);