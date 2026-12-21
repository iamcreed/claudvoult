import { createApp } from './app';
import { createRuntime } from './bootstrap';
import { config } from './config/env';

async function main() {
  const runtime = await createRuntime();
  // In single-container/dev mode, run background worker inline unless DISABLE_INLINE_WORKER=true
  if (process.env.DISABLE_INLINE_WORKER !== 'true') {
    runtime.worker.start();
  }

  const app = createApp(runtime);
  const server = app.listen(config.port, () => {
    console.log(
      `[CloudVault API] Listening on http://localhost:${config.port} (db=${config.dbMode}, storage=${config.storageDriver}, queue=${config.queueDriver})`
    );
  });

  const graceful = async () => {
    console.log('[CloudVault API] Shutting down...');
    server.close();
    await runtime.shutdown();
    process.exit(0);
  };

  process.on('SIGINT', graceful);
  process.on('SIGTERM', graceful);
}

main().catch((err) => {
  console.error('Fatal API startup error:', err);
  process.exit(1);
});
