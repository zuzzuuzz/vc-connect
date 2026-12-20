import http from 'node:http';
import path from 'node:path';
import { Buffer } from 'node:buffer';
import { DurableObject } from 'cloudflare:workers';
import { httpServerHandler } from 'cloudflare:node';
import { createDatabase, createDoSqliteAdapter, D1_SYNC_TABLES } from './db.js';
import {
  createApp,
  DANGEROUS_EXTS,
  ALLOWED_UPLOAD_EXTS,
  sanitizeFileName,
  validateMagicBytesBuffer
} from './server.js';

const CSP_HEADER = "default-src 'self'; base-uri 'self'; form-action 'self'; object-src 'none'; frame-ancestors 'self'; script-src 'self' https://cdnjs.cloudflare.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' data: https://fonts.gstatic.com; img-src 'self' data: blob:; connect-src 'self' blob: ws: wss:;";
const STATIC_EXT_RE = /\.(?:js|mjs|cjs|css|png|jpe?g|gif|svg|ico|webp|woff2?|ttf|eot|map|json|pdf|zip|stl|ply|obj|o3c|txt|xml|wasm)$/i;
const HASHED_ASSET_RE = /[.-][A-Za-z0-9_-]{8}\.(?:js|mjs|css|png|jpe?g|gif|svg|ico|webp|woff2?)$/i;

const EDGE_ASSET_REWRITES = new Map([
  ['/assets/vc-connect-logo.png', '/assets/vc-connect-logo-v2.png'],
  ['/assets/velourcare-logo.png', '/assets/vc-connect-logo-v2.png'],
  ['/assets/vc-connect-square.png', '/assets/vc-connect-square-v2.png'],
  ['/assets/velourcare-square.png', '/assets/vc-connect-square-v2.png'],
  ['/assets/upper6-C5ObMAwt.png', '/assets/jaw-upper-D8nLedCp.png'],
  ['/assets/upper7-CtcT41Dj.png', '/assets/jaw-upper-D8nLedCp.png'],
  ['/assets/upper8-B5Yj-OMZ.png', '/assets/jaw-upper-D8nLedCp.png'],
  ['/assets/lower6-CM-WYnnG.png', '/assets/jaw-lower-krjAroEx.png'],
  ['/assets/lower7-64ktcKpW.png', '/assets/jaw-lower-krjAroEx.png'],
  ['/assets/lower8-D8b4R0Bu.png', '/assets/jaw-lower-krjAroEx.png'],
  ['/images/cover-pattern.png', '/assets/chat-bg-pattern-Wh8Pe75p.png'],
  ['/images/modal-bg.png', '/assets/chat-bg-pattern-Wh8Pe75p.png'],
  ['/favicon.ico', '/favicon.png'],
  ['/privacy-policy', '/privacy-policy.html'],
  ['/privacy-policy.html', '/privacy-policy.html'],
  ['/terms-of-service', '/terms-of-service.html'],
  ['/terms-of-service.html', '/terms-of-service.html']
]);

function syncEnvVars(env) {
  if (!env || typeof env !== 'object') return;
  for (const key of [
    'NODE_ENV',
    'PUBLIC_HOST',
    'ALLOWED_ORIGINS',
    'TRUST_CLOUDFLARE',
    'SEED_DEFAULT_PASSWORD',
    'BACKUP_ENCRYPTION_KEY',
    'STRIPE_SECRET_KEY',
    'STRIPE_WEBHOOK_SECRET',
    'EMAIL_FROM_ADDRESS',
    'EMAIL_FROM_NAME',
    'EMAIL_REPLY_TO',
    'PUBLIC_BASE_URL'
  ]) {
    if (typeof env[key] === 'string' && env[key].length > 0) {
      process.env[key] = env[key];
    }
  }
}

function applySecurityHeaders(headers) {
  if (!headers.has('X-Content-Type-Options')) headers.set('X-Content-Type-Options', 'nosniff');
  if (!headers.has('X-Frame-Options')) headers.set('X-Frame-Options', 'SAMEORIGIN');
  if (!headers.has('Strict-Transport-Security')) headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  if (!headers.has('Referrer-Policy')) headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  if (!headers.has('Content-Security-Policy')) headers.set('Content-Security-Policy', CSP_HEADER);
}

function wantsHtml(request) {
  const accept = request.headers.get('accept') || '';
  return accept.includes('text/html') && !accept.includes('application/json');
}

async function serveEdgeAsset(env, requestUrl, assetPath, { cacheControl = null, extraHeaders = null } = {}) {
  const targetUrl = new URL(assetPath, requestUrl);
  const assetRes = await env.ASSETS.fetch(new Request(targetUrl.toString(), { method: 'GET' }));
  const headers = new Headers(assetRes.headers);
  applySecurityHeaders(headers);
  if (cacheControl) headers.set('Cache-Control', cacheControl);
  if (extraHeaders) {
    for (const [k, v] of extraHeaders.entries()) {
      const lower = k.toLowerCase();
      if (lower !== 'x-vc-serve-asset' && lower !== 'content-length') {
        headers.set(k, v);
      }
    }
  }
  return new Response(assetRes.body, { status: assetRes.status, headers });
}

async function serveR2Object(env, r2Key, extraHeaders) {
  if (!env.UPLOADS_BUCKET) {
    return new Response(JSON.stringify({ message: 'R2 storage binding missing.' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' }
    });
  }
  const obj = await env.UPLOADS_BUCKET.get(r2Key);
  if (!obj) {
    return new Response(JSON.stringify({ message: 'File not found on R2 storage.' }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' }
    });
  }
  const headers = new Headers();
  applySecurityHeaders(headers);
  if (extraHeaders) {
    for (const [k, v] of extraHeaders.entries()) {
      const lower = k.toLowerCase();
      if (lower !== 'x-vc-serve-r2' && lower !== 'content-length') {
        headers.set(k, v);
      }
    }
  }
  if (obj.httpMetadata?.contentType && !headers.has('Content-Type')) {
    headers.set('Content-Type', obj.httpMetadata.contentType);
  }
  headers.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  return new Response(obj.body, { status: 200, headers });
}

async function batchD1Statements(d1, stmts, chunkSize = 40) {
  for (let i = 0; i < stmts.length; i += chunkSize) {
    await d1.batch(stmts.slice(i, i + chunkSize));
  }
}

async function runD1SchemaAndBackfill(d1, db) {
  const schemaStmts = db.getSchemaStatements(true);
  await batchD1Statements(d1, schemaStmts.map(s => d1.prepare(s)), 15);
  for (const m of db.COLUMN_MIGRATIONS) {
    try { await d1.prepare(m).run(); } catch (e) {} // already applied
  }
  const countRow = await d1.prepare('SELECT COUNT(*) AS cnt FROM users').first();
  if (Number(countRow?.cnt || 0) === 0) {
    const dump = db.exportTableDump(D1_SYNC_TABLES);
    const insStmts = [];
    for (const table of D1_SYNC_TABLES) {
      const rows = dump[table];
      if (!Array.isArray(rows) || rows.length === 0) continue;
      const cols = Object.keys(rows[0]);
      if (cols.length === 0) continue;
      const sql = `INSERT OR REPLACE INTO ${table} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`;
      for (const row of rows) {
        insStmts.push(d1.prepare(sql).bind(...cols.map(c => row[c] ?? null)));
      }
    }
    await batchD1Statements(d1, insStmts);
    return true;
  }

  // Reconcile DO startup migrations (e.g. r2_perms_v4, r2_perms_v5, r2_admin_email_v1) that ran before D1 write sync was armed.
  let migRow = null;
  try {
    migRow = await d1.prepare("SELECT value_json FROM portal_settings WHERE key = 'r2_admin_email_v1'").first();
  } catch (e) {}
  if (!migRow) {
    const dump = db.exportTableDump(['portal_settings', 'roles', 'users']);
    const syncStmts = [];
    const upsertConfig = [
      { table: 'portal_settings', conflictCol: 'key' },
      { table: 'roles', conflictCol: 'id' },
      { table: 'users', conflictCol: 'id' }
    ];
    for (const { table, conflictCol } of upsertConfig) {
      const rows = dump[table];
      if (!Array.isArray(rows) || rows.length === 0) continue;
      const cols = Object.keys(rows[0]);
      const updateCols = cols.filter(c => c !== conflictCol);
      if (cols.length === 0 || updateCols.length === 0) continue;
      const sql = `INSERT INTO ${table} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')}) ON CONFLICT(${conflictCol}) DO UPDATE SET ${updateCols.map(c => `${c}=excluded.${c}`).join(',')}`;
      for (const row of rows) {
        syncStmts.push(d1.prepare(sql).bind(...cols.map(c => row[c] ?? null)));
      }
    }
    await batchD1Statements(d1, syncStmts);
  }
}

export class VcConnectDurableObject extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
    this.handler = null;
    this.readyPromise = null;
    this.d1Ready = false;
  }

  ensureReady() {
    if (!this.readyPromise) {
      this.readyPromise = this.ctx.blockConcurrencyWhile(async () => {
        globalThis.__VC_CLOUDFLARE_RUNTIME = true;
        syncEnvVars(this.env);
        const d1 = this.env.D1_DB || null;
        let doHasUsers = false;
        try {
          doHasUsers = [...this.ctx.storage.sql.exec('SELECT COUNT(*) AS cnt FROM users')][0]?.cnt > 0;
        } catch (e) {}

        let initialHydrateRows = null;
        if (d1 && !doHasUsers) {
          try {
            const d1CountRow = await d1.prepare('SELECT COUNT(*) AS cnt FROM users').first();
            if (Number(d1CountRow?.cnt || 0) > 0) {
              const results = await d1.batch(D1_SYNC_TABLES.map(t => d1.prepare(`SELECT * FROM ${t}`)));
              initialHydrateRows = {};
              D1_SYNC_TABLES.forEach((t, idx) => {
                initialHydrateRows[t] = results[idx]?.results || [];
              });
            }
          } catch (e) {
            // Only a brand-new D1 (no schema yet) may fall through to seeding; any other read error must fail the boot,
            // or the Durable Object would seed demo data over a live database.
            if (!/no such table/i.test(String(e?.message || e))) throw e;
          }
        }

        const bindD1Statements = stmts => stmts.map(([sql, params]) => {
          const stmt = d1.prepare(sql);
          return Array.isArray(params) && params.length > 0 ? stmt.bind(...params) : stmt;
        });

        let pendingStartupWrites = [];
        const onWriteBatch = stmts => {
          if (!d1 || !Array.isArray(stmts) || stmts.length === 0) return;
          if (!this.d1Ready) {
            if (!initialHydrateRows) {
              pendingStartupWrites.push(...stmts);
            }
            return;
          }
          const prepared = bindD1Statements(stmts);
          for (let i = 0; i < prepared.length; i += 40) {
            const chunk = prepared.slice(i, i + 40);
            this.ctx.waitUntil(
              d1.batch(chunk).catch(err => console.error('D1 write sync error:', err?.message || err))
            );
          }
        };

        const db = createDatabase('cloudflare-do-sqlite', {
          customSqlite: createDoSqliteAdapter(this.ctx.storage.sql, { onWriteBatch }),
          transactionSync: fn => this.ctx.storage.transactionSync(fn),
          initialHydrateRows
        });

        if (d1) {
          // A full backfill already copied the seed rows; replaying the queued seed INSERTs would hit primary-key conflicts.
          if (await runD1SchemaAndBackfill(d1, db)) pendingStartupWrites = [];
          this.d1Ready = true;
          if (pendingStartupWrites.length > 0) {
            const startupPrepared = bindD1Statements(pendingStartupWrites);
            pendingStartupWrites = [];
            await batchD1Statements(d1, startupPrepared);
          }
        }

        const { app } = createApp({
          db,
          isCloudflare: true,
          r2Bucket: this.env.UPLOADS_BUCKET || null,
          d1Db: d1,
          emailBinding: this.env.EMAIL || null,
          waitUntil: p => this.ctx.waitUntil(p)
        });
        const server = http.createServer(app);
        this.handler = httpServerHandler(server);
      }).catch(err => {
        this.readyPromise = null;
        this.d1Ready = false;
        throw err;
      });
    }
    return this.readyPromise;
  }

  async fetch(request) {
    syncEnvVars(this.env);
    await this.ensureReady();
    return this.handler.fetch(request, this.env, this.ctx);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const pathname = url.pathname;

    if (url.hostname === 'www.velourcareortho.online') {
      return Response.redirect(`https://velourcareortho.online${pathname}${url.search}`, 301);
    }

    // Express routes are case-insensitive, so compare lowercased; and a browser must never be able to send the edge-only header.
    if (pathname.toLowerCase().startsWith('/api/_internal/') || request.headers.has('x-vc-internal-edge')) {
      const headers = new Headers({ 'Content-Type': 'application/json' });
      applySecurityHeaders(headers);
      return new Response(JSON.stringify({ message: 'Not found.' }), { status: 404, headers });
    }

    if (pathname === '/package.json' || pathname === '/Portal_Security_QA_Checklist.pdf') {
      const headers = new Headers({ 'Content-Type': 'application/json' });
      applySecurityHeaders(headers);
      return new Response(JSON.stringify({ message: 'Not found.' }), { status: 404, headers });
    }

    if (request.method === 'GET' && wantsHtml(request)) {
      if (pathname === '/chat') return Response.redirect(new URL('/messages', url).toString(), 302);
      if (pathname === '/cases/create') return Response.redirect(new URL('/cases', url).toString(), 302);
      const portalMatch = pathname.match(/^\/portal\/([^/]+)\/login\/?$/);
      if (portalMatch) {
        const slug = portalMatch[1].replace(/[^a-zA-Z0-9_-]/g, '');
        return Response.redirect(new URL(slug ? `/${slug}/login` : '/login', url).toString(), 302);
      }
      if (/^\/(?:clients|sub-clients|vendors)\/[^/]+$/.test(pathname)) {
        return Response.redirect(new URL(`${pathname}/edit`, url).toString(), 302);
      }
    }

    const isDynamicOrProtected =
      pathname.startsWith('/api/') ||
      pathname.startsWith('/sanctum/') ||
      pathname.startsWith('/broadcasting/') ||
      pathname.startsWith('/uploads/') ||
      pathname.startsWith('/storage/uploads/') ||
      pathname === '/simulation' ||
      pathname === '/simulation.html' ||
      pathname.startsWith('/simulation/');

    if (!isDynamicOrProtected && request.method === 'GET') {
      if (EDGE_ASSET_REWRITES.has(pathname)) {
        const mapped = EDGE_ASSET_REWRITES.get(pathname);
        const noCacheLogo = /^\/assets\/(?:vc-connect|velourcare)-/.test(pathname);
        return serveEdgeAsset(env, url, mapped, {
          cacheControl: noCacheLogo ? 'no-cache, no-store, must-revalidate' : null
        });
      }
      if (pathname.startsWith('/assets/')) {
        const base = pathname.split('/').pop() || '';
        const noCacheBundle = base === 'forgot-password-By95susP.js' || base === 'index-5EUXN9UG.js' || base === 'vc-portal-runtime.js' || base === 'vc-simulation.js';
        const cacheControl = noCacheBundle
          ? 'no-cache, must-revalidate'
          : (HASHED_ASSET_RE.test(base)
            ? 'public, max-age=31536000, immutable'
            : (/\.(?:png|jpe?g|gif|svg|ico|webp)$/i.test(base) ? 'no-cache, must-revalidate' : 'public, max-age=31536000, immutable'));
        return serveEdgeAsset(env, url, pathname, { cacheControl });
      }
      if (/^\/(?:favicon(?:-16x16|-32x32)?\.png|apple-touch-icon\.png|site\.webmanifest)$/.test(pathname)) {
        return serveEdgeAsset(env, url, pathname);
      }
      if (!STATIC_EXT_RE.test(pathname) && wantsHtml(request)) {
        return serveEdgeAsset(env, url, '/index.html', { cacheControl: 'no-cache' });
      }
    }

    const stub = env.VC_PORTAL_DO.get(env.VC_PORTAL_DO.idFromName('velourcare-primary'));

    const contentType = (request.headers.get('content-type') || '').toLowerCase();
    const attMatch = (request.method === 'POST' && env.UPLOADS_BUCKET && contentType.includes('multipart/form-data'))
      ? pathname.match(/^\/api\/cases\/([^/]+)\/attachments\/?$/)
      : null;

    if (attMatch) {
      const caseParam = attMatch[1];
      const forwardHeaders = new Headers();
      for (const [k, v] of request.headers.entries()) {
        const lower = k.toLowerCase();
        if (lower !== 'content-type' && lower !== 'content-length') {
          forwardHeaders.set(k, v);
        }
      }
      forwardHeaders.set('X-VC-Internal-Edge', '1');

      const authReq = new Request(new URL(`/api/_internal/authorize-attachment/${caseParam}`, url).toString(), {
        method: 'POST',
        headers: forwardHeaders
      });
      const authRes = await stub.fetch(authReq);
      if (!authRes.ok) {
        return authRes;
      }

      const jsonErr = (status, message) => {
        const headers = new Headers({ 'Content-Type': 'application/json' });
        applySecurityHeaders(headers);
        return new Response(JSON.stringify({ success: false, message, errors: { general: [message] } }), { status, headers });
      };

      let formData;
      try {
        formData = await request.formData();
      } catch (e) {
        return jsonErr(400, 'Invalid multipart upload.');
      }

      const files = [];
      for (const [, entry] of formData.entries()) {
        if (entry && typeof entry === 'object' && typeof entry.arrayBuffer === 'function' && typeof entry.name === 'string') {
          files.push(entry);
        }
      }
      if (files.length === 0) {
        return jsonErr(400, 'Attachment file is required.');
      }
      if (files.length > 10) {
        return jsonErr(400, 'Too many files uploaded (maximum 10 per request).');
      }

      const MAX_FILE_BYTES = 150 * 1024 * 1024;
      const prepared = [];
      for (const file of files) {
        const original = String(file.name || '').toLowerCase();
        const parts = original.split('.');
        if (parts.length > 2) {
          for (let i = 1; i < parts.length; i++) {
            const subExt = '.' + parts[i];
            if (DANGEROUS_EXTS.includes(subExt)) {
              return jsonErr(400, `File contains prohibited extension '${subExt}'.`);
            }
          }
        }
        const ext = path.extname(original).toLowerCase();
        if (DANGEROUS_EXTS.includes(ext) || !ALLOWED_UPLOAD_EXTS.includes(ext)) {
          return jsonErr(400, `File extension '${ext}' is not permitted.`);
        }
        if (file.size > MAX_FILE_BYTES) {
          return jsonErr(400, `File '${sanitizeFileName(file.name)}' exceeds the 150 MB size limit.`);
        }
        const headBuf = Buffer.from(await file.slice(0, 64).arrayBuffer());
        if (!validateMagicBytesBuffer(headBuf, ext)) {
          return jsonErr(400, `File '${sanitizeFileName(file.name)}' failed binary content validation for '${ext}'.`);
        }
        prepared.push(file);
      }

      const uploadedMeta = [];
      for (const file of prepared) {
        const safeOrig = sanitizeFileName(file.name);
        const randomHex = globalThis.crypto.randomUUID().replace(/-/g, '');
        const diskFilename = `${Date.now()}-${randomHex}-${safeOrig}`;
        const mimeType = file.type || 'application/octet-stream';
        await env.UPLOADS_BUCKET.put(`uploads/${diskFilename}`, file.stream(), {
          httpMetadata: { contentType: mimeType },
          customMetadata: { originalName: safeOrig }
        });
        uploadedMeta.push({
          diskFilename,
          safeOrig,
          size: file.size,
          mimeType
        });
      }

      const commitHeaders = new Headers(forwardHeaders);
      commitHeaders.set('Content-Type', 'application/json');
      const commitReq = new Request(new URL(`/api/_internal/commit-attachments/${caseParam}`, url).toString(), {
        method: 'POST',
        headers: commitHeaders,
        body: JSON.stringify({ files: uploadedMeta, file_type: String(formData.get('file_type') || '') })
      });
      return stub.fetch(commitReq);
    }

    const doRes = await stub.fetch(request);
    const r2Key = doRes.headers.get('X-VC-Serve-R2');
    if (r2Key) {
      return serveR2Object(env, r2Key, doRes.headers);
    }
    const assetPath = doRes.headers.get('X-VC-Serve-Asset');
    if (assetPath) {
      return serveEdgeAsset(env, url, assetPath, { extraHeaders: doRes.headers });
    }
    return doRes;
  }
};
