import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const WORKDIR = process.cwd();
const require = createRequire(path.join(WORKDIR, 'package.json'));
const { build: viteBuild } = await import(pathToFileURL(require.resolve('vite')).href);
const jitiFactory = require('jiti');

const DATA_ROOT = path.join(WORKDIR, '.emulator-data');
const PID_FILE = path.join(DATA_ROOT, '.preview.pid');
const DIST_DIR = path.join(WORKDIR, '.preview-dist');

const PROJECT_ID = process.env.FIREBASE_PROJECT_ID || process.env.GCLOUD_PROJECT || 'attendancemsir';
const BUCKET_NAME = `${PROJECT_ID}.firebasestorage.app`;
const PORT = Number(process.env.PREVIEW_PORT || 4200);

const AUTH_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST || '127.0.0.1:29099';
const FIRESTORE_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:28080';
const STORAGE_HOST = process.env.FIREBASE_STORAGE_EMULATOR_HOST || '127.0.0.1:29199';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function checkTcpPort(hostPort) {
  const [host, portStr] = hostPort.split(':');
  const port = Number(portStr);
  return new Promise((resolve) => {
    const sock = net.createConnection({ host: host || '127.0.0.1', port }, () => {
      sock.destroy();
      resolve(true);
    });
    sock.on('error', () => {
      sock.destroy();
      resolve(false);
    });
    sock.setTimeout(1500, () => {
      sock.destroy();
      resolve(false);
    });
  });
}

async function ensureEmulatorRunning() {
  const [authUp, fsUp, stUp] = await Promise.all([
    checkTcpPort(AUTH_HOST),
    checkTcpPort(FIRESTORE_HOST),
    checkTcpPort(STORAGE_HOST),
  ]);
  if (!authUp || !fsUp || !stUp) {
    console.error(
      `[preview-server] Firebase Emulator is NOT running on ${FIRESTORE_HOST} / ${AUTH_HOST} / ${STORAGE_HOST}.`
    );
    console.error('[preview-server] Start the persistent emulator first with: npm run emulator:start');
    process.exit(1);
  }
}

async function main() {
  await ensureEmulatorRunning();

  fs.mkdirSync(DATA_ROOT, { recursive: true });
  fs.rmSync(DIST_DIR, { recursive: true, force: true });

  process.env.FIREBASE_PROJECT_ID = PROJECT_ID;
  process.env.FIREBASE_AUTH_EMULATOR_HOST = AUTH_HOST;
  process.env.FIRESTORE_EMULATOR_HOST = FIRESTORE_HOST;
  process.env.FIREBASE_STORAGE_EMULATOR_HOST = STORAGE_HOST;

  process.env.VITE_USE_FIREBASE_EMULATORS = 'true';
  process.env.VITE_FIREBASE_API_KEY = 'emulator-api-key';
  process.env.VITE_FIREBASE_PROJECT_ID = PROJECT_ID;
  process.env.VITE_FIREBASE_AUTH_DOMAIN = `${PROJECT_ID}.firebaseapp.com`;
  process.env.VITE_FIREBASE_STORAGE_BUCKET = BUCKET_NAME;
  process.env.VITE_FIREBASE_MESSAGING_SENDER_ID = '491558078957';
  process.env.VITE_FIREBASE_APP_ID = '1:491558078957:web:emulator';
  process.env.VITE_FIREBASE_AUTH_EMULATOR_HOST = AUTH_HOST;
  process.env.VITE_FIRESTORE_EMULATOR_HOST = FIRESTORE_HOST;
  process.env.VITE_FIREBASE_STORAGE_EMULATOR_HOST = STORAGE_HOST;

  console.log('[preview-server] Building frontend bundle (emulator mode, independent of emulator)...');
  await viteBuild({
    root: WORKDIR,
    logLevel: 'silent',
    build: { outDir: DIST_DIR, emptyOutDir: true },
  });

  const jiti = jitiFactory(import.meta.url, { interopDefault: true });
  const unwrap = (m) => (m && typeof m === 'object' && 'default' in m ? m.default : m);
  const apiHandlers = {
    '/api/auth/login': unwrap(jiti(path.join(WORKDIR, 'api/auth/login.ts'))),
    '/api/public/branding': unwrap(jiti(path.join(WORKDIR, 'api/auth/login.ts'))),
    '/api/auth/account': unwrap(jiti(path.join(WORKDIR, 'api/auth/account.ts'))),
    '/api/auth/change-password': unwrap(jiti(path.join(WORKDIR, 'api/auth/_changePassword.ts'))),
    '/api/profile/update': unwrap(jiti(path.join(WORKDIR, 'api/auth/_profileUpdate.ts'))),
    '/api/saas': unwrap(jiti(path.join(WORKDIR, 'api/saas/index.ts'))),
    '/api/admin/employees': unwrap(jiti(path.join(WORKDIR, 'api/admin/employees.ts'))),
    '/api/admin/settings': unwrap(jiti(path.join(WORKDIR, 'api/admin/settings.ts'))),
    '/api/attendance/punch': unwrap(jiti(path.join(WORKDIR, 'api/attendance/punch.ts'))),
    '/api/attendance/comp-off': unwrap(jiti(path.join(WORKDIR, 'api/attendance/comp-off.ts'))),
    '/api/approvals/action': unwrap(jiti(path.join(WORKDIR, 'api/approvals/action.ts'))),
    '/api/claims/submit': unwrap(jiti(path.join(WORKDIR, 'api/claims/submit.ts'))),
    '/api/claims/review': unwrap(jiti(path.join(WORKDIR, 'api/claims/review.ts'))),
    '/api/claims/advances': unwrap(jiti(path.join(WORKDIR, 'api/claims/advances.ts'))),
    '/api/claims/payments': unwrap(jiti(path.join(WORKDIR, 'api/claims/_payments.ts'))),
    '/api/claims/site-allowance': unwrap(jiti(path.join(WORKDIR, 'api/claims/_siteAllowance.ts'))),
    '/api/claims/settings': unwrap(jiti(path.join(WORKDIR, 'api/claims/_settings.ts'))),
  };

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', `http://localhost:${PORT}`);
    if (reqUrl.pathname.startsWith('/api/')) {
      const handler = apiHandlers[reqUrl.pathname];
      if (!handler) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'API route not found' }));
        return;
      }
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = {};
      if (raw) {
        try {
          body = JSON.parse(raw);
        } catch {
          body = {};
        }
      }
      const query = Object.fromEntries(reqUrl.searchParams.entries());
      const mockReq = {
        method: req.method,
        url: req.url,
        headers: req.headers,
        body,
        query,
        socket: req.socket,
      };
      let statusCode = 200;
      const outHeaders = {};
      const mockRes = {
        status(code) {
          statusCode = code;
          return this;
        },
        setHeader(k, v) {
          outHeaders[k] = v;
        },
        json(payload) {
          res.writeHead(statusCode, { 'Content-Type': 'application/json', ...outHeaders });
          res.end(JSON.stringify(payload));
          return this;
        },
        send(payload) {
          res.writeHead(statusCode, outHeaders);
          res.end(typeof payload === 'string' || Buffer.isBuffer(payload) ? payload : JSON.stringify(payload));
          return this;
        },
        end(payload) {
          res.writeHead(statusCode, outHeaders);
          res.end(payload);
          return this;
        },
      };
      try {
        await handler(mockReq, mockRes);
      } catch (err) {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err?.message || 'Internal error' }));
        }
      }
      return;
    }

    const safeRel = path.normalize(reqUrl.pathname).replace(/^(\.\.[\/\\])+/, '');
    let filePath = path.join(DIST_DIR, safeRel === '/' ? 'index.html' : safeRel);
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      filePath = path.join(DIST_DIR, 'index.html');
    }
    const ext = path.extname(filePath);
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
    fs.createReadStream(filePath).pipe(res);
  });

  server.listen(PORT, '127.0.0.1', () => {
    fs.writeFileSync(PID_FILE, String(process.pid), 'utf8');
    console.log(`[preview-server] Ready at http://localhost:${PORT}/ (connected to emulator ${FIRESTORE_HOST})`);
  });

  const cleanup = () => {
    try {
      if (fs.existsSync(PID_FILE) && fs.readFileSync(PID_FILE, 'utf8').trim() === String(process.pid)) {
        fs.unlinkSync(PID_FILE);
      }
    } catch {}
    server.close(() => process.exit(0));
  };

  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);
}

main().catch((err) => {
  console.error('[preview-server] Failed:', err);
  process.exit(1);
});
