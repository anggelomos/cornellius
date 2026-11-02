export type Config = ReturnType<typeof loadConfig>;

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`Missing env var ${name}`);
  return value;
}

/** Reads the service's settings from the environment. Later steps add their variables here as they use them. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  return {
    // Loopback only: the Cloudflare tunnel runs with host networking and reaches the service there
    host: env.HOST ?? '127.0.0.1',
    port: Number(env.PORT ?? 8788),
    // Mounted at the same absolute path inside the container, so paths mean the same on both sides
    studyDir: env.STUDY_DIR ?? '/home/anggelomos/study',
    // Role cornellius on 127.0.0.1:5433 (host networking); written by scripts/bootstrap-db.sh
    databaseUrl: required(env, 'DATABASE_URL'),
  };
}
