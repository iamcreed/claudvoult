import { createRuntime } from './bootstrap';
import { config } from './config/env';

async function main() {
  const runtime = await createRuntime({ seedDefaults: false });
  runtime.worker.start();
  console.log(
    `[CloudVault Worker] Started (db=${config.dbMode}, storage=${config.storageDriver}, queue=${config.queueDriver}, poll=${config.worker.pollIntervalMs}ms)`
  );

  const graceful = async () => {
    console.log('[CloudVault Worker] Shutting down...');
    await runtime.shutdown();
    process.exit(0);
  };

  process.on('SIGINT', graceful);
  process.on('SIGTERM', graceful);
}

main().catch((err) => {
  console.error('Fatal worker startup error:', err);
  process.exit(1);
});
