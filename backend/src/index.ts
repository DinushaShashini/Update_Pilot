import { app } from './app.js';
import { env } from './config/env.js';
import { startLocalHostWorker } from './localAgent/worker.js';

const server = app.listen(env.PORT, () => {
  console.log(`🚀 UpdatePilot backend listening on http://localhost:${env.PORT}`);
  console.log(`🌐 Allowed CORS origin: ${env.FRONTEND_ORIGIN}`);
  void startLocalHostWorker();
});

process.on('SIGTERM', () => {
  console.log('SIGTERM signal received: closing HTTP server');
  server.close(() => {
    console.log('HTTP server closed');
  });
});
