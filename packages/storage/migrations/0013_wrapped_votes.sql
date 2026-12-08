CREATE TABLE `wrapped_votes` (
	`site_id` text NOT NULL,
	`question` text NOT NULL,
	`voter` text NOT NULL,
	`choice` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`site_id`, `question`, `voter`),
	FOREIGN KEY (`site_id`) REFERENCES `sites`(`id`) ON UPDATE no action ON DELETE no action
);
