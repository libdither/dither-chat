import { reportError } from './errors.ts';
import { parseHubConfig } from './runtime/config.ts';
import { createHub } from './runtime/create-hub.ts';

// Everything the hub writes is its user's alone: the database holds every message.
process.umask(0o077);
// One stray throw must not take the hub down. systemd would restart it, but every client would then start over with a
// full download, and what was queued would wait for the next start. Log it and carry on.
// Both also go to traces/errors.ndjson (errors.ts) once it is open, below.
process.on('uncaughtException', (e) => {
  console.error('uncaught exception (the hub keeps running)', e);
  reportError({ source: 'uncaught', where: 'process', error: e });
});
process.on('unhandledRejection', (e) => {
  console.error('unhandled rejection (the hub keeps running)', e);
  reportError({ source: 'rejection', where: 'process', error: e });
});

try {
  const hub = await createHub(parseHubConfig());
  const shutdown = async () => {
    await hub.stop({ exiting: true });
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
} catch (error) {
  console.error(error);
  process.exit(1);
}
