import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { loadTemplate, PLACEHOLDER, renderQuizPage, TEMPLATE_FILE, type QuizPageData } from '../src/quiz-page.ts';

// The real template lives in ang-skills (decision 55, build plan step 16); these checks run where that checkout is
const DIR = process.env.QUIZ_TEMPLATE_DIR || '/home/anggelomos/Projects/ang-skills/cornellius-quiz';
const present = fs.existsSync(path.join(DIR, TEMPLATE_FILE));

const data: QuizPageData = {
  quiz_id: 7,
  title: 'Pre-quiz · Capítulo 3',
  kind: 'pre',
  notebook: { slug: 'book', title: 'Book' },
  chapter: { n: 3, name: 'Storage' },
  questions: [{ id: 31, position: 1, question: 'What does </script> do?\u2028', field: 'q31' }],
  results: null,
};

test('the quiz template follows decision 55: one placeholder in the quiz-data script, a form, nothing external', { skip: !present && `no template at ${DIR}` }, async () => {
  const html = await loadTemplate(DIR);
  assert.equal(html.split(PLACEHOLDER).length, 2);
  assert.match(html, new RegExp(`<script type="application/json" id="quiz-data">${PLACEHOLDER.replace(/[{}]/g, '\\$&')}</script>`));
  // The answer view is one form whose fields are named from the data (q<item id>), submitted only by the page
  assert.match(html, /h\("form", \{ name: "quiz"/);
  assert.match(html, /name: q\.field/);
  assert.match(html, /requestSubmit\(\)/);
  assert.match(html, /artifact:submitted/);
  // The hub's sandbox has no network: no external scripts, styles, fonts or images
  assert.doesNotMatch(html, /<(script|link|img)[^>]+(src|href)=/i);
  assert.doesNotMatch(html, /https?:\/\//);
  // The results view and the states between
  for (const text of ['Respuestas enviadas', 'Para repasar', 'Resumen', 'Este quiz ya no acepta respuestas']) assert.ok(html.includes(text), text);
});

test('the rendered quiz template keeps the data inside its script tag', { skip: !present && `no template at ${DIR}` }, async () => {
  const page = renderQuizPage(await loadTemplate(DIR), data);
  const json = /<script type="application\/json" id="quiz-data">([\s\S]*?)<\/script>/.exec(page)![1]!;
  assert.deepEqual(JSON.parse(json), data);
  assert.ok(!json.includes('</script>') && !json.includes('\u2028'));
});
