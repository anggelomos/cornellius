import { timingSafeEqual } from 'node:crypto';
import express from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import type { Core } from './core.ts';
import type { Logger } from './log.ts';
import { UserError, type Notebooks } from './notebooks.ts';
import type { QueryRunner } from './query-sql.ts';
import type { OnboardingService } from './onboarding.ts';
import type { NotebookRow, NoteRow, QuizItemRow, QuizRow, Store } from './store.ts';
import { localIso, parseBound } from './time.ts';

export type McpDeps = {
  core: Pick<Core, 'send' | 'react'>;
  store: Pick<Store, 'getNote' | 'listNotes' | 'searchNotes' | 'repliesTo' | 'notebookSlugs' | 'listQuizzes' | 'closeQuestion' | 'moveNotes'>;
  notebooks: Pick<Notebooks, 'bySlug' | 'openChapter' | 'finishChapter' | 'syncChapters'>;
  /** material_ready and onboarding_progress (decisions 58, 61) */
  onboarding?: Pick<OnboardingService, 'materialReady' | 'progress'>;
  query: Pick<QueryRunner, 'run'>;
  /** The open conversation's id, if any (step 11), so the agent's replies join it */
  conversationId?: () => string | null;
  log: Logger;
};

const NOTE_TYPES = ['concept', 'action', 'question', 'note', 'agent_reply', 'bot_message'] as const;
/** Telegram's limit for one message */
const MAX_TEXT = 4096;

const iso = (d: Date | null) => (d ? localIso(d) : null);

function noteView(n: NoteRow, slugs: Map<number, string>) {
  return {
    id: n.id,
    type: n.type,
    title: n.title,
    body: n.body,
    notebook: n.notebookId === null ? null : (slugs.get(n.notebookId) ?? null),
    chapter: n.chapter,
    status: n.status,
    reply_to: n.replyTo,
    conversation_id: n.conversationId,
    created_at: iso(n.createdAt),
    edited_at: iso(n.editedAt),
  };
}

function quizView(q: QuizRow & { items: QuizItemRow[] }, slugs: Map<number, string>) {
  return {
    id: q.id,
    notebook: slugs.get(q.notebookId) ?? null,
    chapter: q.chapter,
    kind: q.kind,
    created_at: iso(q.createdAt),
    score: q.score,
    summary: q.summary,
    graded_at: iso(q.gradedAt),
    artifact_url: q.artifactUrl,
    items: q.items.map((i) => ({
      id: i.id,
      position: i.position,
      question: i.question,
      concept_tested: i.conceptTested,
      answer: i.answer,
      submitted_at: iso(i.submittedAt),
      verdict: i.verdict,
      feedback: i.feedback,
    })),
  };
}

function onboardingView(nb: NotebookRow) {
  const o = nb.onboarding;
  return {
    notebook: nb.slug,
    stage: o?.stage ?? 'waiting_material',
    material_ready_at: o?.material ? localIso(new Date(o.material.readyAt)) : null,
    key_concepts: o?.material?.concepts ?? [],
    chapters: nb.chapters.length,
    last_question: o?.lastQuestion ?? null,
    conversation_ids: o?.conversationIds ?? [],
  };
}

const ok = (data: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] });
const fail = (message: string) => ({ isError: true, content: [{ type: 'text' as const, text: message }] });

export function buildMcpServer(deps: McpDeps) {
  const { core, store, notebooks, query, log } = deps;
  const server = new McpServer({ name: 'cornellius', version: '0.1.0' });

  /** Runs a tool body; expected problems come back as tool errors the agent can read */
  const tool = <A>(name: string, body: (args: A) => Promise<unknown>) => async (args: A) => {
    const started = Date.now();
    try {
      const result = await body(args);
      log.info({ tool: name, durationMs: Date.now() - started }, 'mcp tool');
      return ok(result);
    } catch (err) {
      const message = (err as Error).message;
      log[err instanceof UserError ? 'info' : 'warn']({ tool: name, error: message }, 'mcp tool failed');
      return fail(message);
    }
  };

  async function notebookId(slug: string | undefined) {
    if (!slug) return undefined;
    const nb = await notebooks.bySlug(slug);
    if (!nb) throw new UserError(`No notebook called "${slug}".`);
    return nb.id;
  }

  server.registerTool(
    'send_message',
    {
      title: 'Send a Telegram message',
      description:
        'Send a Telegram message to the user and save it as an agent_reply. Give reply_to_note_id to answer a specific note ' +
        '(it becomes a Telegram reply to that message, as it should for anything that woke you with @); leave it out for ' +
        'messages that answer no message (conversation_ended, quiz_submitted, onboarding). Max 4096 characters.',
      inputSchema: {
        text: z.string().min(1).max(MAX_TEXT).describe('The message text (plain text)'),
        reply_to_note_id: z.number().int().positive().optional().describe('The note this message answers'),
      },
    },
    tool('send_message', async ({ text, reply_to_note_id }: { text: string; reply_to_note_id?: number }) => {
      if (reply_to_note_id && !(await store.getNote(reply_to_note_id))) throw new UserError(`No note ${reply_to_note_id}.`);
      const { note, messageId } = await core.send(text, { type: 'agent_reply', replyToNoteId: reply_to_note_id ?? null, conversationId: deps.conversationId?.() ?? null });
      return { note_id: note?.id ?? null, telegram_message_id: messageId };
    }),
  );

  server.registerTool(
    'send_reaction',
    {
      title: 'React to a message',
      description: "React to one of the user's (or your own) messages with an emoji from Telegram's reaction list (e.g. 👍 ❤ 🔥 🤔 👏 🎉).",
      inputSchema: { note_id: z.number().int().positive(), emoji: z.string().min(1).max(16) },
    },
    tool('send_reaction', async ({ note_id, emoji }: { note_id: number; emoji: string }) => {
      await core.react(note_id, emoji);
      return { reacted: true };
    }),
  );

  server.registerTool(
    'list_notes',
    {
      title: 'List notes',
      description:
        'List notes (the user\'s concepts, actions, questions and notes, plus agent replies and bot messages), filtered by type, ' +
        'notebook slug, chapter, question status, conversation ids and a date range. since/until take a date (YYYY-MM-DD, a day in ' +
        'America/Montevideo; until is inclusive) or an ISO date-time. Newest first unless order is "asc". Up to 200 notes.',
      inputSchema: {
        type: z.enum(NOTE_TYPES).optional(),
        notebook: z.string().optional().describe('Notebook slug'),
        chapter: z.number().int().positive().optional(),
        status: z.enum(['open', 'closed']).optional().describe('Questions only'),
        conversation_ids: z.array(z.uuid()).max(50).optional().describe('Only notes in these conversations (e.g. onboarding.conversation_ids)'),
        since: z.string().optional().describe('From this date or date-time (inclusive)'),
        until: z.string().optional().describe('Up to this date (inclusive) or date-time (exclusive)'),
        order: z.enum(['asc', 'desc']).optional(),
        limit: z.number().int().min(1).max(200).optional().describe('Default 50'),
      },
    },
    tool('list_notes', async (a: { type?: NoteRow['type']; notebook?: string; chapter?: number; status?: 'open' | 'closed'; conversation_ids?: string[]; since?: string; until?: string; order?: 'asc' | 'desc'; limit?: number }) => {
      const bound = (v: string | undefined, end: boolean) => {
        if (!v) return undefined;
        try {
          return parseBound(v, end);
        } catch (err) {
          throw new UserError((err as Error).message);
        }
      };
      const notes = await store.listNotes({
        type: a.type,
        notebookId: await notebookId(a.notebook),
        chapter: a.chapter,
        status: a.status,
        conversationIds: a.conversation_ids,
        since: bound(a.since, false),
        until: bound(a.until, true),
        order: a.order ?? 'desc',
        limit: a.limit ?? 50,
      });
      const slugs = await store.notebookSlugs();
      return { count: notes.length, notes: notes.map((n) => noteView(n, slugs)) };
    }),
  );

  server.registerTool(
    'search_notes',
    {
      title: 'Search notes',
      description: 'Case-insensitive text search over note bodies and titles, newest first. Up to 100 results.',
      inputSchema: {
        query: z.string().min(1),
        type: z.enum(NOTE_TYPES).optional(),
        notebook: z.string().optional().describe('Notebook slug'),
        limit: z.number().int().min(1).max(100).optional().describe('Default 20'),
      },
    },
    tool('search_notes', async (a: { query: string; type?: NoteRow['type']; notebook?: string; limit?: number }) => {
      const notes = await store.searchNotes(a.query, { type: a.type, notebookId: await notebookId(a.notebook), limit: a.limit ?? 20 });
      const slugs = await store.notebookSlugs();
      return { count: notes.length, notes: notes.map((n) => noteView(n, slugs)) };
    }),
  );

  server.registerTool(
    'get_note',
    {
      title: 'Get a note',
      description: 'Read one note, with the note it replies to and the notes that reply to it.',
      inputSchema: { id: z.number().int().positive() },
    },
    tool('get_note', async ({ id }: { id: number }) => {
      const note = await store.getNote(id);
      if (!note) throw new UserError(`No note ${id}.`);
      const slugs = await store.notebookSlugs();
      const parent = note.replyTo ? await store.getNote(note.replyTo) : null;
      const replies = await store.repliesTo(id);
      return { note: noteView(note, slugs), reply_to_note: parent && noteView(parent, slugs), replies: replies.map((r) => noteView(r, slugs)) };
    }),
  );

  server.registerTool(
    'list_quizzes',
    {
      title: 'List quizzes',
      description:
        'Read quizzes with every item: question, concept tested, the user\'s answer, verdict (correct/partial/wrong) and ' +
        'feedback, plus the score (0–1) and summary. Filter by notebook slug, chapter and kind (pre/post); newest first. ' +
        'Use it to read a chapter\'s pre-quiz gaps before writing its post-quiz. Read-only.',
      inputSchema: {
        notebook: z.string().optional().describe('Notebook slug'),
        chapter: z.number().int().positive().optional(),
        kind: z.enum(['pre', 'post']).optional(),
        limit: z.number().int().min(1).max(50).optional().describe('Default 10'),
      },
    },
    tool('list_quizzes', async (a: { notebook?: string; chapter?: number; kind?: 'pre' | 'post'; limit?: number }) => {
      const quizzes = await store.listQuizzes({ notebookId: await notebookId(a.notebook), chapter: a.chapter, kind: a.kind, limit: a.limit ?? 10 });
      const slugs = await store.notebookSlugs();
      return { count: quizzes.length, quizzes: quizzes.map((q) => quizView(q, slugs)) };
    }),
  );

  server.registerTool(
    'query_sql',
    {
      title: 'Read-only SQL',
      description:
        'Run one read-only SELECT (or WITH … SELECT) on the cornellius schema (tables notes, notebooks, quizzes, quiz_items), ' +
        'for questions the other tools can\'t answer, like counts across note types. Read-only role, 30 s timeout, at most ' +
        '200 rows (cut_off says when there were more). Timestamps are timestamptz.',
      inputSchema: { sql: z.string().min(1).max(20_000) },
    },
    tool('query_sql', async ({ sql }: { sql: string }) => {
      try {
        return await query.run(sql);
      } catch (err) {
        throw new UserError((err as Error).message);
      }
    }),
  );

  server.registerTool(
    'sync_notebook',
    {
      title: 'Sync chapters from chapters.json',
      description:
        'Read material/chapters.json in the notebook folder ([{"n": 1, "name": "…", "file": "chapters/01-….md", "summary": "≤ 500 characters"}]; ' +
        'file is relative to material/, older files relative to the notebook folder also work; summary is optional here) ' +
        'and merge it into the database by chapter number: existing chapters keep their status (and their summary when the file has none), new ones start as todo, ' +
        'missing ones are dropped. Defaults to the current notebook.',
      inputSchema: { notebook: z.string().optional().describe('Notebook slug; default the current one') },
    },
    tool('sync_notebook', async ({ notebook }: { notebook?: string }) => {
      const nb = await notebooks.syncChapters(notebook);
      return { notebook: nb.slug, active_chapter: nb.activeChapter, chapters: nb.chapters };
    }),
  );

  server.registerTool(
    'material_ready',
    {
      title: 'Mark the notebook material as processed',
      description:
        'After you prepared the material the user sent you (material/chapters/NN-<name>.md files and material/chapters.json): ' +
        'syncs chapters.json like sync_notebook, checks that every chapter file exists and is not empty, and records the key ' +
        'concepts for onboarding question 5. Every chapter in chapters.json needs a summary (at most 500 characters, spaces ' +
        'included). Writes nothing in progress.md; put the concepts under "Main concepts" yourself. Only then can the user start onboarding with Yes or /onboarding in Telegram; ' +
        'tell them so after this succeeds. Can be called again to replace the concepts. Defaults to the current notebook.',
      inputSchema: {
        notebook: z.string().optional().describe('Notebook slug; default the current one'),
        key_concepts: z.array(z.string().min(1).max(200)).min(5).max(10).describe('5–10 key concepts from different parts of the material'),
      },
    },
    tool('material_ready', async ({ notebook, key_concepts }: { notebook?: string; key_concepts: string[] }) => {
      if (!deps.onboarding) throw new UserError('Onboarding is not available.');
      return onboardingView(await deps.onboarding.materialReady(notebook, key_concepts));
    }),
  );

  server.registerTool(
    'onboarding_progress',
    {
      title: 'Record onboarding progress',
      description:
        'During onboarding: after asking a guiding question, record its number (1–8; every concept question is 5) so a pause ' +
        'resumes from there; when the onboarding is finished, call it with done: true (no summary for the user to approve). ' +
        'Give exactly one of question or done. Defaults to the current notebook.',
      inputSchema: {
        notebook: z.string().optional().describe('Notebook slug; default the current one'),
        question: z.number().int().min(1).max(8).optional(),
        done: z.boolean().optional(),
      },
    },
    tool('onboarding_progress', async ({ notebook, question, done }: { notebook?: string; question?: number; done?: boolean }) => {
      if (!deps.onboarding) throw new UserError('Onboarding is not available.');
      if ((question === undefined) === !done) throw new UserError('Give exactly one of question or done: true.');
      return onboardingView(await deps.onboarding.progress(notebook, done ? { done: true } : { question }));
    }),
  );

  server.registerTool(
    'close_question',
    {
      title: 'Close a question',
      description: "Close one of the user's open questions. Only when the user asks you to; never on your own.",
      inputSchema: { note_id: z.number().int().positive() },
    },
    tool('close_question', async ({ note_id }: { note_id: number }) => {
      const note = await store.getNote(note_id);
      if (!note || note.type !== 'question') throw new UserError(`Note ${note_id} isn't a question.`);
      if (note.status === 'closed') throw new UserError(`Question ${note_id} is already closed.`);
      await store.closeQuestion(note_id);
      return { closed: note_id };
    }),
  );

  server.registerTool(
    'move_notes',
    {
      title: 'Move notes to another chapter',
      description:
        "Move the user's saved study notes (concept, action, question, note) to chapter `chapter`: of the notebook they're already in " +
        '(all must be in the same one), or of the notebook `notebook` (slug) to move them there. The chapter must exist in that notebook; ' +
        'notes without a chapter can be given one. All or none: if any id is missing, not a study note or in no notebook, nothing moves. ' +
        'Only the named notes move, not replies to them. Sends nothing on Telegram: confirm with send_message. ' +
        'Only when the user asks you to; never on your own.',
      inputSchema: {
        note_ids: z.array(z.number().int().positive()).min(1).max(50),
        chapter: z.number().int().positive(),
        notebook: z.string().optional().describe('Target notebook slug; omit to keep the notes in their notebook'),
      },
    },
    tool('move_notes', async ({ note_ids, chapter, notebook }: { note_ids: number[]; chapter: number; notebook?: string }) => {
      const moved = await store.moveNotes(note_ids, chapter, notebook);
      const slugs = await store.notebookSlugs();
      return { moved: moved.length, notes: moved.map((n) => noteView(n, slugs)) };
    }),
  );

  server.registerTool(
    'set_chapter',
    {
      title: 'Open or finish a chapter',
      description:
        'In the current notebook, either open chapter `chapter` (it becomes the active chapter; the user gets a pre-quiz offer ' +
        'the first time) or, with done: true, finish the active chapter (the user gets a post-quiz offer; finishing the last ' +
        'one completes the notebook). Only when the user asks. Give exactly one of chapter or done.',
      inputSchema: { chapter: z.number().int().positive().optional(), done: z.boolean().optional() },
    },
    tool('set_chapter', async ({ chapter, done }: { chapter?: number; done?: boolean }) => {
      if ((chapter === undefined) === !done) throw new UserError('Give exactly one of chapter or done: true.');
      if (done) {
        const r = await notebooks.finishChapter();
        return { notebook: r.notebook.slug, chapter: r.chapter, notebook_completed: r.completed };
      }
      const r = await notebooks.openChapter(chapter!);
      return { notebook: r.notebook.slug, active_chapter: r.chapter, first_open: r.firstOpen };
    }),
  );

  return server;
}

function tokenMatches(header: string | undefined, token: string) {
  const expected = Buffer.from(`Bearer ${token}`);
  const given = Buffer.from(header ?? '');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** /mcp: Streamable HTTP, stateless (a fresh server per request), bearer token required */
export function mcpRouter(token: string, deps: McpDeps) {
  const router = express.Router();
  router.use((req, res, next) => {
    if (tokenMatches(req.headers.authorization, token)) return next();
    deps.log.warn({ ip: req.get('Cf-Connecting-Ip') ?? req.ip }, 'mcp request rejected: bad or missing token');
    res.status(401).json({ jsonrpc: '2.0', error: { code: -32001, message: 'Unauthorized' }, id: null });
  });
  router.post('/', express.json({ limit: '1mb' }), async (req, res) => {
    const server = buildMcpServer(deps);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      deps.log.error({ err }, 'mcp request failed');
      if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
    }
  });
  const methodNotAllowed: express.RequestHandler = (_req, res) => {
    res.status(405).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null });
  };
  router.get('/', methodNotAllowed);
  router.delete('/', methodNotAllowed);
  return router;
}
