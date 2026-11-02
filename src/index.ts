import { loadConfig } from './config.ts';
import { createApp } from './app.ts';
import { logger as log } from './log.ts';

const config = loadConfig();
const server = createApp().listen(config.port, config.host, () => {
  log.info({ host: config.host, port: config.port }, 'cornellius listening');
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    log.info({ signal }, 'shutting down');
    server.close(() => process.exit(0));
  });
}
