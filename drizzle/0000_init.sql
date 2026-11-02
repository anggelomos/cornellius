-- Schema cornellius already exists: scripts/bootstrap-db.sh creates it, and the cornellius role can't create schemas.
CREATE TYPE "cornellius"."note_type" AS ENUM('concept', 'action', 'question', 'note', 'agent_reply', 'bot_message');--> statement-breakpoint
CREATE TYPE "cornellius"."notebook_status" AS ENUM('active', 'completed');--> statement-breakpoint
CREATE TYPE "cornellius"."question_status" AS ENUM('open', 'closed');--> statement-breakpoint
CREATE TYPE "cornellius"."quiz_kind" AS ENUM('pre', 'post');--> statement-breakpoint
CREATE TYPE "cornellius"."verdict" AS ENUM('correct', 'partial', 'wrong');--> statement-breakpoint
CREATE TABLE "cornellius"."notebooks" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "cornellius"."notebooks_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"slug" text NOT NULL,
	"title" text NOT NULL,
	"current" boolean DEFAULT false NOT NULL,
	"status" "cornellius"."notebook_status" DEFAULT 'active' NOT NULL,
	"active_chapter" integer,
	"chapters" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notebooks_slug_unique" UNIQUE("slug")
);
--> statement-breakpoint
CREATE TABLE "cornellius"."notes" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "cornellius"."notes_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"type" "cornellius"."note_type" NOT NULL,
	"title" text,
	"body" text NOT NULL,
	"notebook_id" integer,
	"chapter" integer,
	"telegram_message_id" bigint,
	"reply_to" bigint,
	"conversation_id" uuid,
	"status" "cornellius"."question_status",
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"edited_at" timestamp with time zone,
	CONSTRAINT "notes_telegram_message_id_unique" UNIQUE("telegram_message_id"),
	CONSTRAINT "notes_status_only_for_questions" CHECK (("cornellius"."notes"."type" = 'question') = ("cornellius"."notes"."status" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "cornellius"."quiz_items" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "cornellius"."quiz_items_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"quiz_id" integer NOT NULL,
	"position" integer NOT NULL,
	"question" text NOT NULL,
	"concept_tested" text NOT NULL,
	"answer" text,
	"submitted_at" timestamp with time zone,
	"verdict" "cornellius"."verdict",
	"feedback" text,
	CONSTRAINT "quiz_items_quiz_position" UNIQUE("quiz_id","position")
);
--> statement-breakpoint
CREATE TABLE "cornellius"."quizzes" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "cornellius"."quizzes_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"notebook_id" integer NOT NULL,
	"chapter" integer NOT NULL,
	"kind" "cornellius"."quiz_kind" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"artifact_id" text,
	"artifact_url" text,
	"score" numeric(4, 3),
	"summary" text,
	"graded_at" timestamp with time zone,
	CONSTRAINT "quizzes_artifact_id_unique" UNIQUE("artifact_id"),
	CONSTRAINT "quizzes_score_range" CHECK ("cornellius"."quizzes"."score" BETWEEN 0 AND 1)
);
--> statement-breakpoint
ALTER TABLE "cornellius"."notes" ADD CONSTRAINT "notes_notebook_id_notebooks_id_fk" FOREIGN KEY ("notebook_id") REFERENCES "cornellius"."notebooks"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cornellius"."notes" ADD CONSTRAINT "notes_reply_to_notes_id_fk" FOREIGN KEY ("reply_to") REFERENCES "cornellius"."notes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cornellius"."quiz_items" ADD CONSTRAINT "quiz_items_quiz_id_quizzes_id_fk" FOREIGN KEY ("quiz_id") REFERENCES "cornellius"."quizzes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cornellius"."quizzes" ADD CONSTRAINT "quizzes_notebook_id_notebooks_id_fk" FOREIGN KEY ("notebook_id") REFERENCES "cornellius"."notebooks"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "notebooks_one_current" ON "cornellius"."notebooks" USING btree ("current") WHERE "cornellius"."notebooks"."current";--> statement-breakpoint
CREATE INDEX "notes_notebook_created" ON "cornellius"."notes" USING btree ("notebook_id","created_at");--> statement-breakpoint
CREATE INDEX "notes_conversation" ON "cornellius"."notes" USING btree ("conversation_id");