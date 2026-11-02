import { and, asc, eq, gte, inArray, isNull } from 'drizzle-orm';
import type { Database } from './db.ts';
import { notebooks, notes } from './schema.ts';

export type NoteRow = typeof notes.$inferSelect;
export type NewNote = typeof notes.$inferInsert;
export type NotebookRow = typeof notebooks.$inferSelect;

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
