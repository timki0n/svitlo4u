CREATE TABLE `site_maintenance` (
	`site_id` text PRIMARY KEY NOT NULL,
	`started_at` integer NOT NULL,
	`until` integer NOT NULL,
	`by_user_id` integer,
	`power` text NOT NULL,
	`since` integer,
	FOREIGN KEY (`site_id`) REFERENCES `sites`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
ALTER TABLE `sites` ADD `address` text;--> statement-breakpoint
ALTER TABLE `sites` ADD `street_id` integer;--> statement-breakpoint
ALTER TABLE `sites` ADD `house_id` integer;