import { createApp } from './src/backend/app.ts';
import { getConfig } from './src/backend/config/env.ts';
import { closePool } from './src/backend/db/pool.ts';

const config = getConfig();
const app = createApp();

const server = app.listen(config.port, '0.0.0.0', () => {
  console.log(`[AgriTrack Central Backend] Listening on http://0.0.0.0:${config.port}`);
});

async function shutdown(signal: string): Promise<void> {
  console.log(`[AgriTrack Central Backend] Received ${signal}, shutting down gracefully...`);
  server.close(async () => {
    await closePool();
    process.exit(0);
  });
}

process.on('SIGTERM', () => {
  void shutdown('SIGTERM');
});
process.on('SIGINT', () => {
  void shutdown('SIGINT');
});
