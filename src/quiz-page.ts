import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { UserError } from './notebooks.ts';

/**
 * What the quiz page gets (decision 55). The same JSON goes into the page (the {{quiz_json}} placeholder) and into
 * the artifact's data. `results` is null until the quiz is graded; then the page shows its results view.
 */
export type QuizPageData = {
  quiz_id: number;
  title: string;
  kind: 'pre' | 'post';
  notebook: { slug: string; title: string };
  chapter: { n: number; name: string };
  /** One form field per question, named `field` (q<item id>) */
  questions: { id: number; position: number; question: string; field: string }[];
  results: null | {
    score: number;
    summary: string;
    items: { id: number; position: number; question: string; answer: string; verdict: 'correct' | 'partial' | 'wrong'; feedback: string }[];
  };
};

export const TEMPLATE_FILE = 'quiz.html';
/** The template ships with the service: templates/quiz.html in this repo, /app/templates in the image (decision 55) */
export const TEMPLATE_DIR = fileURLToPath(new URL('../templates/', import.meta.url));
export const PLACEHOLDER = '{{quiz_json}}';

/** Reads the quiz page template (TEMPLATE_DIR in production, a test folder in tests) on every render */
export async function loadTemplate(dir: string | undefined) {
  if (!dir) throw new UserError('The quiz page template is not set up.');
  const file = path.join(dir, TEMPLATE_FILE);
  const html = await fs.readFile(file, 'utf8').catch(() => {
    throw new UserError(`The quiz page template is missing: ${file}.`);
  });
  if (html.split(PLACEHOLDER).length !== 2) throw new UserError(`${file} must contain ${PLACEHOLDER} exactly once.`);
  return html;
}

/** The page with the data in place; `<` is escaped so the JSON can't close the script tag it sits in */
export function renderQuizPage(template: string, data: QuizPageData) {
  // U+2028 and U+2029 are escaped too: older parsers treat them as line ends inside a script
  const json = JSON.stringify(data).replace(/</g, '\\u003c').replace(/[\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16)}`);
  return template.replace(PLACEHOLDER, () => json);
}
