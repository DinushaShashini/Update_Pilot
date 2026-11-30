import { app } from './app.js';
import { env } from './config/env.js';
import { startLocalHostWorker, stopLocalHostWorker } from './localAgent/worker.js';

const server = app.listen(env.PORT, () => {
  console.log(`🚀 UpdatePilot backend listening on http://localhost:${env.PORT}`);
  console.log(`🌐 Allowed CORS origin: ${env.FRONTEND_ORIGIN}`);
  void startLocalHostWorker();
});

server.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EADDRINUSE') {
    console.error(
      `❌ Port ${env.PORT} is already in use. Another backend instance is already running on http://localhost:${env.PORT}.`
    );
    process.exit(1);
  }
  throw err;
});

function shutdown(signal: string) {
  console.log(`${signal} received: closing HTTP server`);
  stopLocalHostWorker();
  server.close(() => {
    console.log('HTTP server closed');
    process.exit(0);
  });
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
