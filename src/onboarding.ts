import type { Conversations, EndReason } from './conversations.ts';
import type { Core } from './core.ts';
import type { Logger } from './log.ts';
import { MAX_CONCEPTS, MAX_SUMMARY, MIN_CONCEPTS, NEW_ONBOARDING, UserError, type Notebooks } from './notebooks.ts';
import type { Onboarding } from './schema.ts';
import type { NotebookRow } from './store.ts';
import type { TelegramApi } from './telegram.ts';
import type { Update } from './telegram-in.ts';
import type { OnboardingField } from './wake.ts';

type CallbackUpdate = Extract<Update, { kind: 'callback_query' }>;

/** How many guiding questions the agent works through (decision 66: eight; depth is inferred from Q1) */
export const QUESTION_COUNT = 8;

/** Q1, sent by the service in one message as onboarding starts; the agent asks Q2–Q8 (decisions 59, 66) */
export const FIRST_QUESTION = '¿Qué te motiva a estudiar esto? ¿Qué quieres poder hacer al terminar este contenido?';

/**
 * a421dff numbered nine questions, with depth as Q3; the eight drop it (decision 66). The last question asked under
 * the old numbering, as the new one: Q3 (depth) maps to 2, so the next question asked is the new Q3 (parts).
 */
export const LEGACY_QUESTION_MAP: Record<number, number> = { 1: 1, 2: 2, 3: 2, 4: 3, 5: 4, 6: 5, 7: 6, 8: 7, 9: 8 };

/** A stored state in the current numbering; migration 0002 does the same in the database */
export function currentNumbering(o: Onboarding): Onboarding {
  if (o.questionSet === 2) return o;
  const last = o.lastQuestion;
  return { ...o, questionSet: 2, lastQuestion: last === null ? null : (LEGACY_QUESTION_MAP[last] ?? null), legacyLastQuestion: last };
}

/** Button data: m:<notebook id>:<yes|no> */
export const materialData = (notebookId: number, answer: 'yes' | 'no') => `m:${notebookId}:${answer}`;

export function parseMaterialData(data: string) {
  const m = /^m:(\d+):(yes|no)$/.exec(data);
  return m ? { notebookId: Number(m[1]), yes: m[2] === 'yes' } : null;
}

/** After "📓 Created …": where the material goes, then Yes/No (decision 57) */
export const materialPrompt = (nb: Pick<NotebookRow, 'title' | 'slug'>) =>
  `📚 Next, the material for ${nb.title}. Send the PDF (or whatever you're studying) to Cornellius in its own Grok chat, not here, ` +
  `and say it's for the notebook "${nb.slug}". It splits it into chapters and picks out the key concepts, then tells you it's ready.\n\n` +
  'Is the material ready?';

export const notReadyText = (nb: Pick<NotebookRow, 'title'>, problem: string) =>
  `⏳ The material for ${nb.title} isn't ready yet: ${problem}\n` +
  "Send it to Cornellius in its Grok chat. When it tells you it's ready, tap Yes again or send /onboarding.";

export const NOT_YET_CHOICE = "➖ Not yet. When Cornellius tells you the material is ready, send /onboarding.";
export const YES_CHOICE = '✅ Yes: starting the onboarding.';

/** The onboarding talk is in Spanish, like its questions (decision 59) */
export const introText = (title: string) =>
  `🧭 Empezamos el onboarding de ${title}: unas preguntas para que Cornellius adapte tus notas, explicaciones y quizzes. ` +
  'Responde aquí, sin @. Puedes saltarte cualquier pregunta (por ejemplo, con «paso»). /stop lo pausa y /onboarding lo retoma.';

const reached = (o: Onboarding) => (o.lastQuestion ? ` (ibas por la pregunta ${o.lastQuestion} de ${QUESTION_COUNT})` : '');

export const resumeText = (title: string, o: Onboarding) =>
  `▶️ Retomamos el onboarding de ${title} donde lo dejaste${reached(o)}. Puedes saltarte cualquier pregunta; /stop lo pausa.`;

export const pausedText = (title: string, o: Onboarding) => `⏸️ Onboarding de ${title} en pausa${reached(o)}. Lo retomas con /onboarding.`;

/**
 * Onboarding (decisions 57–62, 66). /notebook new asks for the material first: I send it to Cornellius in its own Grok
 * chat, the agent prepares the chapters and records them with material_ready, and only when I tap Yes (or send
 * /onboarding) and the material checks out does the onboarding conversation open: the service sends an intro and
 * Q1, the agent asks the rest. /stop, the idle timeout or a restart pause it with the point reached; /onboarding
 * resumes it in a new conversation. The agent ends it with onboarding_progress done; there's no summary to approve.
 */
export function createOnboarding(deps: {
  notebooks: Pick<Notebooks, 'byId' | 'current' | 'list' | 'bySlug' | 'requireCurrent' | 'setOnboarding' | 'materialProblem' | 'syncChapters'>;
  conversations: Pick<Conversations, 'openOnboarding' | 'onboardingEvent' | 'onboardingNotebook'>;
  core: Pick<Core, 'send' | 'say'>;
  telegram: Pick<TelegramApi, 'answerCallbackQuery' | 'editMessageText'>;
  chatId: number;
  log: Logger;
  now?: () => Date;
}) {
  const { notebooks, conversations, core, telegram, chatId, log, now = () => new Date() } = deps;
  const state = (nb: NotebookRow): Onboarding => (nb.onboarding ? currentNumbering(nb.onboarding) : NEW_ONBOARDING);
  /** Saves a change; a state still in the old numbering is saved in the new one with it, so it's never mapped twice */
  const save = (nb: NotebookRow, patch: Partial<Onboarding>) => {
    const legacy = nb.onboarding && nb.onboarding.questionSet !== 2 ? currentNumbering(nb.onboarding) : null;
    const full = legacy ? { questionSet: legacy.questionSet, lastQuestion: legacy.lastQuestion, legacyLastQuestion: legacy.legacyLastQuestion, ...patch } : patch;
    return notebooks.setOnboarding(nb.id, full);
  };

  /** Opens the onboarding conversation, records it, sends the opening messages and wakes the agent */
  async function open(nb: NotebookRow, phase: 'start' | 'resume') {
    const before = state(nb);
    const id = await conversations.openOnboarding(nb.id);
    const updated = (await save(nb, {
      stage: 'active',
      conversationIds: [...before.conversationIds, id],
      startedAt: before.startedAt ?? now().toISOString(),
      ...(phase === 'start' ? { lastQuestion: 1 } : {}),
    }))!;
    if (phase === 'start') {
      await core.say(introText(nb.title));
      await core.say(FIRST_QUESTION);
    } else {
      await core.say(resumeText(nb.title, state(updated)));
    }
    log.info({ notebookId: nb.id, conversationId: id, phase }, 'onboarding opened');
    await conversations.onboardingEvent(updated, phase, phase === 'start' ? FIRST_QUESTION : undefined);
  }

  /** Starts onboarding if the material is ready; otherwise says why not. Returns whether it started */
  async function startIfReady(nb: NotebookRow) {
    const current = await notebooks.current();
    if (current?.id !== nb.id) {
      await core.say(`${nb.title} isn't the current notebook. Switch with /notebook ${nb.slug}, then send /onboarding.`);
      return false;
    }
    const problem = await notebooks.materialProblem(nb);
    if (problem) {
      log.info({ notebookId: nb.id, problem }, 'onboarding material not ready');
      await core.say(notReadyText(nb, problem));
      return false;
    }
    await open(nb, 'start');
    return true;
  }

  /** Records that the material is processed: syncs chapters.json, checks the chapter files, stores the concepts */
  async function materialReady(slug: string | undefined, concepts: string[]) {
    const clean = [...new Set(concepts.map((c) => c.trim()).filter(Boolean))];
    if (clean.length < MIN_CONCEPTS || clean.length > MAX_CONCEPTS) throw new UserError(`Give ${MIN_CONCEPTS}–${MAX_CONCEPTS} distinct key concepts from different parts of the material.`);
    const synced = await notebooks.syncChapters(slug);
    const unsummarised = synced.chapters.filter((c) => !c.summary).map((c) => c.n);
    if (unsummarised.length) {
      throw new UserError(`chapters.json needs a summary for every chapter (main topics and ideas, at most ${MAX_SUMMARY} characters with spaces); missing for ${unsummarised.join(', ')}.`);
    }
    const material = { readyAt: now().toISOString(), concepts: clean };
    const problem = await notebooks.materialProblem({ ...synced, onboarding: { ...state(synced), material } });
    if (problem) throw new UserError(problem);
    const updated = (await save(synced, { material }))!;
    log.info({ notebookId: synced.id, chapters: synced.chapters.length, concepts: clean.length }, 'onboarding material ready');
    return updated;
  }

  return {
    /** /notebook new, after the confirmation: the material request with Yes and No */
    async materialRequest(nb: NotebookRow) {
      await core
        .send(materialPrompt(nb), {
          type: 'bot_message',
          buttons: [
            { text: 'Yes', callbackData: materialData(nb.id, 'yes') },
            { text: 'No', callbackData: materialData(nb.id, 'no') },
          ],
        })
        .catch((err) => log.error({ err, notebookId: nb.id }, 'material request not sent'));
    },

    /** A tap on Yes or No under the material request; repeated taps never start it twice */
    async handleCallback(u: CallbackUpdate) {
      const answer = (text?: string) => telegram.answerCallbackQuery(u.callbackQueryId, text).catch((err) => log.warn({ err }, 'answerCallbackQuery failed'));
      const tap = parseMaterialData(u.data);
      if (!tap || !u.messageId) return answer('This button no longer does anything.');
      const nb = await notebooks.byId(tap.notebookId);
      if (!nb) return answer('That notebook is gone.');
      if (state(nb).stage !== 'waiting_material') return answer('Already answered.');

      // Show the choice and drop the buttons; a Yes that finds the material not ready keeps them, to tap again later
      const settle = async (choice: string) => {
        const text = `${materialPrompt(nb)}\n\n${choice}`;
        await telegram.editMessageText(chatId, u.messageId!, text).catch((err) => log.warn({ err }, 'material request not edited'));
      };
      if (!tap.yes) {
        await answer('OK, later.');
        await settle(NOT_YET_CHOICE);
        log.info({ notebookId: nb.id }, 'material not ready yet (No)');
        return;
      }
      await answer('Checking the material…');
      if (await startIfReady(nb)) await settle(YES_CHOICE);
    },

    /** /onboarding: starts it once the material is ready, resumes it after a pause */
    async command() {
      const nb = await notebooks.requireCurrent();
      const o = state(nb);
      if (o.stage === 'done') return core.say(`The onboarding of ${nb.title} is already done.`);
      if (o.stage === 'waiting_material') return void (await startIfReady(nb));
      if (o.stage === 'active' && conversations.onboardingNotebook() === nb.id) {
        return core.say(`The onboarding of ${nb.title} is under way: just reply to the last question. /stop pauses it.`);
      }
      // paused, or active in a conversation a restart couldn't resume
      await open(nb, 'resume');
    },

    materialReady,

    /** onboarding_progress: the question the agent just asked, or done */
    async progress(slug: string | undefined, p: { question?: number; done?: boolean }) {
      const nb = slug ? await notebooks.bySlug(slug) : await notebooks.requireCurrent();
      if (!nb) throw new UserError(`No notebook called "${slug}".`);
      const o = state(nb);
      if (o.stage === 'waiting_material') throw new UserError(`The onboarding of ${nb.title} hasn't started.`);
      if (o.stage === 'done') throw new UserError(`The onboarding of ${nb.title} is already done.`);
      const updated = (await save(nb, p.done ? { stage: 'done', doneAt: now().toISOString() } : { lastQuestion: p.question! }))!;
      log.info({ notebookId: nb.id, ...p }, 'onboarding progress');
      return updated;
    },

    /** Conversation hooks: the payload field, pausing when the conversation ends, finding it after a restart */
    hooks: {
      async info(notebookId: number, phase: OnboardingField['phase']): Promise<OnboardingField | undefined> {
        const nb = await notebooks.byId(notebookId);
        if (!nb) return undefined;
        const o = state(nb);
        return { phase, stage: o.stage, question_count: QUESTION_COUNT, last_question: o.lastQuestion, key_concepts: o.material?.concepts ?? [], conversation_ids: o.conversationIds };
      },

      async ended(notebookId: number, reason: EndReason) {
        const nb = await notebooks.byId(notebookId);
        if (!nb || state(nb).stage !== 'active') return;
        const updated = (await save(nb, { stage: 'paused' }))!;
        log.info({ notebookId, reason, lastQuestion: state(updated).lastQuestion }, 'onboarding paused');
        // A new conversation replacing it says nothing; /stop and the idle timeout tell me how to come back
        if (reason !== 'new_conversation') await core.say(pausedText(nb.title, state(updated)));
      },

      async notebookFor(conversationId: string) {
        const all = await notebooks.list();
        return all.find((nb) => nb.onboarding?.stage === 'active' && nb.onboarding.conversationIds.at(-1) === conversationId)?.id ?? null;
      },
    },

    /** On startup, after conversations.resume(): an active onboarding whose conversation wasn't resumed is paused */
    async reconcile(openConversationId: string | null) {
      for (const nb of await notebooks.list()) {
        const o = nb.onboarding;
        if (o?.stage === 'active' && o.conversationIds.at(-1) !== openConversationId) {
          await save(nb, { stage: 'paused' });
          log.info({ notebookId: nb.id }, 'onboarding paused (its conversation ended while down)');
        }
      }
    },
  };
}

export type OnboardingService = ReturnType<typeof createOnboarding>;
