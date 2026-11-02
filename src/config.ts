export type Config = ReturnType<typeof loadConfig>;

/** Reads the service's settings from the environment. Later steps add their variables here as they use them. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  return {
    // Loopback only: the Cloudflare tunnel runs with host networking and reaches the service there
    host: env.HOST ?? '127.0.0.1',
    port: Number(env.PORT ?? 8788),
    // Mounted at the same absolute path inside the container, so paths mean the same on both sides
    studyDir: env.STUDY_DIR ?? '/home/anggelomos/study',
  };
}
