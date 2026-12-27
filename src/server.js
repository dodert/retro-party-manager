import { createApp } from './app.js';
import { loadConfig } from './config.js';

let config;
try {
  config = loadConfig();
} catch (err) {
  console.error(`Invalid configuration: ${err.message}`);
  process.exit(1);
}

const { app, db } = createApp(config);
const server = app.listen(config.port, (err) => {
  if (err) throw err;
  console.log(`Retro Party Manager listening on port ${config.port}`);
});

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, () => {
    server.close(() => {
      db.close();
      process.exit(0);
    });
    server.closeIdleConnections();
  });
}
