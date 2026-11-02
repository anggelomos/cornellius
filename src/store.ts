import { eq } from 'drizzle-orm';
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
  };
}

export type Store = ReturnType<typeof createStore>;
