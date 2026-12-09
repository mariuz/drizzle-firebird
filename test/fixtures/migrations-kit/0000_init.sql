CREATE TABLE "kit_items" (
	"id" integer PRIMARY KEY NOT NULL,
	"name" varchar(30)
);
--> statement-breakpoint
CREATE INDEX "kit_items_name" ON "kit_items" ("name");
