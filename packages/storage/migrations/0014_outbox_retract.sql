ALTER TABLE `notification_outbox` ADD `message_id` integer;--> statement-breakpoint
ALTER TABLE `notification_outbox` ADD `retract_at` integer;--> statement-breakpoint
CREATE INDEX `notification_outbox_retract` ON `notification_outbox` (`retract_at`) WHERE "notification_outbox"."retract_at" is not null;