import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  numeric,
  pgSchema,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';

// Everything lives in schema cornellius, owned by the cornellius role (decisions 12, 39, 41)
export const cornellius = pgSchema('cornellius');

export const noteType = cornellius.enum('note_type', ['concept', 'action', 'question', 'note', 'agent_reply', 'bot_message']);
export const questionStatus = cornellius.enum('question_status', ['open', 'closed']);
export const notebookStatus = cornellius.enum('notebook_status', ['active', 'completed']);
export const quizKind = cornellius.enum('quiz_kind', ['pre', 'post']);
export const verdict = cornellius.enum('verdict', ['correct', 'partial', 'wrong']);

/** One entry of notebooks.chapters, ordered by n. The DB is the source of truth for chapter status. */
export type Chapter = {
  n: number;
  name: string;
  /** Relative to material/ (chapters/01-intro.md); older entries are relative to the notebook folder (material/chapters/01-intro.md) */
  file: string;
  /** Main topics and ideas, at most 500 characters with spaces (decision 65); missing for chapters synced before it */
  summary?: string;
  status: 'todo' | 'active' | 'done';
  /** When the pre-quiz offer was sent, so it's only offered once (ISO 8601) */
  preOfferedAt: string | null;
  doneAt: string | null;
};

/**
 * notebooks.onboarding (decisions 57–62, 66). Null on notebooks from before it, which count as waiting for material.
 * - waiting_material: created; Cornellius processes the material in its own Grok chat, then I tap Yes
 * - active: the onboarding conversation is open; paused: it ended (/stop, idle, restart) before the agent finished
 * - done: the agent called onboarding_progress with done
 */
export type Onboarding = {
  stage: 'waiting_material' | 'active' | 'paused' | 'done';
  /** Recorded by the agent's material_ready call once the chapters are synced and their files exist */
  material: { readyAt: string; concepts: string[] } | null;
  /** The guiding question (1–8) the agent asked last, from onboarding_progress */
  lastQuestion: number | null;
  /** Every conversation the onboarding talk used, oldest first; my answers are the notes in them */
  conversationIds: string[];
  startedAt: string | null;
  doneAt: string | null;
  /**
   * 2: the eight guiding questions (decision 66). States from a421dff (nine questions, depth as Q3) have none; migration
   * 0002 maps their lastQuestion onto the eight and keeps the original as legacyLastQuestion
   */
  questionSet?: 2;
  legacyLastQuestion?: number | null;
};

const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();

export const notebooks = cornellius.table(
  'notebooks',
  {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    slug: text('slug').notNull().unique(),
    title: text('title').notNull(),
    /** The notebook new notes go to; at most one is current */
    current: boolean('current').notNull().default(false),
    status: notebookStatus('status').notNull().default('active'),
    activeChapter: integer('active_chapter'),
    chapters: jsonb('chapters').$type<Chapter[]>().notNull().default([]),
    createdAt: createdAt(),
    onboarding: jsonb('onboarding').$type<Onboarding>(),
  },
  (t) => [uniqueIndex('notebooks_one_current').on(t.current).where(sql`${t.current}`)],
);

export const notes = cornellius.table(
  'notes',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    type: noteType('type').notNull(),
    /** Short title from the title model, for concepts, questions and actions only */
    title: text('title'),
    /** Prefix and @ stripped; empty for a bare @ */
    body: text('body').notNull(),
    notebookId: integer('notebook_id').references(() => notebooks.id),
    chapter: integer('chapter'),
    /** Null only for a message that was never sent. Unique, so Telegram redeliveries are dropped */
    telegramMessageId: bigint('telegram_message_id', { mode: 'number' }).unique(),
    replyTo: bigint('reply_to', { mode: 'number' }).references((): AnyPgColumn => notes.id),
    /** Groups a conversation's messages, mine and the bot's; there is no conversations table */
    conversationId: uuid('conversation_id'),
    /** Questions only */
    status: questionStatus('status'),
    createdAt: createdAt(),
    editedAt: timestamp('edited_at', { withTimezone: true }),
  },
  (t) => [
    index('notes_notebook_created').on(t.notebookId, t.createdAt),
    index('notes_conversation').on(t.conversationId),
    check('notes_status_only_for_questions', sql`(${t.type} = 'question') = (${t.status} IS NOT NULL)`),
  ],
);

export const quizzes = cornellius.table(
  'quizzes',
  {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    notebookId: integer('notebook_id').notNull().references(() => notebooks.id),
    chapter: integer('chapter').notNull(),
    kind: quizKind('kind').notNull(),
    createdAt: createdAt(),
    /** The artifact-hub page; one artifact per quiz */
    artifactId: text('artifact_id').unique(),
    artifactUrl: text('artifact_url'),
    /** correct = 1, partial = 0.5, wrong = 0, averaged; computed by the service when graded */
    score: numeric('score', { precision: 4, scale: 3, mode: 'number' }),
    summary: text('summary'),
    gradedAt: timestamp('graded_at', { withTimezone: true }),
  },
  (t) => [check('quizzes_score_range', sql`${t.score} BETWEEN 0 AND 1`)],
);

export const quizItems = cornellius.table(
  'quiz_items',
  {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    quizId: integer('quiz_id').notNull().references(() => quizzes.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    question: text('question').notNull(),
    conceptTested: text('concept_tested').notNull(),
    /** Saved by the quiz waiter from the hub's response */
    answer: text('answer'),
    submittedAt: timestamp('submitted_at', { withTimezone: true }),
    verdict: verdict('verdict'),
    feedback: text('feedback'),
  },
  (t) => [unique('quiz_items_quiz_position').on(t.quizId, t.position)],
);
