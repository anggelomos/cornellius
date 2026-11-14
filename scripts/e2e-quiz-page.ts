/**
 * End-to-end check of the quiz page (build plan step 16) against the live artifact-hub, with the service's own code:
 * renders the bundled template (templates/quiz.html) with a labelled test quiz, publishes it, pairs a throwaway headless
 * Chromium with the hub, answers on a phone-sized screen (draft restore, the blank-answer warning, submit), reads the
 * response like the quiz waiter does, marks it done, puts graded results on the same page like grading does, checks
 * the results view, and deletes the test artifact. Sends nothing on Telegram and wakes no agent.
 *
 * The throwaway browser's profile is deleted at the end, so its pairing cookie is gone; the hub keeps an unusable
 * hash of it in devices.json.
 *
 * Usage: node --env-file=.env scripts/e2e-quiz-page.ts [screenshot dir]
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHubClient } from '../src/hub.ts';
import { loadTemplate, renderQuizPage, TEMPLATE_DIR, type QuizPageData } from '../src/quiz-page.ts';
import { responseValues } from '../src/quiz-waiter.ts';

const SHOTS = process.argv[2];
const PUBLIC = 'http://127.0.0.1:7172';
const PORT = 9350;
const hub = createHubClient(process.env.ARTIFACT_HUB_URL);
const results: string[] = [];
let failed = 0;
const ok = (name: string, cond: unknown, info = '') => {
  if (!cond) failed++;
  const line = `${cond ? 'PASS' : 'FAIL'} ${name}${info ? ` — ${info}` : ''}`;
  results.push(line);
  console.log(line);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const quiz: QuizPageData = {
  quiz_id: 0,
  title: 'Pre-quiz · Capítulo 1',
  kind: 'pre',
  notebook: { slug: 'e2e-check', title: 'Comprobación automática (prueba)' },
  chapter: { n: 1, name: 'Prueba de la página del quiz' },
  questions: [1, 2, 3].map((i) => ({ id: 990000 + i, position: i, question: `Pregunta de prueba ${i}: ¿qué es </script> en HTML?`, field: `q${990000 + i}` })),
  results: null,
};

const template = await loadTemplate(TEMPLATE_DIR);
const created = await hub.create({ title: 'Cornellius e2e check (test, deleted after)', project: 'cornellius-e2e', type: 'quiz', html: renderQuizPage(template, quiz), data: quiz });
ok('publish: the hub takes the rendered page', created.id && created.status === 'awaiting', created.status);

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cornellius-e2e-'));
const chrome = spawn('chromium', ['--headless=new', `--remote-debugging-port=${PORT}`, '--no-first-run', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
try {
  await sleep(1500);
  // The blank tab this script opened (a fresh profile can also open an extension's welcome page)
  const pages = ((await (await fetch(`http://127.0.0.1:${PORT}/json`)).json()) as { type: string; url: string; webSocketDebuggerUrl: string }[]).filter((t) => t.type === 'page');
  const target = pages.find((t) => t.url === 'about:blank') ?? pages[0]!;
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r));
  let id = 0;
  const pending = new Map<number, (d: any) => void>();
  const errors: string[] = [];
  // The artifact runs in a sandboxed frame, which Chromium puts in its own process: auto-attach hands us a session for it
  let frameSession: string | null = null;
  ws.addEventListener('message', (m) => {
    const d = JSON.parse(String(m.data));
    if (d.id && pending.has(d.id)) pending.get(d.id)!(d), pending.delete(d.id);
    if (d.method === 'Target.attachedToTarget' && d.params.targetInfo.type === 'iframe') frameSession = d.params.sessionId;
    if (d.method === 'Target.detachedFromTarget' && d.params.sessionId === frameSession) frameSession = null;
    if (d.method === 'Runtime.exceptionThrown') errors.push(d.params.exceptionDetails.exception?.description ?? d.params.exceptionDetails.text);
  });
  // A call into a frame that's reloading can go unanswered, so every call gives up after 5 s (and the caller retries)
  const send = (method: string, params = {}, { sessionId, ms = 5000 }: { sessionId?: string; ms?: number } = {}) =>
    new Promise<any>((r) => {
      const i = ++id;
      const timer = setTimeout(() => (pending.delete(i), r({ result: {} })), ms);
      pending.set(i, (d) => (clearTimeout(timer), r(d)));
      ws.send(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  await send('Runtime.enable');
  await send('Page.enable');
  await send('Emulation.setFocusEmulationEnabled', { enabled: true });
  await send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
  await send('Emulation.setDeviceMetricsOverride', { width: 412, height: 915, deviceScaleFactor: 2.6, mobile: true });
  const go = async (url: string) => { await send('Page.navigate', { url }); await sleep(1500); };
  const top = async (expr: string) => (await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })).result?.result?.value;
  /** Evaluates inside the artifact's sandboxed frame (its own session, replaced whenever the frame reloads) */
  const frame = async (expr: string) => {
    if (!frameSession) return undefined;
    const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, { sessionId: frameSession });
    if (r.result?.exceptionDetails) errors.push(r.result.exceptionDetails.exception?.description ?? r.result.exceptionDetails.text);
    return r.result?.result?.value;
  };
  const until = async (expr: string, ms = 8000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await frame(expr)) return true; await sleep(200); } return false; };
  const shot = async (name: string) => { if (!SHOTS) return; const s = await send('Page.captureScreenshot', { format: 'png' }, { ms: 20000 }); if (!s.result?.data) return; fs.writeFileSync(path.join(SHOTS, `${name}.png`), Buffer.from(s.result.data, 'base64')); };
  const type = (field: string, text: string) => frame(`(() => { const t = document.querySelector('[name=${field}]'); t.value = ${JSON.stringify(text)}; t.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);

  // Pair the throwaway browser
  const { code } = await hub.pairCode();
  await go(`${PUBLIC}/pair?next=/a/${created.id}/`);
  await top(`(() => { const i = document.querySelector('input[name=code]'); i.value = ${JSON.stringify(code)}; i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  await sleep(2500);
  ok('pairing: the test browser gets in', String(await top('location.pathname')).startsWith(`/a/${created.id}`));

  // The answer view
  ok('open: the page renders in the hub frame with one row per question', await until(`document.querySelectorAll('#quiz-form textarea').length === 3`));
  ok('open: fields named q<item id>, in the one form', await frame(`[...document.querySelectorAll('#quiz-form textarea')].map((t) => t.name).join() === 'q990001,q990002,q990003'`));
  ok('open: header shows kind, chapter and notebook', await frame(`document.body.textContent.includes('Pre-quiz · Capítulo 1') && document.querySelector('h1').textContent === 'Prueba de la página del quiz' && document.body.textContent.includes('Comprobación automática (prueba) · 3 preguntas')`));
  ok('open: a question containing </script> renders as text', await frame(`document.querySelector('label.q').textContent.includes('</script>')`));
  ok('open: the SDK is there (on the hub)', await frame(`document.querySelector('.dock .count').textContent === '0/3 respondidas'`));
  await shot('e2e-answer');

  // Drafts survive a reload (artifact.js keeps them on the hub)
  await type('q990001', 'Una etiqueta que cierra\nun bloque de script.');
  await sleep(1200);
  await go(`${PUBLIC}/a/${created.id}/`);
  ok('drafts: a reload brings the typed answer back and counts it', await until(`document.querySelector('[name=q990001]')?.value === 'Una etiqueta que cierra\\nun bloque de script.' && document.querySelector('.dock .count').textContent === '1/3 respondidas'`));

  // Blank answers: one warning, then the second press sends
  await type('q990002', 'Cierra el script aunque esté dentro de un string.');
  await frame(`document.getElementById('send').click()`);
  ok('send: a blank answer asks first and sends nothing yet', (await until(`document.querySelector('.warn')?.textContent === '1 sin responder. Se enviarán vacías.' && document.getElementById('send').textContent === 'Enviar igualmente'`)) && (await hub.get(created.id)).status === 'awaiting');
  await frame(`document.getElementById('send').click()`);
  ok('send: the page shows "Respuestas enviadas"', await until(`document.querySelector('.sent h2')?.textContent === 'Respuestas enviadas'`));
  await shot('e2e-sent');

  // The agent side: what the quiz waiter reads
  const after = await hub.wait(created.id, 10);
  const values = responseValues(after.response?.value);
  ok('submit: the hub has a response (responded)', after.status === 'responded', after.status);
  ok('submit: the response is {form, values} with every q<item id>', (after.response?.value as { form?: string })?.form === 'quiz' && values.q990001 === 'Una etiqueta que cierra\nun bloque de script.' && values.q990002 === 'Cierra el script aunque esté dentro de un string.' && values.q990003 === '', JSON.stringify(values).slice(0, 160));

  // The waiter marks it done: the page stays on "sent", read-only
  await hub.update(created.id, { status: 'done' });
  await go(`${PUBLIC}/a/${created.id}/`);
  ok('done: reopening shows "sent", no form', await until(`document.querySelector('.sent h2')?.textContent === 'Respuestas enviadas' && !document.querySelector('#quiz-form')`));

  // Grading puts the results on the same page; the open frame reloads by itself
  await go(`${PUBLIC}/a/${created.id}/`);
  const graded: QuizPageData = {
    ...quiz,
    results: {
      score: 0.5,
      summary: 'Resumen de prueba: entiendes la idea; repasa el escape de < en JSON.',
      items: [
        { id: 990001, position: 1, question: quiz.questions[0]!.question, answer: String(values.q990001), verdict: 'correct', feedback: 'Correcto.' },
        { id: 990002, position: 2, question: quiz.questions[1]!.question, answer: String(values.q990002), verdict: 'partial', feedback: 'Casi: falta el porqué.' },
        { id: 990003, position: 3, question: quiz.questions[2]!.question, answer: '', verdict: 'wrong', feedback: 'Sin respuesta.' },
      ],
    },
  };
  const patched = await hub.update(created.id, { html: renderQuizPage(template, graded), data: graded });
  ok('grade: a PATCH with the results keeps the artifact done', patched.status === 'done', patched.status);
  ok('results: the open page reloads into the results view', await until(`document.querySelector('.score b')?.textContent === '50%'`, 10000));
  ok('results: points, legend, summary and a verdict per answer', await frame(`document.querySelector('.score span').textContent === '1.5 de 3 puntos' && document.querySelector('.legend').textContent.includes('1 correcta') && document.body.textContent.includes('Resumen de prueba') && [...document.querySelectorAll('.verdict')].map((v) => v.className).join() === 'verdict correct,verdict partial,verdict wrong'`));
  await frame(`[...document.querySelectorAll('.filter button')][1].click()`);
  ok('results: "Para repasar" hides the correct answer', await until(`document.querySelectorAll('.list .row').length === 2`));
  ok('layout: no horizontal scroll at 412px', await frame(`document.documentElement.scrollWidth <= innerWidth`));
  await shot('e2e-results');
  ok('no JS errors on the page', errors.length === 0, errors.join(' | '));
  ws.close();
} finally {
  chrome.kill();
  await sleep(300);
  fs.rmSync(profile, { recursive: true, force: true });
  await hub.remove(created.id).then(() => console.log('cleanup: test artifact deleted'), (err) => console.log(`cleanup FAILED: ${err.message}`));
}
process.exit(failed ? 1 : 0);
