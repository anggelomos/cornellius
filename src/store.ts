import { and, asc, count, desc, eq, gte, ilike, inArray, isNotNull, isNull, lt, max, min, or, type SQL } from 'drizzle-orm';
import type { Database } from './db.ts';
import { UserError } from './notebooks.ts';
import { notebooks, notes, quizItems, quizzes } from './schema.ts';

export type NoteRow = typeof notes.$inferSelect;
export type NewNote = typeof notes.$inferInsert;
export type NotebookRow = typeof notebooks.$inferSelect;
export type QuizRow = typeof quizzes.$inferSelect;
export type QuizItemRow = typeof quizItems.$inferSelect;

export type NoteFilter = {
  type?: NoteRow['type'];
  notebookId?: number;
  chapter?: number;
  status?: 'open' | 'closed';
  /** Notes in any of these conversations */
  conversationIds?: string[];
  since?: Date;
  /** Exclusive */
  until?: Date;
  limit: number;
  order: 'asc' | 'desc';
};

/** The note types that are study notes, the only ones move_notes moves (decision 72) */
export const STUDY_TYPES: readonly NoteRow['type'][] = ['concept', 'action', 'question', 'note'];

/** LIKE pattern for text that may contain % or _ */
const contains = (text: string) => `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/** Reads and writes on the cornellius tables, as the cornellius role */
export function createStore(db: Database) {
  const first = <T>(rows: T[]) => rows[0] ?? null;

  return {
    async currentNotebook(): Promise<NotebookRow | null> {
      return first(await db.select().from(notebooks).where(eq(notebooks.current, true)).limit(1));
    },

    /** Returns the new note, or null when a note with that Telegram message id is already stored (a redelivery) */
    async insertNote(note: NewNote): Promise<NoteRow | null> {
      return first(await db.insert(notes).values(note).onConflictDoNothing({ target: notes.telegramMessageId }).returning());
    },

    async noteByTelegramId(telegramMessageId: number): Promise<NoteRow | null> {
      return first(await db.select().from(notes).where(eq(notes.telegramMessageId, telegramMessageId)).limit(1));
    },

    async getNote(id: number): Promise<NoteRow | null> {
      return first(await db.select().from(notes).where(eq(notes.id, id)).limit(1));
    },

    async updateNote(id: number, set: Partial<NewNote>): Promise<NoteRow | null> {
      return first(await db.update(notes).set(set).where(eq(notes.id, id)).returning());
    },

    /** Writes a title only while the note still has the body it was made from; true if it was written */
    async setTitle(id: number, body: string, title: string): Promise<boolean> {
      const rows = await db.update(notes).set({ title }).where(and(eq(notes.id, id), eq(notes.body, body))).returning({ id: notes.id });
      return rows.length > 0;
    },

    /** Open questions in a notebook, or the ones with no notebook when there's none, oldest first */
    async openQuestions(notebookId: number | null) {
      return db
        .select()
        .from(notes)
        .where(and(eq(notes.type, 'question'), eq(notes.status, 'open'), notebookId === null ? isNull(notes.notebookId) : eq(notes.notebookId, notebookId)))
        .orderBy(asc(notes.id));
    },

    /** Closes an open question; null if the note isn't an open question */
    async closeQuestion(id: number): Promise<NoteRow | null> {
      return first(await db.update(notes).set({ status: 'closed' }).where(and(eq(notes.id, id), eq(notes.type, 'question'), eq(notes.status, 'open'))).returning());
    },

    /**
     * Moves study notes to a chapter of their notebook, or of another one (decision 72). All or none: any id that is
     * missing, isn't a study note, has no notebook (help mode), or a chapter the target notebook doesn't have refuses
     * the whole call with a UserError. Only the named notes move (not their replies); edited_at becomes now.
     */
    async moveNotes(ids: number[], chapter: number, notebookSlug?: string): Promise<NoteRow[]> {
      const unique = [...new Set(ids)];
      if (!unique.length) throw new UserError('Give at least one note id.');
      return db.transaction(async (tx) => {
        const rows = await tx.select().from(notes).where(inArray(notes.id, unique)).for('update');
        const missing = unique.filter((id) => !rows.some((r) => r.id === id));
        if (missing.length) throw new UserError(`No note with id ${missing.join(', ')}. Nothing was moved.`);
        const notStudy = rows.filter((r) => !STUDY_TYPES.includes(r.type));
        if (notStudy.length) throw new UserError(`Only study notes (concept, action, question, note) can move; ${notStudy.map((r) => `${r.id} is ${r.type}`).join(', ')}. Nothing was moved.`);
        const loose = rows.filter((r) => r.notebookId === null);
        if (loose.length) throw new UserError(`Notes ${loose.map((r) => r.id).join(', ')} belong to no notebook (help mode); they can't move. Nothing was moved.`);

        let target: NotebookRow | null;
        if (notebookSlug) {
          target = first(await tx.select().from(notebooks).where(eq(notebooks.slug, notebookSlug)).limit(1));
          if (!target) throw new UserError(`No notebook called "${notebookSlug}". Nothing was moved.`);
        } else {
          const from = [...new Set(rows.map((r) => r.notebookId!))];
          if (from.length > 1) throw new UserError('These notes are in different notebooks; move them one notebook at a time, or give notebook. Nothing was moved.');
          target = first(await tx.select().from(notebooks).where(eq(notebooks.id, from[0]!)).limit(1))!;
        }
        if (!target.chapters.some((c) => c.n === chapter)) {
          const have = target.chapters.map((c) => c.n).join(', ') || 'none yet';
          throw new UserError(`Notebook "${target.slug}" has no chapter ${chapter} (chapters: ${have}). Nothing was moved.`);
        }

        const moved = await tx.update(notes).set({ notebookId: target.id, chapter, editedAt: new Date() }).where(inArray(notes.id, unique)).returning();
        return unique.map((id) => moved.find((r) => r.id === id)!);
      });
    },

    async listNotes(f: NoteFilter) {
      const where: SQL[] = [];
      if (f.type) where.push(eq(notes.type, f.type));
      if (f.notebookId !== undefined) where.push(eq(notes.notebookId, f.notebookId));
      if (f.chapter !== undefined) where.push(eq(notes.chapter, f.chapter));
      if (f.status) where.push(eq(notes.status, f.status));
      if (f.conversationIds?.length) where.push(inArray(notes.conversationId, f.conversationIds));
      if (f.since) where.push(gte(notes.createdAt, f.since));
      if (f.until) where.push(lt(notes.createdAt, f.until));
      return db
        .select()
        .from(notes)
        .where(and(...where))
        .orderBy(f.order === 'asc' ? asc(notes.createdAt) : desc(notes.createdAt), f.order === 'asc' ? asc(notes.id) : desc(notes.id))
        .limit(f.limit);
    },

    /** Case-insensitive text search over bodies and titles, newest first */
    async searchNotes(query: string, f: { type?: NoteRow['type']; notebookId?: number; limit: number }) {
      const where: SQL[] = [or(ilike(notes.body, contains(query)), ilike(notes.title, contains(query)))!];
      if (f.type) where.push(eq(notes.type, f.type));
      if (f.notebookId !== undefined) where.push(eq(notes.notebookId, f.notebookId));
      return db.select().from(notes).where(and(...where)).orderBy(desc(notes.createdAt), desc(notes.id)).limit(f.limit);
    },

    async repliesTo(id: number) {
      return db.select().from(notes).where(eq(notes.replyTo, id)).orderBy(asc(notes.id));
    },

    async notebookSlugs(): Promise<Map<number, string>> {
      return new Map((await db.select({ id: notebooks.id, slug: notebooks.slug }).from(notebooks)).map((r) => [r.id, r.slug]));
    },

    /** How many quizzes a notebook's chapter has had */
    async quizCount(notebookId: number, chapter: number) {
      const [r] = await db.select({ n: count() }).from(quizzes).where(and(eq(quizzes.notebookId, notebookId), eq(quizzes.chapter, chapter)));
      return r?.n ?? 0;
    },

    /** Quizzes with their items in order, newest first (decision 53) */
    async listQuizzes(f: { notebookId?: number; chapter?: number; kind?: 'pre' | 'post'; limit: number }) {
      const where: SQL[] = [];
      if (f.notebookId !== undefined) where.push(eq(quizzes.notebookId, f.notebookId));
      if (f.chapter !== undefined) where.push(eq(quizzes.chapter, f.chapter));
      if (f.kind) where.push(eq(quizzes.kind, f.kind));
      const rows = await db.select().from(quizzes).where(and(...where)).orderBy(desc(quizzes.createdAt), desc(quizzes.id)).limit(f.limit);
      if (!rows.length) return [];
      const items = await db.select().from(quizItems).where(inArray(quizItems.quizId, rows.map((q) => q.id))).orderBy(asc(quizItems.position));
      return rows.map((q) => ({ ...q, items: items.filter((i) => i.quizId === q.id) }));
    },

    /**
     * The latest conversation: its id, when I last wrote in it (or when it started, if I haven't yet), and whether
     * it was stopped, i.e. its last message is the /stop reply
     */
    async latestConversation(stoppedText: string) {
      const last = first(await db.select().from(notes).where(isNotNull(notes.conversationId)).orderBy(desc(notes.createdAt), desc(notes.id)).limit(1));
      if (!last) return null;
      const id = last.conversationId!;
      const [mine] = await db
        .select({ at: max(notes.createdAt) })
        .from(notes)
        .where(and(eq(notes.conversationId, id), inArray(notes.type, ['concept', 'action', 'question', 'note'])));
      const [started] = await db.select({ at: min(notes.createdAt) }).from(notes).where(eq(notes.conversationId, id));
      return {
        conversationId: id,
        lastActivity: mine?.at ?? started!.at!,
        stopped: last.type === 'bot_message' && last.body === stoppedText,
      };
    },

    /**
     * A conversation's first note (the help text marks a /help conversation, decision 70). By id, the order notes were
     * stored in: my messages carry Telegram's whole-second date and the bot's carry the database clock
     */
    async firstNoteOf(conversationId: string): Promise<NoteRow | null> {
      return first(await db.select().from(notes).where(eq(notes.conversationId, conversationId)).orderBy(asc(notes.id)).limit(1));
    },

    /** Notes of these types created since `since` that still have no title */
    async untitledSince(since: Date, types: NoteRow['type'][]) {
      return db
        .select({ id: notes.id, type: notes.type, body: notes.body })
        .from(notes)
        .where(and(isNull(notes.title), gte(notes.createdAt, since), inArray(notes.type, types)))
        .orderBy(asc(notes.id));
    },
  };
}

export type Store = ReturnType<typeof createStore>;
