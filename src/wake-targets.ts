/**
 * Per-notebook bot routing (decision 75): each course can have its own Cornellius sub-bot, a Grok bot with its own
 * webhook routine. NOTEBOOK_BOTS maps notebook slugs to those routines; every other wake goes to the default
 * WEBHOOK_URL / WEBHOOK_KEY. Keys are never logged and never appear in error messages.
 */

export type WakeTarget = {
  /** The notebook slug this target belongs to, or "default"; safe to log */
  name: string;
  url: string | undefined;
  key: string | undefined;
};

export type NotebookBots = Map<string, { url: string; key: string }>;

/** The shape slugify gives: lower-case letters and digits in hyphen-separated groups */
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * Reads NOTEBOOK_BOTS = {"<slug>": {"url": "https://…", "key": "…"}, …}. Empty or unset means no sub-bots. Throws on
 * anything else that isn't exactly that shape: invalid JSON, a repeated or malformed slug, a bad URL, an empty key,
 * or any other field. Messages name the slug and field only, never a value.
 */
export function parseNotebookBots(raw: string | undefined): NotebookBots {
  const bots: NotebookBots = new Map();
  if (!raw?.trim()) return bots;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // JSON.parse's own message can quote the input (and so a key)
    throw new Error('NOTEBOOK_BOTS is not valid JSON; expected {"<notebook-slug>": {"url": "https://…", "key": "…"}}');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('NOTEBOOK_BOTS must be a JSON object keyed by notebook slug');

  // JSON.parse keeps only the last of repeated keys; the top-level keys are the ones followed by an object
  const seen = new Set<string>();
  for (const m of raw.matchAll(/"((?:[^"\\]|\\.)*)"\s*:\s*\{/g)) {
    if (seen.has(m[1]!)) throw new Error(`NOTEBOOK_BOTS lists notebook "${m[1]}" more than once`);
    seen.add(m[1]!);
  }

  for (const [slug, value] of Object.entries(parsed)) {
    if (!SLUG.test(slug)) throw new Error(`NOTEBOOK_BOTS: "${slug}" isn't a notebook slug (lower-case letters, digits and single hyphens)`);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`NOTEBOOK_BOTS.${slug} must be an object with url and key`);
    const extra = Object.keys(value).filter((k) => k !== 'url' && k !== 'key');
    if (extra.length) throw new Error(`NOTEBOOK_BOTS.${slug} has unknown fields (${extra.join(', ')}); only url and key`);
    const { url, key } = value as { url?: unknown; key?: unknown };
    if (typeof url !== 'string' || !isWebUrl(url)) throw new Error(`NOTEBOOK_BOTS.${slug}.url must be an http(s) URL`);
    if (typeof key !== 'string' || !key.trim()) throw new Error(`NOTEBOOK_BOTS.${slug}.key must be a non-empty string`);
    bots.set(slug, { url, key: key.trim() });
  }
  return bots;
}

function isWebUrl(s: string) {
  try {
    const u = new URL(s);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

/** The one place a wake's destination is decided */
export function createWakeTargets(opts: { url: string | undefined; key: string | undefined; bots?: NotebookBots }) {
  const fallback: WakeTarget = { name: 'default', url: opts.url, key: opts.key };
  const bots = opts.bots ?? new Map();
  return {
    /** The notebook's sub-bot when it has one; otherwise (no notebook, or an unmapped one) the default webhook */
    resolveWakeTarget(notebookSlug: string | null | undefined): WakeTarget {
      const bot = notebookSlug ? bots.get(notebookSlug) : undefined;
      return bot ? { name: notebookSlug!, url: bot.url, key: bot.key } : fallback;
    },
    /** The mapped slugs, for the startup log */
    slugs: () => [...bots.keys()].sort(),
  };
}

export type WakeTargets = ReturnType<typeof createWakeTargets>;
