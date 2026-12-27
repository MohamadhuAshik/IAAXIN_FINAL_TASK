/**
 * Container supervisor for Option 1 (Temporal Server + GST Temporal Worker in one container).
 *
 * 1. Spawns `temporal server start-dev` on 127.0.0.1:7233 (and binds Web UI to $PORT on Render Web Service).
 * 2. Waits until gRPC port 7233 accepts TCP connections.
 * 3. Starts `temporal/start-worker.js` against 127.0.0.1:7233.
 */
import { spawn } from 'node:child_process';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const workerScript = path.join(__dirname, 'start-worker.js');

const TEMPORAL_PORT = Number(process.env.TEMPORAL_PORT || 7233);
const TEMPORAL_UI_PORT = Number(process.env.PORT || process.env.TEMPORAL_UI_PORT || 8233);
const TEMPORAL_ADDRESS = process.env.TEMPORAL_ADDRESS || `127.0.0.1:${TEMPORAL_PORT}`;
const IS_LOCAL_TEMPORAL = /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(TEMPORAL_ADDRESS);

function waitForPort(host, port, timeoutMs = 30_000) {
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const sock = net.connect({ host, port });
      sock.once('connect', () => {
        sock.destroy();
        resolve();
      });
      sock.once('error', () => {
        sock.destroy();
        if (Date.now() - startedAt >= timeoutMs) {
          reject(new Error(`Timed out waiting for Temporal on ${host}:${port}`));
          return;
        }
        setTimeout(attempt, 350);
      });
    };
    attempt();
  });
}

let temporalProc = null;
let workerProc = null;
let shuttingDown = false;

function shutdown(signal = 'SIGTERM', code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  if (workerProc && !workerProc.killed) workerProc.kill(signal);
  if (temporalProc && !temporalProc.killed) temporalProc.kill(signal);
  setTimeout(() => process.exit(code), 300).unref();
}

process.on('SIGINT', () => shutdown('SIGINT', 0));
process.on('SIGTERM', () => shutdown('SIGTERM', 0));

async function main() {
  if (IS_LOCAL_TEMPORAL) {
    const args = [
      'server',
      'start-dev',
      '--ip', '127.0.0.1',
      '--port', String(TEMPORAL_PORT),
      '--ui-ip', '0.0.0.0',
      '--ui-port', String(TEMPORAL_UI_PORT),
    ];
    if (process.env.TEMPORAL_DB_PATH) {
      args.push('--db-filename', process.env.TEMPORAL_DB_PATH);
    }

    console.log(`[Docker Supervisor] Starting temporal ${args.join(' ')}`);
    temporalProc = spawn('temporal', args, { stdio: 'inherit' });
    temporalProc.on('exit', (code, signal) => {
      if (!shuttingDown) {
        console.error(`[Docker Supervisor] Temporal server exited (code=${code}, signal=${signal})`);
        shutdown('SIGTERM', code || 1);
      }
    });

    await waitForPort('127.0.0.1', TEMPORAL_PORT);
    console.log(`[Docker Supervisor] Temporal gRPC ready on 127.0.0.1:${TEMPORAL_PORT} (UI on :${TEMPORAL_UI_PORT})`);
  } else {
    console.log(`[Docker Supervisor] Using external TEMPORAL_ADDRESS=${TEMPORAL_ADDRESS}`);
  }

  workerProc = spawn(process.execPath, [workerScript], {
    stdio: 'inherit',
    env: {
      ...process.env,
      TEMPORAL_ADDRESS,
    },
  });

  workerProc.on('exit', (code, signal) => {
    if (!shuttingDown) {
      console.error(`[Docker Supervisor] Temporal worker exited (code=${code}, signal=${signal})`);
      shutdown('SIGTERM', code || 1);
    }
  });
}

main().catch((err) => {
  console.error('[Docker Supervisor] Fatal:', err.message);
  shutdown('SIGTERM', 1);
});
