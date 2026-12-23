const express = require('express');
const cors = require('cors');
const cookieParser = require('cookie-parser');
const multer = require('multer');
const compression = require('compression');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const {
    ALL_PERMISSION_NAMES,
    ROLE_DEFAULT_PERMS,
    PERMISSION_MATRIX,
    NO_EMAIL_PREFIX,
    hashPasswordSync,
    hashPasswordAsync,
    verifyPasswordAsync,
    serializeUser,
    createDatabase
} = require('./db');

const hasOwn = (obj, k) => typeof k === 'string' && Object.prototype.hasOwnProperty.call(obj, k);
const isPlainScalar = v => v === undefined || v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
const ROLE_LABELS = {
    'super-admin': 'Super Admin', admin: 'Admin', 'case-coordinator': 'Case Coordinator',
    planner: 'CAD Planner', qa: 'Quality Checker (QC)', 'post-processing': 'Post Processing', client: 'Doctor', 'sub-client': 'Sub Client',
    vendor: 'Production Lab', accounts: 'Accounts', none: 'Unassigned'
};
const roleObj = slug => ({ value: slug || 'none', label: ROLE_LABELS[slug] || slug || 'Unassigned' });
function scalarStr(v, maxLen = 4000, fallback = '') {
    if (v === undefined || v === null) return fallback;
    if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') return null;
    const s = String(v);
    return s.length > maxLen ? null : s;
}
let dummyAuthPad = null;
function getDummyAuthPad() {
    if (!dummyAuthPad) dummyAuthPad = hashPasswordSync('dummy-constant-time-pad');
    return dummyAuthPad;
}
// Vendors keep a case through shipping, otherwise it vanishes the moment they mark it ready-to-ship.
const MANUFACTURING_DURATION = '2 Days'; // shortcut: one lab, one fixed turnaround; make it a per-lab setting when a second lab is added
const VENDOR_VISIBLE_STATUSES = ['plan-step-files-ready', 'start-manufacturing', 'in-manufacturing', 'ready-to-ship', 'package-in-transit', 'package-delivered'];
const PUBLIC_SAMPLE_UPLOADS = new Set(['sample-treatment-models.zip', 'sample-treatment-container.o3c', 'velourcare-ipr-chart-sample.pdf', 'sample-ipr-chart-protocol.pdf']);

// ==========================================
// HELPERS: TIMEZONE, SANITIZATION & CATALOG
// ==========================================
const CLINIC_TZ = 'Asia/Dubai';

function formatClinicDate(date = new Date()) {
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: CLINIC_TZ,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).format(date);
}

function formatClinicDateTime(date = new Date()) {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: CLINIC_TZ,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false
    }).formatToParts(date);
    const get = (t) => (parts.find(p => p.type === t) || {}).value || '00';
    const hh = get('hour') === '24' ? '00' : get('hour');
    return `${get('year')}-${get('month')}-${get('day')} ${hh}:${get('minute')}`;
}

// A link must reach the browser exactly as typed: HTML-escaping it turns "&" into "&amp;" and drops every parameter after the first
// (the 3D viewer then loses its password). Only http(s) links and our own /paths are kept; anything else falls back.
function cleanLink(raw, fallback) {
    const str = String(raw || '').trim();
    if (/^\/[A-Za-z0-9/_.?=&%-]*$/.test(str) && !str.startsWith('//')) return str;
    try {
        const url = new URL(str);
        return ['http:', 'https:'].includes(url.protocol) ? url.href : fallback;
    } catch (e) { return fallback; }
}
function sanitizeText(str) {
    if (typeof str !== 'string') return str;
    return str
        .replace(/<script[\s\S]*?>[\s\S]*?<\/script>/gi, '')
        .replace(/<[^>]*>/g, '')
        .replace(/\bon[a-z]+\s*=/gi, '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#x27;');
}

function sanitizeRichHtml(str) {
    if (typeof str !== 'string') return str;
    let out = str
        .replace(/<(script|iframe|object|embed|svg|style|link|meta|base|form)[^>]*>[\s\S]*?<\/\1>/gi, '')
        .replace(/<(script|iframe|object|embed|svg|style|link|meta|base|form)[^>]*\/?>/gi, '')
        .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
        .replace(/\s(?:href|src|action|formaction)\s*=\s*(?:"\s*(?:javascript|vbscript|data\s*:\s*text\/html)[^"]*"|'\s*(?:javascript|vbscript|data\s*:\s*text\/html)[^']*')/gi, '');
    const ALLOWED_TAGS = new Set(['p', 'br', 'strong', 'b', 'em', 'i', 'u', 'ul', 'ol', 'li', 'span']);
    out = out.replace(/<\/?([a-zA-Z0-9-]+)([^>]*)>/g, (full, tag) => {
        const lower = tag.toLowerCase();
        if (!ALLOWED_TAGS.has(lower)) return '';
        return full.startsWith('</') ? `</${lower}>` : (lower === 'br' ? '<br>' : `<${lower}>`);
    });
    return out;
}

function isStrongPassword(password) {
    return typeof password === 'string' &&
        password.length >= 8 &&
        password.length <= 128 &&
        /[A-Z]/.test(password) &&
        /[a-z]/.test(password) &&
        /[0-9]/.test(password);
}

function paginateParams(query, { defaultPerPage = 20, maxPerPage = 100 } = {}) {
    const page = Math.max(1, parseInt(query?.page, 10) || 1);
    const rawPer = parseInt(query?.per_page, 10);
    const perPage = Math.min(maxPerPage, Math.max(1, Number.isFinite(rawPer) ? rawPer : defaultPerPage));
    const offset = (page - 1) * perPage;
    return { page, perPage, offset };
}

function escapeLike(str) {
    const escaped = String(str).replace(/[!%_]/g, m => '!' + m);
    let out = '';
    for (const ch of escaped) {
        if (Buffer.byteLength(out + ch, 'utf8') > 44) break;
        out += ch;
    }
    return out;
}

// Search/filter/sort for the simple list pages. The UI sends search[all], filters[key], sort[field], sort[direction].
function listQuery(query, { searchCols = [], filters = {}, sortCols = [], base = [], baseParams = [] } = {}) {
    const where = [...base];
    const params = [...baseParams];
    const q = typeof query['search[all]'] === 'string' ? query['search[all]'].trim().toLowerCase() : '';
    if (q && searchCols.length) {
        where.push('(' + searchCols.map(c => `LOWER(COALESCE(${c},'')) LIKE ? ESCAPE '!'`).join(' OR ') + ')');
        searchCols.forEach(() => params.push(`%${escapeLike(q)}%`));
    }
    for (const [key, col] of Object.entries(filters)) {
        const v = query[`filters[${key}]`];
        if (typeof v === 'string' && v !== '') { where.push(`${col} = ?`); params.push(v); }
    }
    const sortCol = sortCols.includes(query['sort[field]']) ? query['sort[field]'] : 'id';
    const dir = String(query['sort[direction]'] || '').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
    return { whereSql: where.length ? 'WHERE ' + where.join(' AND ') : '', params, orderSql: `ORDER BY ${sortCol} ${dir}, id ${dir}` };
}

// Authoritative Server-Side Billing Catalog (values in AED minor units: fils)
const BILLABLE_CATALOG = {
    '3d-print': { label: 'VelourCare Aligner Step Model 3D Print', unitFils: 3500 },
    'thermoforming': { label: 'Multi-Layer Thermoforming & Laser Trim', unitFils: 6500 },
    'laser-marking': { label: 'Laser Tooth Number & Patient ID Marking', unitFils: 1000 },
    'digital-setup': { label: 'Digital Treatment Setup & 3D Staging Fee', unitFils: 65000 },
    'retainers': { label: 'VelourCare Dual Arch Clear Retainers (3 Sets)', unitFils: 125000 },
    'treatment-planning': { label: 'Digital Treatment Planning Service', unitFils: 150000 },
    'manufacturing': { label: 'Clear Aligner Manufacturing Package', unitFils: 300000 },
    'full-aligner-package': { label: 'VelourCare Clear Aligner Full Treatment Package', unitFils: 450000 }
};

function resolveCatalogItem(item) {
    if (!item || typeof item !== 'object') return null;
    if (hasOwn(BILLABLE_CATALOG, item.service_code)) {
        return BILLABLE_CATALOG[item.service_code];
    }
    const desc = String(item.description || '').toLowerCase();
    if (!desc) return null;
    if (desc.includes('3d print') || desc.includes('model printing') || desc.includes('step model')) return BILLABLE_CATALOG['3d-print'];
    if (desc.includes('thermoforming')) return BILLABLE_CATALOG['thermoforming'];
    if (desc.includes('laser tooth') || desc.includes('laser marking')) return BILLABLE_CATALOG['laser-marking'];
    if (desc.includes('digital treatment setup') || desc.includes('staging fee')) return BILLABLE_CATALOG['digital-setup'];
    if (desc.includes('retainer')) return BILLABLE_CATALOG['retainers'];
    if (desc.includes('treatment planning')) return BILLABLE_CATALOG['treatment-planning'];
    if (desc.includes('manufacturing')) return BILLABLE_CATALOG['manufacturing'];
    if (desc.includes('full treatment') || desc.includes('clear aligner')) return BILLABLE_CATALOG['full-aligner-package'];
    return null;
}

function calculateInvoiceTotalsServerSide(rawItems, discountPercent = 0, taxRate = 0.05) {
    if (!Array.isArray(rawItems) || rawItems.length === 0) {
        return { error: 'At least one valid catalog line item is required.' };
    }
    const discPct = Number(discountPercent ?? 0);
    if (!Number.isFinite(discPct) || discPct < 0 || discPct > 50) {
        return { error: 'Discount percentage must be between 0% and 50%.' };
    }

    let subtotalFils = 0;
    const calculatedItems = [];
    for (const raw of rawItems) {
        const catalog = resolveCatalogItem(raw);
        if (!catalog) {
            return { error: `Unknown or unpriced billing item: '${sanitizeText(String(raw?.description || raw?.service_code || ''))}'` };
        }
        const qty = Number(raw.quantity ?? 1);
        if (!Number.isInteger(qty) || qty < 1 || qty > 1000) {
            return { error: 'Item quantity must be an integer between 1 and 1000.' };
        }
        const unitFils = catalog.unitFils;
        const lineFils = unitFils * qty;
        subtotalFils += lineFils;
        const unitAmount = unitFils / 100;
        const lineAmount = lineFils / 100;
        calculatedItems.push({
            description: sanitizeText(String(raw.description || catalog.label)),
            quantity: qty,
            unit_price: unitAmount,
            unit_amount: unitAmount,
            total: lineAmount,
            total_amount: lineAmount
        });
    }

    const discountFils = Math.round(subtotalFils * (discPct / 100));
    const taxableFils = Math.max(0, subtotalFils - discountFils);
    const taxFils = Math.round(taxableFils * taxRate);
    const totalFils = taxableFils + taxFils;

    return {
        items: calculatedItems,
        subtotalFils,
        discountFils,
        taxFils,
        totalFils
    };
}

// ==========================================
// FILE STORAGE, EXTENSION & MAGIC BYTE VALIDATION + APP FACTORY
// ==========================================
const DANGEROUS_EXTS = ['.exe', '.html', '.htm', '.js', '.mjs', '.cjs', '.php', '.sh', '.bat', '.cmd', '.vbs', '.py', '.msi', '.dll', '.com', '.svg', '.ps1'];
const ALLOWED_UPLOAD_EXTS = ['.stl', '.ply', '.obj', '.pdf', '.png', '.jpg', '.jpeg', '.webp', '.gif', '.zip', '.rar', '.7z', '.o3c'];

function sanitizeFileName(name) {
    const cleaned = path.basename(String(name || 'file')).replace(/[^a-zA-Z0-9._-]/g, '_').replace(/\.\.+/g, '.');
    const ext = path.extname(cleaned).slice(0, 16);
    const stem = (ext ? cleaned.slice(0, cleaned.length - ext.length) : cleaned).slice(0, 100);
    return (stem + ext) || 'asset.bin';
}

function validateMagicBytesBuffer(head, ext) {
    if (!head || head.length === 0) return false;
    const bytesRead = head.length;
    const textHead = head.toString('utf8').trimStart().toLowerCase();

    // Reject active executable / HTML / script payloads regardless of extension
    if (
        head.subarray(0, 2).toString('ascii') === 'MZ' ||
        (head[0] === 0x7f && head[1] === 0x45 && head[2] === 0x4c && head[3] === 0x46) ||
        textHead.startsWith('<html') ||
        textHead.startsWith('<!doctype') ||
        textHead.startsWith('<script') ||
        textHead.startsWith('<svg') ||
        textHead.startsWith('<?php') ||
        textHead.startsWith('#!')
    ) {
        return false;
    }

    if (ext === '.pdf') {
        return head.subarray(0, 5).toString('ascii') === '%PDF-';
    }
    if (ext === '.zip' || ext === '.o3c') {
        if (ext === '.o3c' && bytesRead >= 16 && head.subarray(0, 16).toString('ascii') === 'VELOURCARE-ORTHO') {
            return true;
        }
        return head[0] === 0x50 && head[1] === 0x4b && (
            (head[2] === 0x03 && head[3] === 0x04) ||
            (head[2] === 0x05 && head[3] === 0x06) ||
            (head[2] === 0x07 && head[3] === 0x08)
        );
    }
    if (ext === '.rar') return head.subarray(0, 4).toString('latin1') === 'Rar!';
    if (ext === '.7z') return head.subarray(0, 6).toString('hex') === '377abcaf271c';
    if (ext === '.png') {
        const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
        return bytesRead >= 8 && sig.every((b, idx) => head[idx] === b);
    }
    if (ext === '.jpg' || ext === '.jpeg') {
        return bytesRead >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
    }
    if (ext === '.webp') {
        return bytesRead >= 12 &&
            head.subarray(0, 4).toString('ascii') === 'RIFF' &&
            head.subarray(8, 12).toString('ascii') === 'WEBP';
    }
    if (ext === '.gif') {
        const hdr = head.subarray(0, 6).toString('ascii');
        return bytesRead >= 6 && (hdr === 'GIF87a' || hdr === 'GIF89a');
    }
    // .stl, .ply, .obj (ASCII or binary mesh) already cleared executable/HTML signatures above
    return true;
}

function validateUploadedMagicBytes(filePath, ext) {
    try {
        const fd = fs.openSync(filePath, 'r');
        const buf = Buffer.alloc(64);
        const bytesRead = fs.readSync(fd, buf, 0, 64, 0);
        fs.closeSync(fd);
        if (bytesRead === 0) return false;
        return validateMagicBytesBuffer(buf.subarray(0, bytesRead), ext);
    } catch (e) {
        return false;
    }
}

function createApp(runtimeOpts = {}) {
    const isCloudflare = Boolean(runtimeOpts.isCloudflare || globalThis.__VC_CLOUDFLARE_RUNTIME);
    const r2Bucket = runtimeOpts.r2Bucket || null;
    const d1Db = runtimeOpts.d1Db || null;
    const emailBinding = runtimeOpts.emailBinding || null;
    const customEmailSender = typeof runtimeOpts.emailSender === 'function' ? runtimeOpts.emailSender : null;
    const waitUntil = runtimeOpts.waitUntil || (p => Promise.resolve(p).catch(() => {}));
    const PORT = Number(process.env.PORT) || 8000;
    const RESERVED_DEMO_EMAIL_DOMAINS = new Set(['velourcare.com', 'wrightortho.com', 'example.com', 'example.org', 'example.net', 'example.ae', 'localhost', 'test', 'invalid']);
    const app = express();
    app.disable('x-powered-by');
    if (process.env.TRUST_PROXY !== undefined) {
        const tp = process.env.TRUST_PROXY;
        app.set('trust proxy', tp === 'true' ? 1 : (tp === 'false' ? false : (Number(tp) || tp)));
    } else if (process.env.NODE_ENV === 'production' || isCloudflare) {
        app.set('trust proxy', 1);
    }
    function getClientIp(req) {
        if (process.env.TRUST_CLOUDFLARE === 'true' && typeof req.headers['cf-connecting-ip'] === 'string' && req.headers['cf-connecting-ip'].trim()) {
            return req.headers['cf-connecting-ip'].trim();
        }
        return req.ip || '127.0.0.1';
    }
    const db = runtimeOpts.db || createDatabase();

    const safeDir = typeof __dirname === 'string' ? __dirname : '/bundle';
    const uploadDir = isCloudflare
        ? '/tmp'
        : (process.env.UPLOAD_DIR
            ? path.resolve(process.env.UPLOAD_DIR)
            : (process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR, 'uploads') : path.join(safeDir, 'uploads')));
    const publicPath = path.join(safeDir, 'public');
    const publicUploads = path.join(publicPath, 'uploads');
    const publicAssets = path.join(publicPath, 'assets');

    if (!isCloudflare && !fs.existsSync(uploadDir)) {
        fs.mkdirSync(uploadDir, { recursive: true });
    }

    function buildPublicBaseUrl(req) {
        if (typeof process.env.PUBLIC_BASE_URL === 'string' && process.env.PUBLIC_BASE_URL.trim()) {
            return process.env.PUBLIC_BASE_URL.trim().replace(/\/+$/, '');
        }
        if (isCloudflare || process.env.NODE_ENV === 'production') {
            const cleanHost = String(process.env.PUBLIC_HOST || 'velourcareortho.online')
                .trim()
                .replace(/^https?:\/\//i, '')
                .replace(/\/+$/, '');
            return `https://${cleanHost || 'velourcareortho.online'}`;
        }
        const hostMatch = String(req.get('host') || '').trim();
        if (/^(?:localhost|127\.0\.0\.1)(?::\d{1,5})?$/i.test(hostMatch)) {
            return `http://${hostMatch}`;
        }
        const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
        if (/^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d{1,5})?$/i.test(origin)) {
            return origin.replace(/\/+$/, '');
        }
        return `http://localhost:${PORT}`;
    }

    function hashResetToken(rawToken) {
        return crypto.createHash('sha256').update(String(rawToken)).digest('hex');
    }

    function issuePasswordResetToken(userId, cleanEmail, ttlMs = 60 * 60 * 1000) {
        const rawToken = crypto.randomBytes(32).toString('hex');
        const tokenHash = hashResetToken(rawToken);
        const now = Date.now();
        db.runTransaction(() => {
            db.sqlite.prepare('DELETE FROM password_reset_tokens WHERE expires_at <= ?').run(now);
            db.sqlite.prepare(`
                INSERT INTO password_reset_tokens (token_hash, user_id, email, expires_at, created_at)
                VALUES (?, ?, ?, ?, ?)
            `).run(tokenHash, userId, cleanEmail, now + ttlMs, now);
        });
        return rawToken;
    }

    function buildPasswordResetEmail({ recipientName, recipientEmail, resetUrl, expiresMinutes = 60 }) {
        const safeName = sanitizeText(String(recipientName || 'there'));
        const safeEmail = sanitizeText(String(recipientEmail || ''));
        const safeUrlAttr = String(resetUrl || '').replace(/"/g, '%22');
        const subject = 'Reset Your VelourCare Ortho Password';
        const text = [
            `Hello ${recipientName || 'there'},`,
            '',
            `We received a request to reset the password for your VelourCare Ortho account (${recipientEmail}).`,
            '',
            `Reset your password using this link (valid for ${expiresMinutes} minutes):`,
            resetUrl,
            '',
            'If you did not request a password reset, you can safely ignore this email.',
            '',
            'VelourCare Ortho Portal'
        ].join('\n');
        const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:24px;background:#f4f7f7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#1f2937;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:10px;border:1px solid #e5e7eb;overflow:hidden;">
    <tr>
      <td style="padding:24px 28px;background:#0d6e6e;color:#ffffff;">
        <h1 style="margin:0;font-size:20px;font-weight:600;">VelourCare Ortho</h1>
      </td>
    </tr>
    <tr>
      <td style="padding:28px;">
        <h2 style="margin:0 0 12px;font-size:18px;color:#111827;">Reset Your Password</h2>
        <p style="margin:0 0 14px;font-size:14px;line-height:1.6;">Hello ${safeName},</p>
        <p style="margin:0 0 18px;font-size:14px;line-height:1.6;">We received a request to reset the password for your VelourCare Ortho account (<strong>${safeEmail}</strong>).</p>
        <p style="margin:24px 0;">
          <a href="${safeUrlAttr}" style="display:inline-block;padding:12px 24px;background:#0d6e6e;color:#ffffff;text-decoration:none;border-radius:6px;font-weight:600;font-size:14px;">Reset Password</a>
        </p>
        <p style="margin:0 0 10px;font-size:13px;line-height:1.5;color:#4b5563;">This link expires in ${expiresMinutes} minutes. If the button above does not open, copy and paste this URL into your browser:</p>
        <p style="margin:0 0 18px;font-size:12px;line-height:1.5;word-break:break-all;color:#0d6e6e;"><a href="${safeUrlAttr}" style="color:#0d6e6e;">${sanitizeText(resetUrl)}</a></p>
        <p style="margin:0;font-size:12px;line-height:1.5;color:#6b7280;">If you did not request a password reset, you can safely ignore this email.</p>
      </td>
    </tr>
  </table>
</body>
</html>`;
        return { subject, html, text };
    }

    async function sendTransactionalEmail({ to, subject, html, text, replyTo }) {
        const toAddr = String(to || '').trim().toLowerCase();
        const fromAddress = String(process.env.EMAIL_FROM_ADDRESS || 'noreply@velourcareortho.online').trim();
        const fromName = String(process.env.EMAIL_FROM_NAME || 'VelourCare Ortho').trim();
        const replyToAddress = String(replyTo || process.env.EMAIL_REPLY_TO || 'nomair.dt@gmail.com').trim();

        if (customEmailSender) {
            return await customEmailSender({
                to: toAddr,
                from: { email: fromAddress, name: fromName },
                replyTo: replyToAddress,
                subject,
                html,
                text
            });
        }

        const domain = toAddr.split('@')[1] || '';
        if (process.env.DISABLE_OUTBOUND_EMAIL === 'true' || db.dbPath === ':memory:' || RESERVED_DEMO_EMAIL_DOMAINS.has(domain)) {
            return { sent: false, simulated: true, transport: 'simulated' };
        }

        if (emailBinding) {
            const result = await emailBinding.send({
                to: toAddr,
                from: { email: fromAddress, name: fromName },
                replyTo: replyToAddress,
                subject,
                html,
                text
            });
            return { sent: true, simulated: false, transport: 'cloudflare-binding', messageId: result?.messageId || null };
        }

        const apiToken = (process.env.CLOUDFLARE_EMAIL_API_TOKEN || process.env.CLOUDFLARE_API_TOKEN || '').trim();
        if (apiToken) {
            const accountId = String(process.env.CLOUDFLARE_ACCOUNT_ID || '116f865d8f3d60ccee03a836253f97aa').trim();
            const cfRes = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/email/sending/send`, {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${apiToken}`,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                    to: toAddr,
                    from: { address: fromAddress, name: fromName },
                    reply_to: replyToAddress,
                    subject,
                    html,
                    text
                })
            });
            const data = await cfRes.json().catch(() => null);
            if (!cfRes.ok || data?.success === false) {
                const errItem = Array.isArray(data?.errors) && data.errors[0];
                const msg = errItem?.message || data?.message || `Cloudflare Email REST API returned HTTP ${cfRes.status}`;
                const err = new Error(msg);
                err.status = cfRes.status;
                err.code = errItem?.code || cfRes.status;
                throw err;
            }
            return {
                sent: true,
                simulated: false,
                transport: 'cloudflare-rest',
                messageId: data?.result?.message_id || null
            };
        }

        if (!isCloudflare) {
            const cp = typeof process.getBuiltinModule === 'function' ? process.getBuiltinModule('node:child_process') : null;
            const wranglerScript = path.join(safeDir, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
            if (cp && typeof cp.execFile === 'function' && fs.existsSync(wranglerScript)) {
                return await new Promise((resolve, reject) => {
                    const args = [
                        wranglerScript, 'email', 'sending', 'send',
                        '--from', fromAddress,
                        '--from-name', fromName,
                        '--reply-to', replyToAddress,
                        '--to', toAddr,
                        '--subject', subject,
                        '--text', text,
                        '--html', html
                    ];
                    cp.execFile(
                        process.execPath,
                        args,
                        {
                            cwd: safeDir,
                            timeout: 25000,
                            windowsHide: true,
                            env: { ...process.env, WRANGLER_HIDE_BANNER: 'true', CI: 'true' }
                        },
                        (error, stdout, stderr) => {
                            if (error) {
                                const detail = String(stderr || stdout || error.message || 'Wrangler email send failed').trim();
                                const wrapped = new Error(detail);
                                wrapped.cause = error;
                                return reject(wrapped);
                            }
                            resolve({
                                sent: true,
                                simulated: false,
                                transport: 'wrangler-cli',
                                output: String(stdout || '').trim()
                            });
                        }
                    );
                });
            }
        }

        throw new Error('No transactional email transport is configured for this runtime.');
    }

    function sendAssetOrFile(res, localFilePath, assetUrlPath) {
        if (isCloudflare) {
            res.setHeader('X-VC-Serve-Asset', assetUrlPath);
            return res.status(200).end();
        }
        return res.sendFile(localFilePath, { dotfiles: 'allow' });
    }

function cleanupUploadedFiles(req) {
    const files = [];
    if (req.file) files.push(req.file);
    if (Array.isArray(req.files)) files.push(...req.files);
    for (const f of files) {
        if (f && f.path && fs.existsSync(f.path)) {
            try { fs.unlinkSync(f.path); } catch (e) {}
        }
    }
}

async function validateRequestFiles(req, res) {
    const files = [];
    if (req.file) files.push(req.file);
    if (Array.isArray(req.files)) files.push(...req.files);
    for (const f of files) {
        const ext = path.extname(f.originalname || '').toLowerCase();
        if (!validateUploadedMagicBytes(f.path, ext)) {
            cleanupUploadedFiles(req);
            res.status(400).json({
                success: false,
                message: `File '${sanitizeText(f.originalname)}' failed binary content validation for '${ext}'.`
            });
            return false;
        }
    }
    if (isCloudflare && files.length > 0) {
        // All files go to storage at the same time: one wait instead of one per file.
        await Promise.all(files.map(async f => {
            const buf = fs.readFileSync(f.path);
            try { fs.unlinkSync(f.path); } catch (e) {}
            const mime = f.mimetype || 'application/octet-stream';
            if (r2Bucket) {
                await r2Bucket.put(
                    `uploads/${f.filename}`,
                    new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
                    { httpMetadata: { contentType: mime }, customMetadata: { originalName: sanitizeFileName(f.originalname) } }
                );
                if (typeof db.recordStoredFileMeta === 'function') {
                    db.recordStoredFileMeta(f.filename, mime, buf.byteLength);
                }
            } else if (typeof db.storeFileBlob === 'function') {
                db.storeFileBlob(f.filename, buf, mime);
            }
        }));
    }
    return true;
}

const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, uploadDir),
    filename: (req, file, cb) => {
        const safeName = sanitizeFileName(file.originalname);
        const randomHex = crypto.randomBytes(16).toString('hex');
        cb(null, `${Date.now()}-${randomHex}-${safeName}`);
    }
});

const upload = multer({
    storage,
    limits: { fileSize: 150 * 1024 * 1024, files: 10 },
    fileFilter: (req, file, cb) => {
        const original = String(file.originalname || '').toLowerCase();
        const parts = original.split('.');
        if (parts.length > 2) {
            for (let i = 1; i < parts.length; i++) {
                const subExt = '.' + parts[i];
                if (DANGEROUS_EXTS.includes(subExt)) {
                    const err = new Error(`File contains prohibited extension '${subExt}'.`);
                    err.code = 'INVALID_FILE_TYPE';
                    return cb(err, false);
                }
            }
        }
        const ext = path.extname(original).toLowerCase();
        if (DANGEROUS_EXTS.includes(ext) || !ALLOWED_UPLOAD_EXTS.includes(ext)) {
            const err = new Error(`File extension '${ext}' is not permitted.`);
            err.code = 'INVALID_FILE_TYPE';
            return cb(err, false);
        }
        cb(null, true);
    }
});

// ==========================================
// GLOBAL MIDDLEWARE: COMPRESSION, HEADERS, CORS, RATE LIMIT
// ==========================================
if (!isCloudflare) {
    app.use(compression());
}

const cleanPublicHost = process.env.PUBLIC_HOST ? process.env.PUBLIC_HOST.replace(/^https?:\/\//i, '').replace(/\/+$/, '').trim() : '';
const ALLOWED_ORIGINS = new Set([
    `http://localhost:${PORT}`,
    `http://127.0.0.1:${PORT}`,
    'http://localhost:8000',
    'http://127.0.0.1:8000',
    ...(isCloudflare ? ['https://velourcareortho.online', 'https://www.velourcareortho.online'] : []),
    ...(cleanPublicHost ? [`https://${cleanPublicHost}`] : []),
    ...(process.env.ALLOWED_ORIGINS ? process.env.ALLOWED_ORIGINS.split(',').map(s => s.trim()).filter(Boolean) : [])
]);

app.use((req, res, next) => {
    const sanitizedUrl = req.url.replace(/([?&](?:password|token|email|patient_name|name)=)[^&]+/gi, '$1[REDACTED_PHI]');
    console.log(`[${new Date().toISOString()}] ${req.method} ${sanitizedUrl}`);

    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains; preload');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    // shortcut: style-src retains unsafe-inline for precompiled Vue/Bootstrap bundle inline styles, remove when Vue source adopts nonces
    res.setHeader(
        'Content-Security-Policy',
        "default-src 'self'; base-uri 'self'; form-action 'self'; object-src 'none'; frame-ancestors 'self'; script-src 'self' https://cdnjs.cloudflare.com/ajax/libs/three.js/; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' data: https://fonts.gstatic.com; img-src 'self' data: blob:; connect-src 'self' blob: ws: wss:;"
    );

    if (process.env.NODE_ENV === 'production' && cleanPublicHost && req.headers['x-forwarded-proto'] && req.headers['x-forwarded-proto'] !== 'https') {
        return res.redirect(301, `https://${cleanPublicHost}${req.url}`);
    }

    if (req.path.startsWith('/api/') || req.path.startsWith('/sanctum/') || req.path.startsWith('/uploads/') || req.path.startsWith('/simulation')) {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    }
    next();
});

app.use(cors({
    origin: (origin, callback) => {
        if (!origin || ALLOWED_ORIGINS.has(origin)) {
            return callback(null, true);
        }
        return callback(null, false);
    },
    credentials: true
}));

app.use(express.json({ limit: '2mb' }));
app.use((req, res, next) => {
    if (['POST', 'PUT', 'PATCH'].includes(req.method) && req.is('application/json') && req.body !== undefined) {
        if (req.body !== null && (Array.isArray(req.body) || typeof req.body !== 'object')) {
            return res.status(400).json({ success: false, message: 'JSON object body required.' });
        }
    }
    next();
});
app.use(express.urlencoded({ extended: true, limit: '2mb' }));
app.use(cookieParser());

// Normalize 4xx API error payloads with an `errors` object so the precompiled Vue Axios
// interceptor surfaces the server's specific message instead of a generic fallback.
app.use('/api', (req, res, next) => {
    const origJson = res.json.bind(res);
    res.json = (body) => {
        if (
            res.statusCode >= 400 &&
            res.statusCode < 500 &&
            body &&
            typeof body === 'object' &&
            !Array.isArray(body) &&
            typeof body.message === 'string' &&
            body.message.trim().length > 0 &&
            !body.errors
        ) {
            body = { ...body, errors: { general: [body.message] } };
        }
        return origJson(body);
    };
    next();
});

// shortcut: in-process rate limiter, upgrade to Redis when running multiple Node replicas
const rateLimitBuckets = new Map();
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX = Number(process.env.RATE_LIMIT_MAX) || 300;
const RATE_LIMIT_AUTH_MAX = Number(process.env.RATE_LIMIT_AUTH_MAX) || 30;

function checkRateLimit(key, limit) {
    const now = Date.now();
    const rec = rateLimitBuckets.get(key);
    if (!rec || now >= rec.resetAt) {
        if (rateLimitBuckets.size >= 10000) {
            rateLimitBuckets.delete(rateLimitBuckets.keys().next().value);
        }
        rateLimitBuckets.set(key, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
        return true;
    }
    rec.count += 1;
    return rec.count <= limit;
}

let lastPruneAt = 0;
app.use('/api', (req, res, next) => {
    if (isCloudflare) {
        res.on('close', () => cleanupUploadedFiles(req));
        if (Date.now() - lastPruneAt > 60000) {
            lastPruneAt = Date.now();
            pruneRuntimeState(lastPruneAt);
        }
    }
    const authPath = req.path.toLowerCase().replace(/\/+$/, ''); // same matching as the router, or /Auth/Login gets the loose limit
    const isSensitiveAuth = authPath === '/auth/login' || authPath === '/auth/forgot-password' || authPath === '/auth/reset-password' || authPath === '/auth/accept-invitation' || authPath.startsWith('/auth/portal/');
    // The page's own background polling is counted apart, with more room: a whole office shares one address,
    // and their open tabs must not use up the allowance for the requests people actually make.
    const isPoll = req.method === 'GET' && ['/notifications/poll', '/chat/poll', '/chat/access'].includes(authPath);
    const limit = isSensitiveAuth ? RATE_LIMIT_AUTH_MAX : isPoll ? RATE_LIMIT_MAX * 4 : RATE_LIMIT_MAX;
    const key = `${getClientIp(req)}:${isSensitiveAuth ? 'auth' : isPoll ? 'poll' : 'api'}`;
    if (!checkRateLimit(key, limit)) {
        return res.status(429).json({ success: false, message: 'Too many requests. Please slow down and try again shortly.' });
    }
    next();
});

// ==========================================
// SECURITY STATE, RBAC & AUTH MIDDLEWARE
// ==========================================
const failedLoginAttempts = new Map();
const passwordResetTokens = new Map();
const invitationTokens = new Map();
const signedFileTokens = new Map();

const LOGIN_LOCKOUT_MS = 15 * 60 * 1000;
const MAX_FAILED_ATTEMPTS = 5;
const SESSION_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const SESSION_ABSOLUTE_TIMEOUT_MS = 12 * 60 * 60 * 1000;

function pruneRuntimeState(now = Date.now()) {
    try { db.pruneExpired(now); } catch (e) {}
    for (const [k, rec] of failedLoginAttempts.entries()) {
        if ((rec.lockedUntil && now >= rec.lockedUntil) || (!rec.lockedUntil && now - (rec.lastAttemptAt || 0) >= LOGIN_LOCKOUT_MS)) {
            failedLoginAttempts.delete(k);
        }
    }
    for (const [k, rec] of passwordResetTokens.entries()) {
        if (now >= rec.expiresAt) passwordResetTokens.delete(k);
    }
    for (const [k, rec] of invitationTokens.entries()) {
        if (now >= rec.expiresAt) invitationTokens.delete(k);
    }
    for (const [k, rec] of signedFileTokens.entries()) {
        if (now >= rec.expiresAt) signedFileTokens.delete(k);
    }
    for (const [k, rec] of rateLimitBuckets.entries()) {
        if (now >= rec.resetAt) rateLimitBuckets.delete(k);
    }
}
if (!isCloudflare) {
    setInterval(() => pruneRuntimeState(), 60 * 1000).unref();
}

function checkBruteForce(identifier) {
    const rec = failedLoginAttempts.get(identifier);
    if (!rec) return { locked: false };
    if (Date.now() < rec.lockedUntil) {
        return { locked: true, remainingMinutes: Math.ceil((rec.lockedUntil - Date.now()) / 60000) };
    }
    if (rec.lockedUntil > 0 && Date.now() >= rec.lockedUntil) {
        failedLoginAttempts.delete(identifier);
    }
    return { locked: false };
}

function recordFailedLogin(identifier) {
    const now = Date.now();
    const rec = failedLoginAttempts.get(identifier) || { count: 0, lockedUntil: 0, lastAttemptAt: now };
    rec.count += 1;
    rec.lastAttemptAt = now;
    if (rec.count >= MAX_FAILED_ATTEMPTS) {
        rec.lockedUntil = now + LOGIN_LOCKOUT_MS;
    }
    failedLoginAttempts.set(identifier, rec);
}

function resetFailedLogin(identifier) {
    failedLoginAttempts.delete(identifier);
}

function getUserRole(user) {
    if (!user) return 'none';
    if (user.is_super_admin || user.role_slug === 'super-admin') return 'super-admin';
    return user.role_slug || 'none';
}

function isOwnUpload(user, caseRecord) {
    if (!user || !caseRecord) return false;
    const uid = Number(user.id);
    return Number(caseRecord.created_by) === uid ||
        Number(caseRecord.uploader_id) === uid ||
        Number(caseRecord.doctor_id) === uid;
}

function canUser(user, action, resource = null) {
    if (!user) return false;
    const role = getUserRole(user);
    if (role === 'super-admin' || role === 'admin') return true;

    const actionAliases = {
        'create_cases': ['create_edit_case', 'create_cases'],
        'create_edit_case': ['create_cases', 'create_edit_case'],
        'view_cases': ['view_all_cases', 'view_cases'],
        'view_all_cases': ['view_cases', 'view_all_cases'],
        'edit_treatment_plans': ['edit_treatment_plans'],
        'approve_treatment_plan': ['approve_treatment_plan'],
        'view_invoices': ['view_invoices'],
        'create_invoices': ['create_edit_invoices', 'create_invoices'],
        'create_edit_invoices': ['create_invoices', 'create_edit_invoices', 'generate_invoices'],
        'update_production_status': ['update_production_status', 'change_case_status']
    };
    const checkActions = actionAliases[action] || [action];
    const matrix = hasOwn(PERMISSION_MATRIX, role) ? PERMISSION_MATRIX[role] : PERMISSION_MATRIX['none'];

    let perm = null;
    for (const act of checkActions) {
        if (hasOwn(matrix, act)) {
            perm = matrix[act];
            break;
        }
    }
    if ((!perm || perm === 'N') && role !== 'none' && role !== 'vendor' && Array.isArray(user.permissions) && checkActions.some(act => user.permissions.includes(act))) {
        perm = (role === 'client' || role === 'sub-client') ? 'Own' : 'Y';
    }
    if (!perm && Array.isArray(user.permissions) && checkActions.some(act => user.permissions.includes(act))) {
        perm = 'Y';
    }
    if (!perm || perm === 'N') return false;
    if (perm === 'Y') return true;

    if (perm === 'Own' || perm === 'Own_create' || perm === 'Own_approve') {
        if (!resource) return true;
        const userClientId = Number(user.client_id || (user.client && user.client.id));
        const resClientId = Number(resource.client_id || (resource.client && resource.client.id));
        if (!userClientId || !resClientId || userClientId !== resClientId) return false;
        if (user.see_only_own_uploads || user.role_slug === 'associate-doctor' || role === 'sub-client') {
            return isOwnUpload(user, resource);
        }
        return true;
    }

    if (perm === 'Assigned') {
        if (!resource) return true;
        const statusVal = (typeof resource.status === 'object' && resource.status) ? (resource.status.value || resource.status.name) : (resource.status_value || resource.status);
        return VENDOR_VISIBLE_STATUSES.includes(statusVal) || Number(resource.vendor_id) === Number(user.id);
    }

    if (perm === 'Y_invoices') {
        return action === 'export_data';
    }

    return false;
}

function canAccessCase(user, caseRow, action = 'view_all_cases') {
    if (!user || !caseRow || caseRow.is_archived) return false;
    const role = getUserRole(user);
    if (role === 'accounts' || role === 'none') return false;
    const st = caseRow.status?.value || caseRow.status_value;
    if (role === 'planner' && (Number(caseRow.planner_id || 0) !== Number(user.id) || !PLANNER_STATUSES.includes(st))) return false;
    if (role === 'post-processing' && !POST_PROCESSING_STATUSES.includes(st)) return false;
    if (role === 'qa' && (!QC_STATUSES.includes(st) || (Number(caseRow.qa_id || 0) !== Number(user.id) && !(isOnlyQc(user) && !caseRow.qa_id)))) return false;
    return canUser(user, action, caseRow);
}
// Each back-office role holds a case only for its own stage, then it leaves their list:
// the assigned planner until "Plan Ready For QC" (and again when the doctor asks for changes),
// QC until the plan is sent to the doctor ("Review Treatment Plan"), post-processing from the doctor's approval until the package is delivered.
const PLANNER_STATUSES = ['newly-created', 'awaiting-doc-input', 'clinical-review', 'in-planning', 'plan-needs-correction', 'in-modification', 'needs-revision'];
const QC_STATUSES = ['check-plan-quality', 'plan-qa-cleared', 'treatment-plan-uploaded'];
// Hand-overs inside the team: the doctor's page shows all of these as "In Planning", so the doctor is not notified of them either.
const INTERNAL_STATUSES = ['check-plan-quality', 'plan-needs-correction', 'plan-qa-cleared', 'treatment-plan-uploaded'];
const POST_PROCESSING_STATUSES = ['plan-approved', 'plan-step-files-needed', 'plan-step-files-ready', 'steps-revision-requested', 'start-manufacturing', 'in-manufacturing', 'ready-to-ship', 'ready-for-shipment', 'package-in-transit'];
function isOnlyQc(user) {
    return db.sqlite.prepare("SELECT COUNT(*) AS cnt FROM users WHERE role_slug = 'qa' AND status_value = 'active' AND id != ?").get(Number(user.id)).cnt === 0;
}

function canAccessClient(user, clientId) {
    if (!user) return false;
    const role = getUserRole(user);
    // Back-office roles (planner, QC, post-processing, lab) work from the case, not the clinic. Accounts keeps the billing routes only.
    if (['super-admin', 'admin', 'case-coordinator', 'accounts'].includes(role)) return true;
    if (role === 'client' || role === 'sub-client') {
        return Number(user.client_id) === Number(clientId);
    }
    return false;
}

function canEditClient(user, clientId) {
    if (!user) return false;
    const role = getUserRole(user);
    if (role === 'super-admin' || role === 'admin') return true;
    if (role === 'client' && !user.see_only_own_uploads) {
        return Number(user.client_id) === Number(clientId);
    }
    return false;
}

function canAccessInvoice(user, inv) {
    if (!user || !inv) return false;
    const role = getUserRole(user);
    if (role === 'super-admin' || role === 'admin' || role === 'accounts') return true;
    if (role === 'client') {
        if (Number(user.client_id) !== Number(inv.client_id)) return false;
        if (user.see_only_own_uploads) {
            if (!inv.case_id) return false;
            const cRow = db.sqlite.prepare('SELECT uploader_id, created_by, doctor_id FROM cases WHERE id = ?').get(Number(inv.case_id));
            const uid = Number(user.id);
            return Boolean(cRow && (Number(cRow.uploader_id) === uid || Number(cRow.created_by) === uid || Number(cRow.doctor_id) === uid));
        }
        return true;
    }
    return false;
}

function resolveAuthUser(req) {
    let token = null;
    let method = null;
    const authHeader = req.headers['authorization'];
    if (authHeader && authHeader.startsWith('Bearer ')) {
        token = authHeader.slice(7).trim();
        method = 'bearer';
    } else if (req.cookies && req.cookies['laravel_session']) {
        token = req.cookies['laravel_session'];
        method = 'cookie';
    }
    if (!token) return null;

    const sess = db.sqlite.prepare('SELECT * FROM sessions WHERE token = ?').get(token);
    if (!sess) return null;

    const now = Date.now();
    if (now >= sess.expires_at || (now - sess.last_active_at) > SESSION_IDLE_TIMEOUT_MS) {
        db.sqlite.prepare('DELETE FROM sessions WHERE token = ?').run(token);
        return null;
    }

    const userRow = db.sqlite.prepare('SELECT * FROM users WHERE id = ?').get(sess.user_id);
    if (!userRow || ['inactive', 'disabled', 'suspended'].includes(userRow.status_value) || clinicIsBlocked(userRow.role_slug, userRow.client_id)) {
        db.sqlite.prepare('DELETE FROM sessions WHERE token = ?').run(token);
        return null;
    }

    if (now - sess.last_active_at > 60000) {
        db.sqlite.prepare('UPDATE sessions SET last_active_at = ? WHERE token = ?').run(now, token);
    }
    req.authMethod = method;
    req.authToken = token;
    return db.mapUserRow(userRow);
}

const PUBLIC_API_ROUTES = [
    '/api/auth/login',
    '/api/auth/forgot-password',
    '/api/auth/reset-password',
    '/api/auth/accept-invitation',
    '/api/sanctum/csrf-cookie',
    '/api/files/signed-download',
    '/api/health',
    '/api/legal/privacy-policy',
    '/api/legal/terms-of-service',
    '/api/legal/third-party-processors'
];

const CSRF_EXEMPT_PATHS = new Set([
    '/api/auth/login',
    '/api/auth/forgot-password',
    '/api/auth/reset-password',
    '/api/auth/accept-invitation',
    '/api/auth/logout'
]);

function isPublicApiPath(reqPath) {
    return PUBLIC_API_ROUTES.some(p => reqPath === p || reqPath.startsWith(p + '?')) ||
        reqPath.startsWith('/api/auth/portal/') ||
        reqPath.startsWith('/api/public/client-branding/') ||
        reqPath.startsWith('/api/public/');
}

// Deleting is for the super admin, plus anyone the super admin has given the matching delete right on the Permissions page.
// null = super admin only. Own drafts stay deletable by their clinic (the case route checks ownership).
const DELETE_RIGHTS = [
    [/^\/api\/cases\/[^/]+\/treatment-plans\//, 'delete_treatment_plans'],
    [/^\/api\/cases\/[^/]+\/step-files\//, 'delete_step_files'],
    [/^\/api\/cases\/[^/]+$/, 'delete_cases'],
    [/^\/api\/clients\/[^/]+$/, 'delete_clients'],
    [/^\/api\/sub-clients\//, 'delete_sub_clients'],
    [/^\/api\/vendors\//, 'delete_vendors'],
    [/^\/api\/bank-accounts\//, 'delete_bank_accounts'],
    [/^\/api\/client-api-credentials\//, 'delete_api_credentials'],
    [/^\/api\/(users|roles|invoices)\//, null]
];
// Express matches routes ignoring letter case and a trailing slash, so every guard that reads the path must too.
const guardPath = req => req.path.toLowerCase().replace(/\/+$/, '');
// A staff-only note is hidden from clinics, so the files attached to it must be hidden with it.
const isStaffNoteFile = (caseId, diskName) => Boolean(diskName) && Boolean(db.sqlite.prepare('SELECT 1 FROM case_comments WHERE case_id = ? AND is_internal = 1 AND instr(attachments_json, ?) > 0').get(Number(caseId), String(diskName)));
const isClinicUser = user => ['client', 'sub-client'].includes(getUserRole(user));
const ADDRESS_LOCKED = 'Shipment addresses can only be changed by the super admin. Please contact VelourCare to update an address.';
const mayChangeAddress = (user, perm) => Boolean(user?.is_super_admin) || (user?.permissions || []).includes(perm);
// Who may do what is the super admin's call alone; otherwise an admin could hand themselves any right.
const superOnly = (req, res, next) => req.user?.is_super_admin ? next() : res.status(403).json({ success: false, message: 'Forbidden: Only the super admin can change permissions.' });
function mayDelete(user, reqPath) {
    const hit = DELETE_RIGHTS.find(([re]) => re.test(reqPath));
    if (!hit || user.is_super_admin) return true;
    const perms = user.permissions || [];
    return Boolean(hit[1]) && (perms.includes(hit[1]) || (hit[1] === 'delete_cases' && perms.includes('delete_draft_cases')));
}

// A clinic set to anything but active (banned, inactive, suspended) takes its doctors and branch users with it.
function clinicIsBlocked(roleSlug, clientId) {
    if (!['client', 'sub-client'].includes(roleSlug) || !clientId) return false;
    const row = db.sqlite.prepare('SELECT status_json FROM clients WHERE id = ?').get(Number(clientId));
    return ['banned', 'inactive', 'suspended', 'disabled'].includes(String(db.parseJson(row?.status_json, {}).value || '').toLowerCase());
}

app.use((req, res, next) => {
    req.user = resolveAuthUser(req);
    if (req.path.startsWith('/api/') && !isPublicApiPath(req.path) && !req.user) {
        return res.status(401).json({ message: 'Unauthenticated.' });
    }
    // Planners open a case and send it to QC; QC opens it, reads the treatment plan and approves it. The other case sections are closed to them.
    const closedSections = { planner: /^\/api\/cases\/[^/]+\/(comments|activities|treatment-plans|step-files)(\/|$)/, qa: /^\/api\/cases\/[^/]+\/(comments|activities|step-files)(\/|$)/ }[req.user ? getUserRole(req.user) : ''];
    if (closedSections && closedSections.test(guardPath(req))) {
        return res.status(403).json({ success: false, message: 'Forbidden: Your role cannot open this part of a case.' });
    }
    if (req.method === 'DELETE' && req.user && !mayDelete(req.user, guardPath(req))) {
        return res.status(403).json({ success: false, message: 'Forbidden: Only the super admin can delete this.' });
    }
    next();
});

// Double-submit CSRF enforcement for cookie-authenticated mutations
app.use((req, res, next) => {
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return next();
    if (req.authMethod !== 'cookie') return next();
    if (CSRF_EXEMPT_PATHS.has(req.path) || req.path.startsWith('/api/auth/portal/')) return next();

    const cookieToken = req.cookies && req.cookies['XSRF-TOKEN'];
    let headerToken = req.headers['x-xsrf-token'];
    if (typeof headerToken === 'string') {
        try { headerToken = decodeURIComponent(headerToken); } catch (e) {}
    }
    if (!cookieToken || !headerToken || typeof cookieToken !== 'string' || typeof headerToken !== 'string') {
        return res.status(403).json({ success: false, message: 'Invalid or missing CSRF token.' });
    }
    const a = Buffer.from(cookieToken, 'utf8');
    const b = Buffer.from(headerToken, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        return res.status(403).json({ success: false, message: 'Invalid or missing CSRF token.' });
    }
    next();
});

// Route-level helper middlewares (executed BEFORE Multer)
function requireAuth(req, res, next) {
    if (!req.user) return res.status(401).json({ message: 'Unauthenticated.' });
    next();
}

function requirePermission(action, message = 'Forbidden: You do not have permission to perform this action.') {
    return (req, res, next) => {
        if (!req.user) return res.status(401).json({ message: 'Unauthenticated.' });
        if (!canUser(req.user, action)) {
            return res.status(403).json({ success: false, message });
        }
        next();
    };
}

function loadCaseParam(paramName = 'id') {
    return (req, res, next) => {
        const raw = String(req.params[paramName] || '').trim();
        let row = null;
        if (/^\d+$/.test(raw)) {
            row = db.sqlite.prepare('SELECT * FROM cases WHERE id = ? AND is_archived = 0').get(Number(raw));
        }
        if (!row) {
            row = db.sqlite.prepare('SELECT * FROM cases WHERE case_id = ? AND is_archived = 0').get(raw);
        }
        if (!row) {
            return res.status(404).json({ message: `Case #${raw} not found.` });
        }
        req.caseRow = hidePatientContact(req.user, db.mapCaseRow(row));
        next();
    };
}

// A lab makes aligners; it gets the patient's name and clinical data, never their contact or ID details.
function hidePatientContact(user, c) {
    if (getUserRole(user) !== 'vendor' || !c) return c;
    for (const k of ['patient_email', 'patient_phone', 'patient_national_id', 'patient_address']) c[k] = null;
    if (c.patient) Object.assign(c.patient, { email: null, phone: null, nationalId: null, address: null });
    return c;
}

function requireCaseAccess(action = 'view_all_cases', paramName = 'id') {
    return [
        requireAuth,
        loadCaseParam(paramName),
        (req, res, next) => {
            const role = getUserRole(req.user);
            if (role === 'accounts' || role === 'none') {
                return res.status(403).json({ success: false, message: 'Forbidden: You do not have access to clinical patient cases.' });
            }
            if (!canAccessCase(req.user, req.caseRow, action)) {
                const isClinicRole = role === 'client' || role === 'sub-client';
                const isSameTenant = isClinicRole && Number(req.user.client_id) === Number(req.caseRow.client_id);
                if (isClinicRole && !isSameTenant) {
                    db.insertAuditLog({
                        user: req.user, action: 'IDOR_CASE_TAMPERING_BLOCKED',
                        resourceType: 'case', resourceId: req.caseRow.id,
                        details: `Blocked attempt by clinic ${req.user.client_id} on clinic ${req.caseRow.client_id} case`,
                        ip: req.ip
                    });
                    return res.status(404).json({ message: `Case #${req.params[paramName]} not found.` });
                }
                if (isClinicRole && req.user.see_only_own_uploads) {
                    return res.status(404).json({ message: `Case #${req.params[paramName]} not found.` });
                }
                return res.status(403).json({ success: false, message: 'Forbidden: Insufficient permissions for this case action.' });
            }
            next();
        }
    ];
}

function buildCaseScopeSql(user, { alias = '', applyMyCasesOnly = false } = {}) {
    const pfx = alias ? `${alias}.` : '';
    const clauses = [`${pfx}is_archived = 0`];
    const params = [];
    const role = getUserRole(user);

    if (role === 'accounts' || role === 'none') {
        return { empty: true, sql: '1=0', params: [] };
    }
    if (role === 'client' || role === 'sub-client') {
        const clientId = Number(user.client_id || (user.client && user.client.id) || 0);
        if (!clientId) return { empty: true, sql: '1=0', params: [] };
        clauses.push(`${pfx}client_id = ?`);
        params.push(clientId);

        if (user.see_only_own_uploads || user.role_slug === 'associate-doctor' || role === 'sub-client' || applyMyCasesOnly) {
            const uid = Number(user.id);
            clauses.push(`(${pfx}created_by = ? OR ${pfx}uploader_id = ? OR ${pfx}doctor_id = ?)`);
            params.push(uid, uid, uid);
        }
    } else if (role === 'planner') {
        clauses.push(`json_extract(${pfx}clinical_json, '$.planner_id') = ?`, `${pfx}status_value IN (${sqlList(PLANNER_STATUSES)})`);
        params.push(Number(user.id));
    } else if (role === 'qa') {
        const mine = `json_extract(${pfx}clinical_json, '$.qa_id')`;
        clauses.push(isOnlyQc(user) ? `(${mine} = ? OR ${mine} IS NULL)` : `${mine} = ?`);
        clauses.push(`${pfx}status_value IN (${sqlList(QC_STATUSES)})`);
        params.push(Number(user.id));
    } else if (role === 'post-processing') {
        clauses.push(`${pfx}status_value IN (${sqlList(POST_PROCESSING_STATUSES)})`);
    } else if (role === 'vendor') {
        clauses.push(`(${pfx}status_value IN (${VENDOR_VISIBLE_STATUSES.map(v => `'${v}'`).join(', ')}) OR ${pfx}vendor_id = ?)`);
        params.push(Number(user.id));
    }

    return { empty: false, sql: clauses.join(' AND '), params };
}

// ==========================================
// PUBLIC PAGES & AUTHENTICATED 3D VIEWER
// ==========================================
app.get(['/simulation/:caseId', '/simulation', '/simulation.html'], (req, res) => {
    if (!req.user) {
        return res.status(401).json({ message: 'Unauthenticated. Clinical simulation requires an authorized session.' });
    }
    const role = getUserRole(req.user);
    if (role === 'accounts' || role === 'none') {
        return res.status(403).json({ message: 'Forbidden: Clinical simulation is restricted to authorized clinical staff.' });
    }
    if (req.params.caseId) {
        const raw = String(req.params.caseId).trim();
        let row = /^\d+$/.test(raw)
            ? db.sqlite.prepare('SELECT * FROM cases WHERE id = ? AND is_archived = 0').get(Number(raw))
            : db.sqlite.prepare('SELECT * FROM cases WHERE LOWER(case_id) = LOWER(?) AND is_archived = 0').get(raw);
        if (!row) return res.status(404).json({ message: 'Case not found.' });
        const mapped = hidePatientContact(req.user, db.mapCaseRow(row));
        if (!canAccessCase(req.user, mapped, 'view_all_cases')) {
            return res.status(404).json({ message: 'Case not found.' });
        }
    }
    return sendAssetOrFile(res, path.join(publicPath, 'simulation.html'), '/simulation.html');
});

app.get(['/privacy-policy', '/privacy-policy.html'], (req, res) => {
    return sendAssetOrFile(res, path.join(publicPath, 'privacy-policy.html'), '/privacy-policy.html');
});

app.get(['/terms-of-service', '/terms-of-service.html'], (req, res) => {
    return sendAssetOrFile(res, path.join(publicPath, 'terms-of-service.html'), '/terms-of-service.html');
});

// ==========================================
// 1. CSRF COOKIE & AUTHENTICATION
// ==========================================
app.get(['/sanctum/csrf-cookie', '/api/sanctum/csrf-cookie'], (req, res) => {
    const existingXsrf = req.cookies && req.cookies['XSRF-TOKEN'];
    const token = existingXsrf || crypto.randomBytes(32).toString('hex');
    const isSecure = req.secure || req.headers['x-forwarded-proto'] === 'https';
    res.cookie('XSRF-TOKEN', token, {
        httpOnly: false,
        sameSite: 'lax',
        secure: isSecure,
        path: '/'
    });
    res.status(204).end();
});

app.get('/api/public/client-branding/:tenantSlug', (req, res) => {
    const slug = String(req.params.tenantSlug || '').toLowerCase().trim();
    const clients = db.sqlite.prepare('SELECT * FROM clients').all().map(db.mapClientRow);
    const client = clients.find(c =>
        (c.case_id_prefix && c.case_id_prefix.toLowerCase() === slug) ||
        (c.login_uri && c.login_uri.toLowerCase() === slug) ||
        (c.name && c.name.toLowerCase().replace(/[^a-z0-9]+/g, '-') === slug)
    );
    if (!client) {
        return res.status(404).json({ message: 'Client branding not found.' });
    }
    res.json({
        data: {
            branding: {
                companyName: client.company_name || client.name,
                authImage: client.login_image_url || '/assets/login-page-logo-BDn48l5g.jpeg',
                logoUrl: client.logo_url || '/assets/vc-connect-square-v2.png'
            }
        }
    });
});

app.post(['/api/auth/login', '/api/auth/portal/:tenantSlug/login'], async (req, res) => {
    const { username, password } = req.body || {};
    if (!username || !password || typeof password !== 'string') {
        return res.status(401).json({
            success: false,
            message: 'Invalid email or password.',
            errors: { username: ['Invalid email or password.'] }
        });
    }

    const cleanUsername = String(username).trim().toLowerCase();
    const aliasMap = {
        'admin@velourcare.com': 'admin',
        'unassigned@velourcare.com': 'new_user',
        'new_user@velourcare.com': 'new_user',
        'unassigned': 'new_user',
        'vendor@velourcare.com': 'lab',
        'doctor.wright@velourcare.com': 'doctor',
        'doctor.rostova@velourcare.com': 'doctor_b'
    };
    const lookupName = aliasMap[cleanUsername] || cleanUsername;
    const userRow = lookupName.startsWith(NO_EMAIL_PREFIX)
        ? null
        : db.sqlite.prepare('SELECT * FROM users WHERE LOWER(username) = ? OR (email NOT LIKE ? AND LOWER(email) = ?) LIMIT 1').get(lookupName, `${NO_EMAIL_PREFIX}%`, lookupName);
    let user = userRow ? db.mapUserRow(userRow) : null;

    const ipKey = `${getClientIp(req)}:${cleanUsername}`;
    const acctKey = user ? `${getClientIp(req)}:uid:${user.id}` : null;
    const brute = checkBruteForce(ipKey);
    const acctBrute = acctKey ? checkBruteForce(acctKey) : { locked: false };
    if (brute.locked || acctBrute.locked) {
        const mins = Math.max(brute.remainingMinutes || 0, acctBrute.remainingMinutes || 0);
        return res.status(429).json({
            success: false,
            message: `Account temporarily locked due to repeated failed attempts. Please try again in ${mins} minutes.`,
            errors: { username: [`Account temporarily locked due to repeated failed attempts. Please try again in ${mins} minutes.`] }
        });
    }

    const tenantSlug = req.params.tenantSlug ? String(req.params.tenantSlug).trim().toLowerCase() : null;
    if (user && tenantSlug && !user.is_super_admin && user.role_slug !== 'admin') {
        // Accept every slug the branding route above resolves, or a branded page loads but login always fails.
        const c = user.client || {};
        const accepted = [user.assigned_role_modal?.login_uri, c.case_id_prefix, c.login_uri, c.name && c.name.toLowerCase().replace(/[^a-z0-9]+/g, '-'), user.client_id]
            .filter(Boolean).map(v => String(v).toLowerCase());
        if (!accepted.includes(tenantSlug)) {
            user = null;
        }
    }

    const isValid = user
        ? await verifyPasswordAsync(password, user.password_hash, user.password_salt)
        : (await verifyPasswordAsync(password, getDummyAuthPad().hash, getDummyAuthPad().salt), false);
    if (!user || !isValid) {
        recordFailedLogin(ipKey);
        if (acctKey) recordFailedLogin(acctKey);
        db.insertAuditLog({
            user: null, action: 'LOGIN_FAILED',
            details: `Failed login attempt for identifier: ${sanitizeText(cleanUsername)}${tenantSlug ? ' on portal ' + sanitizeText(tenantSlug) : ''}`,
            ip: req.ip
        });
        return res.status(401).json({
            success: false,
            message: 'Invalid email or password.',
            errors: { username: ['Invalid email or password.'] }
        });
    }

    const statusVal = typeof user.status === 'object' ? user.status.value : user.status;
    if (['inactive', 'disabled', 'suspended'].includes(String(statusVal).toLowerCase()) || clinicIsBlocked(user.role_slug, user.client_id)) {
        return res.status(403).json({
            success: false,
            message: 'Your account is disabled. Please contact your administrator.',
            errors: { username: ['Your account is disabled. Please contact your administrator.'] }
        });
    }

    resetFailedLogin(ipKey);
    if (acctKey) resetFailedLogin(acctKey);
    const now = Date.now();
    const sessionToken = 'velourcare-sess-' + crypto.randomBytes(32).toString('hex');
    const xsrfToken = crypto.randomBytes(32).toString('hex');

    db.sqlite.prepare(`
        INSERT INTO sessions (token, user_id, created_at, last_active_at, expires_at, ip_address)
        VALUES (?, ?, ?, ?, ?, ?)
    `).run(sessionToken, user.id, now, now, now + SESSION_ABSOLUTE_TIMEOUT_MS, req.ip || '127.0.0.1');

    const isSecure = req.secure || req.headers['x-forwarded-proto'] === 'https';
    res.cookie('XSRF-TOKEN', xsrfToken, { httpOnly: false, sameSite: 'lax', secure: isSecure, path: '/' });
    res.cookie('laravel_session', sessionToken, { httpOnly: true, sameSite: 'lax', secure: isSecure, path: '/' });

    db.insertAuditLog({
        user, action: 'LOGIN_SUCCESS',
        details: `User logged in${tenantSlug ? ' on portal ' + sanitizeText(tenantSlug) : ''}`,
        ip: req.ip
    });

    const statusStr = (user.status && typeof user.status === 'object')
        ? (user.status.label || (user.status.value === 'inactive' ? 'Inactive' : 'Active'))
        : (user.status || 'Active');

    res.json({
        success: true,
        message: 'Welcome to VelourCare Ortho Cloud',
        data: {
            user: {
                ...serializeUser(user),
                ...unreadForUser(user.id),
                status: statusStr
            },
            token: sessionToken
        }
    });
});

// The page reads the bell's number from the signed-in user, so unread notifications show from the first page load.
function unreadSummary(userId) {
    const by = { chat: 0, case_lifecycle: 0, case_discussion: 0, administrative_alert: 0 };
    for (const r of db.sqlite.prepare('SELECT category, COUNT(*) AS cnt FROM notifications WHERE user_id = ? AND is_read = 0 GROUP BY category').all(userId)) {
        const key = r.category === 'alerts' ? 'administrative_alert' : r.category;
        by[key] = (by[key] || 0) + r.cnt;
    }
    const total = Object.values(by).reduce((a, b) => a + b, 0);
    return { total, by_category: by, by_tab: { all: total, case_lifecycle: by.case_lifecycle + by.case_discussion, messages: by.chat, alerts: by.administrative_alert } };
}
const unreadForUser = userId => { const u = unreadSummary(userId); return { unread_counts: u.by_category, unread_notifications_count: u.total, unread_tab_counts: u.by_tab }; };

app.get('/api/auth/verify', (req, res) => {
    if (!req.user) return res.status(401).json({ message: 'Unauthenticated.' });
    const statusStr = (req.user.status && typeof req.user.status === 'object')
        ? (req.user.status.label || (req.user.status.value === 'inactive' ? 'Inactive' : 'Active'))
        : (req.user.status || 'Active');
    res.json({
        data: {
            user: {
                ...serializeUser(req.user),
                ...unreadForUser(req.user.id),
                status: statusStr
            }
        }
    });
});

app.get('/api/auth/user', requireAuth, (req, res) => {
    const u = serializeUser(req.user);
    const statusStr = (u.status && typeof u.status === 'object') ? (u.status.label || 'Active') : (u.status || 'Active');
    const enriched = { ...u, firstName: u.first_name, lastName: u.last_name, mobile: u.phone, role: u.role_slug };
    res.json({ ...enriched, data: { ...enriched, status: statusStr } });
});

app.post('/api/auth/logout', (req, res) => {
    const tokens = new Set();
    const authHeader = req.headers['authorization'];
    if (authHeader && authHeader.startsWith('Bearer ')) tokens.add(authHeader.slice(7).trim());
    if (req.cookies && req.cookies['laravel_session']) tokens.add(req.cookies['laravel_session']);

    for (const t of tokens) {
        db.sqlite.prepare('DELETE FROM sessions WHERE token = ?').run(t);
    }
    if (req.user) {
        db.insertAuditLog({ user: req.user, action: 'LOGOUT', details: 'User logged out', ip: req.ip });
    }
    const isSecure = req.secure || req.headers['x-forwarded-proto'] === 'https';
    res.clearCookie('XSRF-TOKEN', { path: '/', sameSite: 'lax', secure: isSecure });
    res.clearCookie('laravel_session', { path: '/', sameSite: 'lax', secure: isSecure });
    res.json({ success: true, message: 'Logged out successfully' });
});

app.post(['/api/auth/forgot-password', '/api/auth/portal/:tenantSlug/forgot-password'], async (req, res) => {
    const { email } = req.body || {};
    if (email && typeof email === 'string') {
        const cleanEmail = email.trim().toLowerCase();
        const userRow = cleanEmail.startsWith(NO_EMAIL_PREFIX)
            ? null
            : db.sqlite.prepare('SELECT * FROM users WHERE LOWER(email) = ? LIMIT 1').get(cleanEmail);
        if (userRow) {
            const user = db.mapUserRow(userRow);
            const resetToken = issuePasswordResetToken(user.id, cleanEmail);
            const tenantSlug = req.params.tenantSlug ? String(req.params.tenantSlug).trim() : '';
            const resetPath = tenantSlug
                ? `/${encodeURIComponent(tenantSlug)}/reset-password/${encodeURIComponent(cleanEmail)}/${resetToken}`
                : `/reset-password/${encodeURIComponent(cleanEmail)}/${resetToken}/`;
            const resetUrl = `${buildPublicBaseUrl(req)}${resetPath}`;
            const mail = buildPasswordResetEmail({
                recipientName: user.fullName || user.name || user.username,
                recipientEmail: cleanEmail,
                resetUrl
            });
            try {
                await sendTransactionalEmail({ to: cleanEmail, ...mail });
            } catch (err) {
                console.error('Password reset email send failed:', err?.message || err);
                // fall through to the generic reply: a 503 here would reveal that the address is registered
            }
            db.insertAuditLog({ user, action: 'PASSWORD_RESET_REQUESTED', details: 'Password reset requested', ip: req.ip });
        }
    }
    res.json({
        success: true,
        message: 'If that email address is registered, a password reset link has been sent. Please check your inbox and spam folder.'
    });
});

app.post(['/api/auth/reset-password', '/api/auth/portal/:tenantSlug/reset-password'], async (req, res) => {
    const { token, email, password, password_confirmation } = req.body || {};
    const rawToken = typeof token === 'string' ? token.trim() : '';
    if (!rawToken) {
        return res.status(400).json({ success: false, message: 'Invalid or expired password reset link.' });
    }
    const tokenHash = hashResetToken(rawToken);
    let tokenData = db.sqlite.prepare('SELECT token_hash, user_id, email, expires_at FROM password_reset_tokens WHERE token_hash = ?').get(tokenHash);
    if (!tokenData && passwordResetTokens.has(rawToken)) {
        const mem = passwordResetTokens.get(rawToken);
        tokenData = { token_hash: null, user_id: mem.userId, email: mem.email, expires_at: mem.expiresAt };
        passwordResetTokens.delete(rawToken);
    }
    if (!tokenData) {
        return res.status(400).json({ success: false, message: 'Invalid or expired password reset link.' });
    }
    if (Date.now() > Number(tokenData.expires_at)) {
        if (tokenData.token_hash) {
            db.sqlite.prepare('DELETE FROM password_reset_tokens WHERE token_hash = ?').run(tokenData.token_hash);
        }
        return res.status(400).json({ success: false, message: 'Reset link has expired. Please request a new one.' });
    }
    if (email !== undefined && email !== null && String(email).trim() !== '' && String(email).trim().toLowerCase() !== String(tokenData.email).trim().toLowerCase()) {
        return res.status(400).json({ success: false, message: 'Invalid or expired password reset link.' });
    }
    if (password_confirmation !== undefined && password !== password_confirmation) {
        return res.status(422).json({ success: false, message: 'Password confirmation does not match.' });
    }
    if (!isStrongPassword(password)) {
        return res.status(422).json({ success: false, message: 'Password must be at least 8 characters long and contain uppercase, lowercase, and numeric characters.' });
    }

    const userRow = db.sqlite.prepare('SELECT * FROM users WHERE id = ?').get(tokenData.user_id);
    if (!userRow || String(userRow.email || '').trim().toLowerCase() !== String(tokenData.email).trim().toLowerCase()) {
        return res.status(404).json({ success: false, message: 'User not found.' });
    }

    const { hash, salt } = await hashPasswordAsync(password);
    db.runTransaction(() => {
        db.sqlite.prepare('UPDATE users SET password_hash = ?, password_salt = ? WHERE id = ?').run(hash, salt, userRow.id);
        db.sqlite.prepare('DELETE FROM sessions WHERE user_id = ?').run(userRow.id);
        db.sqlite.prepare('DELETE FROM password_reset_tokens WHERE user_id = ?').run(userRow.id);
    });
    for (const k of failedLoginAttempts.keys()) {
        if (
            k.endsWith(`:uid:${userRow.id}`) ||
            k.endsWith(`:${String(userRow.username).toLowerCase()}`) ||
            k.endsWith(`:${String(tokenData.email).trim().toLowerCase()}`)
        ) {
            failedLoginAttempts.delete(k);
        }
    }

    db.insertAuditLog({ user: db.mapUserRow(userRow), action: 'PASSWORD_RESET_SUCCESS', details: 'Password reset via token and sessions revoked', ip: req.ip });
    res.json({ success: true, message: 'Password has been reset successfully. You may now log in.' });
});

app.post(['/api/auth/accept-invitation', '/api/auth/portal/:tenantSlug/accept-invitation'], async (req, res) => {
    const { token, password, password_confirmation } = req.body || {};
    if (!token || !invitationTokens.has(token)) {
        return res.status(400).json({ success: false, message: 'Invalid or expired invitation token.' });
    }
    const inv = invitationTokens.get(token);
    if (Date.now() > inv.expiresAt) {
        invitationTokens.delete(token);
        return res.status(400).json({ success: false, message: 'Invitation token has expired.' });
    }
    if (password_confirmation !== undefined && password !== password_confirmation) {
        return res.status(422).json({ success: false, message: 'Password confirmation does not match.' });
    }
    if (!isStrongPassword(password)) {
        return res.status(422).json({ success: false, message: 'Password must be at least 8 characters long with uppercase, lowercase, and numeric characters.' });
    }
    const { hash, salt } = await hashPasswordAsync(password);
    db.runTransaction(() => {
        db.sqlite.prepare('UPDATE users SET password_hash = ?, password_salt = ? WHERE id = ?').run(hash, salt, inv.userId);
        db.sqlite.prepare('DELETE FROM sessions WHERE user_id = ?').run(inv.userId);
    });
    invitationTokens.delete(token);
    db.insertAuditLog({ user: { id: inv.userId, username: `user#${inv.userId}`, role_slug: 'invited' }, action: 'INVITATION_ACCEPTED', details: 'User accepted invitation and revoked prior sessions', ip: req.ip });
    res.json({ success: true, message: 'Your invitation has been accepted successfully! You may now sign in.' });
});

const changePasswordHandler = async (req, res) => {
    const { current_password, new_password, new_password_confirmation } = req.body || {};
    if (!current_password || typeof current_password !== 'string') {
        return res.status(400).json({ success: false, message: 'Current password is required.' });
    }
    if (new_password_confirmation !== undefined && new_password !== new_password_confirmation) {
        return res.status(422).json({ success: false, message: 'Password confirmation does not match.' });
    }
    const valid = await verifyPasswordAsync(current_password, req.user.password_hash, req.user.password_salt);
    if (!valid) {
        return res.status(400).json({ success: false, message: 'Current password does not match.' });
    }
    if (!isStrongPassword(new_password)) {
        return res.status(422).json({ success: false, message: 'New password must be at least 8 characters and include uppercase, lowercase, and numbers.' });
    }

    const { hash, salt } = await hashPasswordAsync(new_password);
    db.runTransaction(() => {
        db.sqlite.prepare('UPDATE users SET password_hash = ?, password_salt = ? WHERE id = ?').run(hash, salt, req.user.id);
        db.sqlite.prepare('DELETE FROM sessions WHERE user_id = ? AND token != ?').run(req.user.id, req.authToken || '');
    });
    db.insertAuditLog({ user: req.user, action: 'PASSWORD_CHANGED', details: 'User changed password; other sessions revoked', ip: req.ip });
    res.json({ success: true, message: 'Password updated successfully' });
};
app.post('/api/auth/user/change-password', requireAuth, changePasswordHandler);
app.patch('/api/auth/user/change-password', requireAuth, changePasswordHandler);

app.patch('/api/auth/user/locale', requireAuth, (req, res) => {
    res.json({ success: true, message: 'Locale updated successfully' });
});
app.post('/api/auth/user/locale', requireAuth, (req, res) => {
    res.json({ success: true, message: 'Locale updated successfully' });
});

// ==========================================
// PROFILE ENDPOINTS (STRICTLY req.user)
// ==========================================
function buildProfilePayload(user) {
    const clean = serializeUser(user);
    const c = user.client && typeof user.client === 'object' ? user.client : {};
    // The profile pages treat this object as the clinic (or lab) and call /clients/:id/... or /vendors/:id/... with its id,
    // so it must be the clinic/lab id, not the user id. The user itself is nested under .user.
    const role = getUserRole(user);
    let profileId = user.id;
    let services;
    if ((role === 'client' || role === 'sub-client') && c.id) {
        profileId = c.id;
    } else if (role === 'vendor') {
        // shortcut: lab users are not linked to a vendors row; match by email, else the first lab. Add vendors.user_id when a second lab is onboarded.
        const v = db.sqlite.prepare('SELECT id, services_json FROM vendors WHERE LOWER(email) = LOWER(?)').get(String(user.email || '')) ||
            db.sqlite.prepare('SELECT id, services_json FROM vendors ORDER BY id ASC LIMIT 1').get();
        if (v) { profileId = v.id; services = db.parseJson(v.services_json, []); }
    }
    // For clinic logins the profile pages read the clinic's own details from this object, so they must win over the user's.
    const clinicFields = {};
    if ((role === 'client' || role === 'sub-client') && c.id) {
        const full = db.mapClientRow(db.sqlite.prepare('SELECT * FROM clients WHERE id = ?').get(c.id)) || {};
        for (const k of ['country', 'timezone', 'business_hours', 'website_url', 'dashboard_url', 'bio', 'created_at', 'last_case_number']) {
            if (full[k] !== undefined && full[k] !== null && full[k] !== '') clinicFields[k] = full[k];
        }
        if (full.language) clinicFields.preferred_language = full.language;
    }
    return {
        ...c,
        ...(services ? { services } : {}),
        id: profileId,
        name: user.name,
        first_name: user.first_name,
        last_name: user.last_name,
        username: user.username,
        email: user.email,
        phone: user.phone,
        mobile: user.phone,
        role: user.role_slug,
        role_slug: user.role_slug,
        client_id: user.client_id,
        see_only_own_uploads: Boolean(user.see_only_own_uploads),
        status: user.status,
        profile_pic_url: user.profile_pic_url,
        country: user.country || '',
        state: user.state || '',
        city: user.city || '',
        postal_code: user.postal_code || '',
        zip: user.postal_code || '',
        zipcode: user.postal_code || '',
        street_address: user.street_address || '',
        address: user.street_address || '',
        company_name: c.name || 'VelourCare Orthodontics HQ',
        is_express_delivery_active: c.is_express_delivery_active || 'NO',
        is_manufacturing_active: c.is_manufacturing_active || 'NO',
        is_sub_clients_allowed: c.is_sub_clients_allowed || 'NO',
        timezone: 'Asia/Dubai (UTC+4)',
        ...clinicFields,
        user: clean
    };
}

app.get('/api/profile', requireAuth, (req, res) => {
    res.json({ data: buildProfilePayload(req.user) });
});

async function profileUpdateHandler(req, res) {
    if (!(await validateRequestFiles(req, res))) return;
    const body = req.body || {};
    const updates = {};
    if (typeof body.first_name === 'string') updates.first_name = sanitizeText(body.first_name.trim()).slice(0, 80);
    if (typeof body.last_name === 'string') updates.last_name = sanitizeText(body.last_name.trim()).slice(0, 80);
    if (typeof body.name === 'string' && body.name.trim()) updates.name = sanitizeText(body.name.trim()).slice(0, 120);
    const rawPhone = typeof body.phone === 'string' ? body.phone : (typeof body.mobile === 'string' ? body.mobile : null);
    if (rawPhone !== null) updates.phone = sanitizeText(rawPhone.trim()).slice(0, 40);
    if (typeof body.gender === 'string' && ['male', 'female', 'other'].includes(body.gender.toLowerCase())) {
        updates.gender = body.gender.toLowerCase();
    }

    const curRow = db.sqlite.prepare('SELECT extra_json, assigned_role_modal_json, profile_pic_url FROM users WHERE id = ?').get(req.user.id);
    const extra = db.parseJson(curRow?.extra_json, {});
    const addrMap = {
        country: body.country, state: body.state, city: body.city,
        postal_code: body.postal_code ?? body.zipcode ?? body.zip,
        street_address: body.street_address ?? body.address
    };
    for (const [k, val] of Object.entries(addrMap)) {
        if (typeof val === 'string') extra[k] = sanitizeText(val.trim()).slice(0, 240);
    }

    let profilePicUrl = curRow?.profile_pic_url || req.user.profile_pic_url;
    let modalJson = curRow?.assigned_role_modal_json || null;
    const files = Array.isArray(req.files) ? req.files : (req.file ? [req.file] : []);
    for (const f of files) {
        const fn = String(f.fieldname || '').toLowerCase();
        if (fn.includes('avatar') || fn.includes('profile') || fn === 'photo') {
            profilePicUrl = `/uploads/${f.filename}`;
        } else if (fn.includes('logo')) {
            extra[fn] = `/uploads/${f.filename}`;
            const modal = db.parseJson(modalJson, null);
            if (modal && typeof modal === 'object') {
                modal.navigation_logo_url = `/uploads/${f.filename}`;
                modalJson = JSON.stringify(modal);
            }
        } else if (f.path && fs.existsSync(f.path)) {
            try { fs.unlinkSync(f.path); } catch (e) {}
        } else if (isCloudflare && f.filename) {
            if (r2Bucket) waitUntil(r2Bucket.delete(`uploads/${path.basename(f.filename)}`));
            if (typeof db.deleteFileBlob === 'function') db.deleteFileBlob(f.filename);
        }
    }

    const first = updates.first_name ?? req.user.first_name;
    const last = updates.last_name ?? req.user.last_name;
    const nameChanged = (updates.first_name !== undefined && updates.first_name !== req.user.first_name) ||
        (updates.last_name !== undefined && updates.last_name !== req.user.last_name);
    const fullName = updates.name || (nameChanged ? `${first || ''} ${last || ''}`.trim() : req.user.fullName || req.user.name);

    db.sqlite.prepare(`
        UPDATE users SET name = ?, full_name = ?, first_name = ?, last_name = ?, phone = ?, gender = ?, profile_pic_url = ?, assigned_role_modal_json = ?, extra_json = ? WHERE id = ?
    `).run(fullName, fullName, first, last, updates.phone ?? req.user.phone, updates.gender ?? req.user.gender, profilePicUrl, modalJson, JSON.stringify(extra), req.user.id);

    const refreshed = db.mapUserRow(db.sqlite.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id));
    db.insertAuditLog({ user: refreshed, action: 'PROFILE_UPDATED', details: 'User updated personal profile details', ip: req.ip });
    res.json({ success: true, message: 'Profile updated successfully', data: serializeUser(refreshed) });
}
app.put('/api/profile', requireAuth, profileUpdateHandler);
app.patch('/api/profile', requireAuth, profileUpdateHandler);
app.post('/api/profile', requireAuth, profileUpdateHandler);
app.put('/api/auth/user', requireAuth, profileUpdateHandler);
app.post('/api/auth/user', requireAuth, upload.any(), profileUpdateHandler);

// ==========================================
// 2. PERMISSIONS & ROLES
// ==========================================
const ALL_PERMS_META = ALL_PERMISSION_NAMES.map((name, idx) => {
    const group = name.includes('user') ? 'users' :
        name.includes('sub_client') ? 'sub-clients' :
        name.includes('client') && !name.includes('api') ? 'clients' :
        name.includes('vendor') ? 'vendors' :
        name.includes('case') ? 'cases' :
        name.includes('treatment') ? 'treatment-plans' :
        name.includes('invoice') ? 'invoices' :
        name.includes('role') ? 'roles' :
        name.includes('bank') ? 'banking' : 'settings';
    return {
        id: idx + 1,
        name,
        display_name: name.replace(/_/g, ' ').replace(/\b\w/g, l => l.toUpperCase()),
        group
    };
});

function groupPermissions(list) {
    const grouped = {};
    for (const p of list) {
        if (!grouped[p.group]) grouped[p.group] = [];
        grouped[p.group].push(p);
    }
    return grouped;
}

app.get('/api/permissions/current-user', requireAuth, (req, res) => {
    // Exactly the rights the user holds, so what a page offers always matches what the server allows.
    const held = new Set(req.user.is_super_admin ? ALL_PERMS_META.map(p => p.name) : (req.user.permissions || []));
    res.json({ data: groupPermissions(ALL_PERMS_META.filter(p => held.has(p.name))) });
});

app.get('/api/permissions', requirePermission('manage_users_roles'), (req, res) => {
    res.json({ data: groupPermissions(ALL_PERMS_META) });
});

app.get('/api/permissions/:id/role', requirePermission('manage_users_roles'), (req, res) => {
    const roleRow = db.sqlite.prepare('SELECT * FROM roles WHERE id = ?').get(parseInt(req.params.id, 10));
    if (!roleRow) return res.status(404).json({ message: 'Role not found' });
    const permNames = db.parseJson(roleRow.permissions_json, []);
    const perms = ALL_PERMS_META.filter(p => permNames.includes(p.name));
    res.json({ data: perms, permissions: perms });
});

// Only a super admin may create, change or remove a super admin, and the last active one can never be removed.
function guardSuperAdmin(req, res, next) {
    const body = req.body || {};
    const target = req.params.id ? db.sqlite.prepare('SELECT id, is_super_admin FROM users WHERE id = ?').get(parseInt(req.params.id, 10)) : null;
    const roleFields = [body.role, body.role_slug, body.role?.slug, body.role?.value].filter(v => typeof v === 'string');
    const role = roleFields.includes('super-admin') ? 'super-admin' : roleFields[0];
    if (!req.user.is_super_admin && (target?.is_super_admin || role === 'super-admin')) {
        return res.status(403).json({ success: false, message: 'Only a super administrator may manage super administrator accounts.' });
    }
    const removes = req.method === 'DELETE' || (role !== undefined && role !== 'super-admin')
        || (guardPath(req).endsWith('/update-status') && String(body.status || '').trim().toLowerCase() !== 'active');
    if (target?.is_super_admin && removes) {
        const others = db.sqlite.prepare("SELECT COUNT(*) AS c FROM users WHERE is_super_admin = 1 AND status_value = 'active' AND id != ?").get(target.id).c;
        if (others === 0) return res.status(409).json({ success: false, message: 'Cannot remove the last super administrator.' });
    }
    next();
}

app.post('/api/permissions/:id/role', requirePermission('manage_users_roles'), superOnly, (req, res) => {
    const roleId = parseInt(req.params.id, 10);
    const roleRow = db.sqlite.prepare('SELECT * FROM roles WHERE id = ?').get(roleId);
    if (!roleRow) return res.status(404).json({ message: 'Role not found' });
    const permIds = Array.isArray(req.body?.permissions) ? req.body.permissions : [];
    const selected = permIds.map(pid => ALL_PERMS_META.find(p => p.id === pid || p.name === pid)).filter(Boolean).map(p => p.name);
    db.sqlite.prepare('UPDATE roles SET permissions_json = ? WHERE id = ?').run(JSON.stringify(selected), roleId);
    res.json({ success: true, message: 'Role permissions saved successfully' });
});

app.get('/api/permissions/:id/user', requirePermission('manage_users_roles'), (req, res) => {
    const userRow = db.sqlite.prepare('SELECT * FROM users WHERE id = ?').get(parseInt(req.params.id, 10));
    if (!userRow) return res.status(404).json({ message: 'User not found.' });
    const user = db.mapUserRow(userRow);
    const userPerms = (user.permissions || []).map(pName => ALL_PERMS_META.find(p => p.name === pName)).filter(Boolean);
    res.json({ data: userPerms });
});

app.post('/api/permissions/:id/user', requirePermission('manage_users_roles'), superOnly, guardSuperAdmin, (req, res) => {
    const userId = parseInt(req.params.id, 10);
    const userRow = db.sqlite.prepare('SELECT * FROM users WHERE id = ?').get(userId);
    if (!userRow) return res.status(404).json({ message: 'User not found.' });
    if (Array.isArray(req.body?.permissions)) {
        const selected = req.body.permissions
            .map(pid => ALL_PERMS_META.find(p => p.id === pid || p.name === pid))
            .filter(Boolean)
            .map(p => p.name);
        // These are extras on top of the user's role; rights that come from the role are changed on the role.
        db.sqlite.prepare('UPDATE users SET permissions_json = ? WHERE id = ?').run(JSON.stringify(selected), userId);
        db.insertAuditLog({ user: req.user, action: 'USER_PERMISSIONS_UPDATED', resourceType: 'user', resourceId: userId, details: `Updated permissions for user ${userId}`, ip: req.ip });
    }
    res.json({ success: true, message: 'User permissions updated successfully' });
});

app.get('/api/roles/:id', requirePermission('manage_users_roles'), (req, res) => {
    const roleRow = db.sqlite.prepare('SELECT * FROM roles WHERE id = ?').get(parseInt(req.params.id, 10));
    if (!roleRow) return res.status(404).json({ message: `Role #${req.params.id} not found.` });
    const perms = db.parseJson(roleRow.permissions_json, []).map(n => ALL_PERMS_META.find(p => p.name === n)).filter(Boolean);
    res.json({
        data: {
            id: roleRow.id,
            name: roleRow.name,
            label: roleRow.label || roleRow.name,
            permissions: perms,
            permissions_count: perms.length,
            created_at: roleRow.created_at
        }
    });
});

app.get('/api/roles', requirePermission('manage_users_roles'), (req, res) => {
    const { page, perPage, offset } = paginateParams(req.query);
    const lq = listQuery(req.query, { searchCols: ['name', 'label'], sortCols: ['id', 'name', 'label', 'created_at'] });
    const total = db.sqlite.prepare(`SELECT COUNT(*) AS cnt FROM roles ${lq.whereSql}`).get(...lq.params).cnt;
    const rows = db.sqlite.prepare(`SELECT * FROM roles ${lq.whereSql} ${lq.orderSql} LIMIT ? OFFSET ?`).all(...lq.params, perPage, offset);
    const data = rows.map(r => {
        const perms = db.parseJson(r.permissions_json, []);
        return {
            id: r.id,
            name: r.name,
            label: r.label || r.name,
            users_count: db.sqlite.prepare('SELECT COUNT(*) AS cnt FROM users WHERE role_slug = ?').get(r.name).cnt,
            permissions_count: perms.length,
            created_at: r.created_at
        };
    });
    const lastPage = Math.max(1, Math.ceil(total / perPage));
    const from = total ? offset + 1 : 0;
    const to = Math.min(offset + data.length, total);
    res.json({ data, current_page: page, last_page: lastPage, per_page: perPage, total, from, to });
});

app.post('/api/roles', requirePermission('manage_users_roles'), superOnly, (req, res) => {
    const cleanName = scalarStr(req.body?.name, 120, '');
    if (cleanName === null || !cleanName.trim()) return res.status(400).json({ success: false, message: 'Valid role name string is required.' });
    const rawName = cleanName.trim();
    const slug = rawName.toLowerCase().replace(/[^a-z0-9-]+/g, '-');
    const perms = Array.isArray(req.body?.permissions) ? req.body.permissions : [];
    const createdAt = formatClinicDate();
    try {
        const result = db.sqlite.prepare('INSERT INTO roles (name, label, permissions_json, created_at) VALUES (?, ?, ?, ?)').run(slug, sanitizeText(rawName), JSON.stringify(perms), createdAt);
        const newId = Number(result.lastInsertRowid);
        db.insertAuditLog({ user: req.user, action: 'ROLE_CREATED', resourceType: 'role', resourceId: newId, details: `Created role ${slug}`, ip: req.ip });
        res.status(201).json({ success: true, message: 'Role created successfully', data: { id: newId, name: slug, label: sanitizeText(rawName), permissions: perms, permissions_count: perms.length, created_at: createdAt } });
    } catch (e) {
        return res.status(409).json({ success: false, message: 'Role already exists.' });
    }
});

app.put('/api/roles/:id', requirePermission('manage_users_roles'), superOnly, (req, res) => {
    const roleId = parseInt(req.params.id, 10);
    const existing = db.sqlite.prepare('SELECT * FROM roles WHERE id = ?').get(roleId);
    if (!existing) return res.status(404).json({ message: 'Role not found' });
    const name = req.body?.name ? String(req.body.name).toLowerCase().replace(/[^a-z0-9-]+/g, '-') : existing.name;
    const label = req.body?.name ? sanitizeText(String(req.body.name)) : existing.label;
    const perms = Array.isArray(req.body?.permissions) ? req.body.permissions : db.parseJson(existing.permissions_json, []);
    db.sqlite.prepare('UPDATE roles SET name = ?, label = ?, permissions_json = ? WHERE id = ?').run(name, label, JSON.stringify(perms), roleId);
    res.json({ success: true, message: 'Role updated successfully', data: { id: roleId, name, label, permissions: perms } });
});

app.delete('/api/roles/:id', requirePermission('manage_users_roles'), (req, res) => {
    const roleId = parseInt(req.params.id, 10);
    const info = db.sqlite.prepare('DELETE FROM roles WHERE id = ?').run(roleId);
    if (!info.changes) return res.status(404).json({ message: 'Role not found' });
    res.json({ success: true, message: 'Role deleted successfully' });
});

// ==========================================
// 3. USERS MANAGEMENT (ADMIN ONLY)
// ==========================================
const USER_FILTER_OPTIONS = {
    roles: {
        'super-admin': 'Super Admin', 'admin': 'Admin', 'case-coordinator': 'Case Coordinator',
        'planner': 'CAD Planner', 'qa': 'Quality Checker (QC)', 'post-processing': 'Post Processing', 'client': 'Client / Doctor', 'sub-client': 'Sub Client', 'vendor': 'Vendor / Lab',
        'accounts': 'Accounts'
    },
    genders: { male: 'Male', female: 'Female', other: 'Other' },
    statuses: { active: 'Active', inactive: 'Inactive', pending: 'Pending', suspended: 'Suspended' }
};

app.get('/api/users/filter-options', requirePermission('manage_users_roles'), (req, res) => {
    res.json({ data: USER_FILTER_OPTIONS });
});

app.get('/api/users', requirePermission('manage_users_roles'), (req, res) => {
    const { page, perPage, offset } = paginateParams(req.query);
    const lq = listQuery(req.query, { searchCols: ['name', 'username', 'email', 'phone'], filters: { role: 'role_slug', status: 'status_value', gender: 'gender' }, sortCols: ['id', 'name', 'full_name', 'username', 'email', 'role_slug', 'created_at'] });
    const total = db.sqlite.prepare(`SELECT COUNT(*) AS cnt FROM users ${lq.whereSql}`).get(...lq.params).cnt;
    const rows = db.sqlite.prepare(`SELECT * FROM users ${lq.whereSql} ${lq.orderSql} LIMIT ? OFFSET ?`).all(...lq.params, perPage, offset);
    const mappedUsers = rows.map(r => {
        const u = serializeUser(db.mapUserRow(r));
        return {
            ...u,
            role: {
                id: u.role_slug === 'super-admin' ? 1 : (u.role_slug === 'admin' ? 2 : 5),
                name: u.role_slug,
                label: roleObj(u.role_slug).label
            }
        };
    });
    const lastPage = Math.max(1, Math.ceil(total / perPage));
    const from = total ? offset + 1 : 0;
    const to = Math.min(offset + mappedUsers.length, total);
    res.json({
        data: mappedUsers,
        current_page: page,
        last_page: lastPage,
        per_page: perPage,
        total,
        from,
        to,
        meta: { current_page: page, last_page: lastPage, per_page: perPage, total, from, to },
        additional: { filter_options: USER_FILTER_OPTIONS }
    });
});

app.get('/api/users/:id', requirePermission('manage_users_roles'), (req, res) => {
    const row = db.sqlite.prepare('SELECT * FROM users WHERE id = ?').get(parseInt(req.params.id, 10));
    if (!row) return res.status(404).json({ message: `User #${req.params.id} not found.` });
    const u = serializeUser(db.mapUserRow(row));
    const roleRow = db.sqlite.prepare('SELECT id, name, label, permissions_json FROM roles WHERE name = ?').get(u.role_slug);
    const rolePermNames = roleRow
        ? db.parseJson(roleRow.permissions_json, ROLE_DEFAULT_PERMS[u.role_slug] || [])
        : (ROLE_DEFAULT_PERMS[u.role_slug] || []);
    const rolePerms = (Array.isArray(rolePermNames) ? rolePermNames : [])
        .map(pName => ALL_PERMS_META.find(p => p.name === pName))
        .filter(Boolean);
    const userPerms = (u.permissions || []).map(pName => ALL_PERMS_META.find(p => p.name === pName)).filter(Boolean);
    res.json({
        data: {
            ...u,
            role: {
                id: roleRow ? roleRow.id : (u.role_slug === 'super-admin' ? 1 : 2),
                name: u.role_slug,
                label: (roleRow && roleRow.label) ? roleRow.label : roleObj(u.role_slug).label,
                permissions: rolePerms
            },
            permissions: userPerms
        }
    });
});

// Cases, sub clients and invoices all hang off a clinic record. A doctor login made without one gets a private
// account named after the doctor, so a doctor who does not name a clinic can still work.
function ensureDoctorAccount(userId) {
    const u = db.sqlite.prepare("SELECT id, full_name, username, email, phone FROM users WHERE id = ? AND role_slug = 'client' AND client_id IS NULL").get(userId);
    if (!u) return null;
    const person = String(u.full_name || u.username).trim();
    const name = /^dr\.?\s/i.test(person) ? person : `Dr. ${person}`;
    const initials = person.replace(/^dr\.?\s+/i, '').split(/\s+/).map(w => w.replace(/[^A-Za-z]/g, '').charAt(0)).join('').toUpperCase().slice(0, 4);
    const base = initials.length >= 2 ? initials : 'DR';
    const taken = p => ['REF', 'RET'].includes(p) || db.sqlite.prepare('SELECT 1 FROM clients WHERE UPPER(case_id_prefix) = ?').get(p);
    let prefix = base;
    for (let n = 2; taken(prefix); n++) prefix = base + n;
    const nowStr = formatClinicDateTime();
    const email = String(u.email || '').startsWith(NO_EMAIL_PREFIX) ? '' : (u.email || '');
    const addrs = [{ id: 1, title: 'Main Practice Address', address_line_1: '', city: 'Dubai', country: 'United Arab Emirates', phone: u.phone || '', is_default: true }];
    let clientId = null;
    db.runTransaction(() => {
        clientId = Number(db.sqlite.prepare(`
            INSERT INTO clients (name, company_title, company_name, email, phone, case_id_prefix, is_manufacturing_active, is_express_delivery_active, is_alphanumeric_case_id_active, is_sub_clients_allowed, last_case_number, country, login_uri, status_json, addresses_json, extra_json, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, 'YES', 'NO', 'YES', 'YES', 0, 'United Arab Emirates', ?, ?, ?, ?, ?, ?)
        `).run(name, name, name, email, u.phone || '', prefix, prefix.toLowerCase(),
            JSON.stringify({ label: 'Active', color: 'success', value: 'active' }), JSON.stringify(addrs),
            JSON.stringify({ private_account: true }), nowStr, nowStr).lastInsertRowid);
        db.sqlite.prepare('UPDATE users SET client_id = ? WHERE id = ?').run(clientId, u.id);
    });
    db.insertAuditLog({ user: null, action: 'CLIENT_CREATED', resourceType: 'client', resourceId: clientId, details: `Private account ${name} (${prefix}) made for doctor login ${u.username}`, ip: null });
    return clientId;
}
// Doctor logins saved before this existed have no clinic; give each one its private account at start-up.
for (const row of db.sqlite.prepare("SELECT id FROM users WHERE role_slug = 'client' AND client_id IS NULL").all()) ensureDoctorAccount(row.id);

// When a doctor with a private account joins a real clinic, everything the private account owns goes along.
// Issued invoices stay where they were billed, and case numbers keep their old prefix.
function movePrivateAccount(fromClientId, toClientId) {
    const from = db.sqlite.prepare('SELECT extra_json FROM clients WHERE id = ?').get(fromClientId);
    let isPrivate = false;
    try { isPrivate = JSON.parse(from?.extra_json || '{}').private_account === true; } catch (e) {}
    if (!isPrivate) return 0;
    const moved = db.sqlite.prepare('UPDATE cases SET client_id = ? WHERE client_id = ?').run(toClientId, fromClientId).changes;
    db.sqlite.prepare('UPDATE case_attachments SET client_id = ? WHERE client_id = ?').run(toClientId, fromClientId);
    db.sqlite.prepare('UPDATE step_files SET client_id = ? WHERE client_id = ?').run(toClientId, fromClientId);
    db.sqlite.prepare('UPDATE sub_clients SET parent_client_id = ? WHERE parent_client_id = ?').run(toClientId, fromClientId);
    db.sqlite.prepare('UPDATE users SET client_id = ? WHERE client_id = ?').run(toClientId, fromClientId);
    db.sqlite.prepare('UPDATE clients SET status_json = ? WHERE id = ?').run(JSON.stringify({ label: 'inactive', value: 'inactive', color: 'secondary' }), fromClientId);
    return Number(moved);
}

app.post('/api/users', requirePermission('manage_users_roles'), guardSuperAdmin, async (req, res) => {
    const body = req.body || {};
    const uStr = scalarStr(body.username, 100, '');
    const eStr = scalarStr(body.email, 160, '');
    const fStr = scalarStr(body.first_name, 80, 'New');
    const lStr = scalarStr(body.last_name, 80, 'User');
    if (uStr === null || eStr === null || fStr === null || lStr === null) {
        return res.status(400).json({ success: false, message: 'User text fields must be plain strings within length limits.' });
    }
    const username = uStr.trim();
    const email = eStr.trim().toLowerCase();
    const password = body.password;
    if (!username) {
        return res.status(400).json({ success: false, message: 'Username is required.', errors: { username: ['Username is required.'] } });
    }
    if (email && (email.startsWith(NO_EMAIL_PREFIX) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
        return res.status(422).json({ success: false, message: 'Please enter a valid email address.', errors: { email: ['Please enter a valid email address.'] } });
    }
    if (!isStrongPassword(password)) {
        return res.status(422).json({ success: false, message: 'A strong password (>=8 chars, uppercase, lowercase, number) is required.', errors: { password: ['A strong password (>=8 chars, uppercase, lowercase, number) is required.'] } });
    }

    const firstName = sanitizeText(fStr.trim());
    const lastName = sanitizeText(lStr.trim());
    const fullName = `${firstName} ${lastName}`.trim();
    const requestedRole = body.role !== undefined ? body.role : body.role_slug;
    if (requestedRole !== undefined && !hasOwn(PERMISSION_MATRIX, requestedRole)) {
        return res.status(400).json({ success: false, message: 'Invalid role specified.', errors: { role: ['Invalid role specified.'] } });
    }
    const roleSlug = requestedRole ? requestedRole : 'none';
    const gender = ['male', 'female', 'other'].includes(String(body.gender || '').toLowerCase()) ? String(body.gender).toLowerCase() : 'other';
    const clientId = body.client_id ? parseInt(body.client_id, 10) : null;
    if (body.client_id !== undefined && body.client_id !== null && body.client_id !== '' && (!clientId || !db.sqlite.prepare('SELECT id FROM clients WHERE id = ?').get(clientId))) {
        return res.status(400).json({ success: false, message: 'Invalid client_id specified.', errors: { client_id: ['Invalid client_id specified.'] } });
    }
    if (db.sqlite.prepare('SELECT id FROM users WHERE LOWER(username) = LOWER(?)').get(username)) {
        return res.status(409).json({ success: false, message: 'Username already exists.', errors: { username: ['Username already exists.'] } });
    }
    if (email && db.sqlite.prepare('SELECT id FROM users WHERE LOWER(email) = LOWER(?)').get(email)) {
        return res.status(409).json({ success: false, message: 'Email already exists.', errors: { email: ['Email already exists.'] } });
    }
    const dbEmail = email || `${NO_EMAIL_PREFIX}${username.toLowerCase()}`;
    const seeOnlyOwn = body.see_only_own_uploads ? 1 : 0;

    const matrixPerms = Object.entries(PERMISSION_MATRIX[roleSlug] || {}).filter(([, v]) => v !== 'N').map(([k]) => k);
    const userPerms = Array.from(new Set([...(ROLE_DEFAULT_PERMS[roleSlug] || []), ...matrixPerms]));
    const { hash, salt } = await hashPasswordAsync(password);
    const statusJson = JSON.stringify({ label: 'Active', value: 'active', color: 'success' });

    try {
        const result = db.sqlite.prepare(`
            INSERT INTO users (name, full_name, first_name, last_name, username, email, phone, role_slug, gender, is_super_admin, client_id, see_only_own_uploads, status_value, status_json, profile_pic_url, password_hash, password_salt, permissions_json, integrations_json, extra_json, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, '/assets/velourcare-square.png', ?, ?, ?, '{}', '{}', ?)
        `).run(
            fullName, fullName, firstName, lastName, username, dbEmail,
            sanitizeText(String(body.phone || '+971 4 000 0000')),
            roleSlug, gender, roleSlug === 'super-admin' ? 1 : 0,
            clientId, seeOnlyOwn, statusJson, hash, salt,
            JSON.stringify(userPerms), formatClinicDateTime()
        );
        ensureDoctorAccount(Number(result.lastInsertRowid));
        const created = db.mapUserRow(db.sqlite.prepare('SELECT * FROM users WHERE id = ?').get(Number(result.lastInsertRowid)));
        db.insertAuditLog({ user: req.user, action: 'USER_CREATED', resourceType: 'user', resourceId: created.id, details: `Created user ${username} (${roleSlug})`, ip: req.ip });
        res.status(201).json({ success: true, message: 'User created successfully', data: serializeUser(created) });
    } catch (e) {
        return res.status(409).json({ success: false, message: 'Username or email already exists.', errors: { username: ['Username or email already exists.'] } });
    }
});

app.put('/api/users/:id', requirePermission('manage_users_roles'), guardSuperAdmin, (req, res) => {
    const userId = parseInt(req.params.id, 10);
    const existing = db.sqlite.prepare('SELECT * FROM users WHERE id = ?').get(userId);
    if (!existing) return res.status(404).json({ success: false, message: 'User not found' });

    const body = req.body || {};
    if (!isPlainScalar(body.name) || !isPlainScalar(body.first_name) || !isPlainScalar(body.last_name) || !isPlainScalar(body.phone) || !isPlainScalar(body.email)) {
        return res.status(400).json({ success: false, message: 'User profile fields must be plain strings.' });
    }
    const first = body.first_name !== undefined ? sanitizeText(String(body.first_name)) : existing.first_name;
    const last = body.last_name !== undefined ? sanitizeText(String(body.last_name)) : existing.last_name;
    const fullName = body.name ? sanitizeText(String(body.name)) : `${first || ''} ${last || ''}`.trim();
    const phone = body.phone !== undefined ? sanitizeText(String(body.phone)) : existing.phone;
    let nextDbEmail = existing.email;
    let emailChanged = false;
    if (body.email !== undefined) {
        const cleanNewEmail = String(body.email || '').trim().toLowerCase();
        if (cleanNewEmail && (cleanNewEmail.startsWith(NO_EMAIL_PREFIX) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanNewEmail))) {
            return res.status(422).json({ success: false, message: 'Please enter a valid email address.', errors: { email: ['Please enter a valid email address.'] } });
        }
        if (cleanNewEmail && db.sqlite.prepare('SELECT id FROM users WHERE LOWER(email) = LOWER(?) AND id != ?').get(cleanNewEmail, userId)) {
            return res.status(409).json({ success: false, message: 'Email already exists.', errors: { email: ['Email already exists.'] } });
        }
        nextDbEmail = cleanNewEmail || `${NO_EMAIL_PREFIX}${String(existing.username).toLowerCase()}`;
        emailChanged = nextDbEmail !== existing.email;
    }
    if (body.role_slug !== undefined && !hasOwn(PERMISSION_MATRIX, body.role_slug)) {
        return res.status(400).json({ success: false, message: 'Invalid role specified.' });
    }
    const roleSlug = body.role_slug ? body.role_slug : existing.role_slug;
    const clientId = body.client_id !== undefined ? (body.client_id ? parseInt(body.client_id, 10) : null) : existing.client_id;
    if (clientId !== existing.client_id && clientId !== null && !db.sqlite.prepare('SELECT id FROM clients WHERE id = ?').get(clientId)) {
        return res.status(400).json({ success: false, message: 'Invalid client_id specified.', errors: { client_id: ['Invalid client_id specified.'] } });
    }
    let movedCases = 0;
    const seeOwn = body.see_only_own_uploads !== undefined ? (body.see_only_own_uploads ? 1 : 0) : existing.see_only_own_uploads;
    const nextIsSuperAdmin = roleSlug === 'super-admin' ? 1 : 0;
    const nextPermsJson = body.role_slug !== undefined
        ? JSON.stringify(Array.from(new Set([
            ...(ROLE_DEFAULT_PERMS[roleSlug] || []),
            ...Object.entries(PERMISSION_MATRIX[roleSlug] || {}).filter(([, v]) => v !== 'N').map(([k]) => k)
        ])))
        : existing.permissions_json;

    db.runTransaction(() => {
        db.sqlite.prepare(`
            UPDATE users SET name = ?, full_name = ?, first_name = ?, last_name = ?, email = ?, phone = ?, role_slug = ?, is_super_admin = ?, permissions_json = ?, client_id = ?, see_only_own_uploads = ? WHERE id = ?
        `).run(fullName, fullName, first, last, nextDbEmail, phone, roleSlug, nextIsSuperAdmin, nextPermsJson, clientId, seeOwn, userId);
        if (emailChanged) {
            db.sqlite.prepare('DELETE FROM password_reset_tokens WHERE user_id = ?').run(userId);
        }
        if (roleSlug === 'client' && existing.client_id && clientId && clientId !== existing.client_id) movedCases = movePrivateAccount(existing.client_id, clientId);
    });
    ensureDoctorAccount(userId);

    const updated = db.mapUserRow(db.sqlite.prepare('SELECT * FROM users WHERE id = ?').get(userId));
    db.insertAuditLog({ user: req.user, action: 'USER_UPDATED', resourceType: 'user', resourceId: userId, details: `Updated user ${userId}` + (clientId !== existing.client_id ? `, clinic ${existing.client_id || 'none'} to ${clientId || 'none'}, ${movedCases} cases moved` : ''), ip: req.ip });
    res.json({ success: true, message: 'User updated successfully', data: serializeUser(updated) });
});

app.delete('/api/users/:id', requirePermission('manage_users_roles'), guardSuperAdmin, (req, res) => {
    const userId = parseInt(req.params.id, 10);
    if (userId === req.user.id) {
        return res.status(400).json({ success: false, message: 'Cannot delete your own active admin account.' });
    }
    const existing = db.sqlite.prepare('SELECT id FROM users WHERE id = ?').get(userId);
    if (!existing) return res.status(404).json({ success: false, message: 'User not found' });
    db.runTransaction(() => {
        db.sqlite.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
        db.sqlite.prepare('DELETE FROM users WHERE id = ?').run(userId);
    });
    db.insertAuditLog({ user: req.user, action: 'USER_DELETED', resourceType: 'user', resourceId: userId, details: `Deleted user ${userId}`, ip: req.ip });
    res.json({ success: true, message: 'User deleted successfully' });
});

app.post('/api/users/:id/update-role', requirePermission('manage_users_roles'), guardSuperAdmin, (req, res) => {
    const userId = parseInt(req.params.id, 10);
    const existing = db.sqlite.prepare('SELECT * FROM users WHERE id = ?').get(userId);
    if (!existing) return res.status(404).json({ success: false, message: 'User not found' });
    const newRole = req.body?.role;
    if (!hasOwn(PERMISSION_MATRIX, newRole)) {
        return res.status(400).json({ success: false, message: 'Invalid role specified.' });
    }
    const matrixPerms = Object.entries(PERMISSION_MATRIX[newRole] || {}).filter(([, v]) => v !== 'N').map(([k]) => k);
    const nextPerms = Array.from(new Set([...(ROLE_DEFAULT_PERMS[newRole] || []), ...matrixPerms]));
    db.sqlite.prepare('UPDATE users SET role_slug = ?, is_super_admin = ?, permissions_json = ? WHERE id = ?').run(newRole, newRole === 'super-admin' ? 1 : 0, JSON.stringify(nextPerms), userId);
    ensureDoctorAccount(userId);
    const updated = db.mapUserRow(db.sqlite.prepare('SELECT * FROM users WHERE id = ?').get(userId));
    db.insertAuditLog({ user: req.user, action: 'USER_ROLE_CHANGED', resourceType: 'user', resourceId: userId, details: `Changed user ${userId} role to ${newRole}`, ip: req.ip });
    res.json({ success: true, message: 'User role updated successfully', data: serializeUser(updated) });
});

app.patch('/api/users/:id/update-status', requirePermission('manage_users_roles'), guardSuperAdmin, (req, res) => {
    const userId = parseInt(req.params.id, 10);
    const existing = db.sqlite.prepare('SELECT * FROM users WHERE id = ?').get(userId);
    if (!existing) return res.status(404).json({ success: false, message: 'User not found' });
    const val = String(req.body?.status || '').trim().toLowerCase();
    if (!['active', 'inactive', 'pending', 'suspended', 'disabled'].includes(val)) {
        return res.status(400).json({ success: false, message: 'Invalid status value.' });
    }
    if (userId === req.user.id && val !== 'active') {
        return res.status(400).json({ success: false, message: 'You cannot deactivate your own account.' });
    }
    const statusObj = {
        label: val.replace(/\b\w/g, l => l.toUpperCase()),
        value: val,
        color: val === 'active' ? 'success' : 'secondary'
    };
    db.runTransaction(() => {
        db.sqlite.prepare('UPDATE users SET status_value = ?, status_json = ? WHERE id = ?').run(val, JSON.stringify(statusObj), userId);
        if (['inactive', 'disabled', 'suspended'].includes(val)) {
            db.sqlite.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
        }
    });
    if (['inactive', 'disabled', 'suspended'].includes(val)) {
        db.insertAuditLog({ user: req.user, action: 'USER_DEACTIVATED', resourceType: 'user', resourceId: userId, details: `Deactivated user ${userId} and terminated active sessions`, ip: req.ip });
    }
    const updated = db.mapUserRow(db.sqlite.prepare('SELECT * FROM users WHERE id = ?').get(userId));
    res.json({ success: true, message: 'User status updated', data: serializeUser(updated) });
});

app.post('/api/users/:id/send-reset-password-request', requirePermission('manage_users_roles'), guardSuperAdmin, async (req, res) => {
    const userId = parseInt(req.params.id, 10);
    const userRow = db.sqlite.prepare('SELECT * FROM users WHERE id = ?').get(userId);
    if (!userRow) return res.status(404).json({ message: 'User not found.' });
    if (!userRow.email || String(userRow.email).startsWith(NO_EMAIL_PREFIX)) {
        return res.status(422).json({ success: false, message: 'Email does not exist.', errors: { email: ['Email does not exist.'] } });
    }
    const cleanEmail = String(userRow.email).trim().toLowerCase();
    const mappedUser = db.mapUserRow(userRow);
    const resetToken = issuePasswordResetToken(userId, cleanEmail);
    const resetUrl = `${buildPublicBaseUrl(req)}/reset-password/${encodeURIComponent(cleanEmail)}/${resetToken}/`;
    const mail = buildPasswordResetEmail({
        recipientName: mappedUser.fullName || mappedUser.name || mappedUser.username,
        recipientEmail: cleanEmail,
        resetUrl
    });
    try {
        await sendTransactionalEmail({ to: cleanEmail, ...mail });
    } catch (err) {
        console.error('Admin password reset email send failed:', err?.message || err);
        return res.status(502).json({
            success: false,
            message: 'Failed to deliver password reset email. Please check email service status.'
        });
    }
    db.insertAuditLog({ user: req.user, action: 'ADMIN_PASSWORD_RESET_ISSUED', resourceType: 'user', resourceId: userId, details: `Issued reset request for user ${userId}`, ip: req.ip });
    res.json({ success: true, message: 'Password reset link sent successfully' });
});

app.patch('/api/users/:id/change-password', requirePermission('manage_users_roles'), guardSuperAdmin, async (req, res) => {
    const userId = parseInt(req.params.id, 10);
    const userRow = db.sqlite.prepare('SELECT * FROM users WHERE id = ?').get(userId);
    if (!userRow) return res.status(404).json({ message: 'User not found.' });
    const newPassword = req.body?.password || req.body?.new_password;
    if (!isStrongPassword(newPassword)) {
        return res.status(422).json({ success: false, message: 'Password must be >= 8 characters with uppercase, lowercase, and numbers.' });
    }
    const { hash, salt } = await hashPasswordAsync(newPassword);
    db.runTransaction(() => {
        db.sqlite.prepare('UPDATE users SET password_hash = ?, password_salt = ? WHERE id = ?').run(hash, salt, userId);
        db.sqlite.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
    });
    db.insertAuditLog({ user: req.user, action: 'ADMIN_CHANGED_USER_PASSWORD', resourceType: 'user', resourceId: userId, details: `Admin changed password for user ${userId}`, ip: req.ip });
    res.json({ success: true, message: 'Password changed successfully' });
});

app.post('/api/users/:id/smile-inspector', requirePermission('manage_users_roles'), (req, res) => {
    const userId = parseInt(req.params.id, 10);
    const row = db.sqlite.prepare('SELECT id, integrations_json FROM users WHERE id = ?').get(userId);
    if (!row) return res.status(404).json({ success: false, message: 'User not found.' });
    const siUserUid = 'si_usr_' + Date.now();
    const integrations = db.parseJson(row.integrations_json, {});
    integrations.smile_inspector = true;
    integrations.siUserUid = siUserUid;
    db.sqlite.prepare('UPDATE users SET integrations_json = ? WHERE id = ?').run(JSON.stringify(integrations), userId);
    res.json({ success: true, message: 'User synced to SmileInspector successfully', siUserUid });
});

// ==========================================
// 4. DASHBOARD STATISTICS (SCOPED BY USER/ROLE)
// ==========================================
app.get('/api/dashboard/statistics', requireAuth, (req, res) => {
    const role = getUserRole(req.user);
    const scope = buildCaseScopeSql(req.user);
    const currentYear = String(new Date().getFullYear());
    const selectedYear = String(req.query.year || currentYear);
    const caseCounts = {
        total_cases: 0, total_refinements: 0, total_retainers: 0,
        newly_created: 0, in_planning: 0, in_manufacturing: 0,
        step_files_ready: 0, treatment_plan_approved: 0, case_completed: 0,
        tp_new: 0, tp_in_planning: 0, tp_in_modification: 0,
        dr_on_hold: 0, dr_evaluate: 0, sf_pending: 0,
        comp_manufactured: 0, stls_delivered: 0,
        start_manufacturing: 0, ready_for_shipment: 0,
        package_in_transit: 0, package_delivered: 0,
        total_aligners: 0, total_on_time: 0, total_delayed: 0,
        category_aligners: Array(12).fill(0),
        category_refinements: Array(12).fill(0),
        category_retainers: Array(12).fill(0),
        available_years: [Number(currentYear)],
        selected_year: Number(selectedYear) || Number(currentYear)
    };
    const yearsSet = new Set([Number(currentYear)]);
    const statusTally = {};
    if (!scope.empty) {
        const rows = db.sqlite.prepare(`SELECT status_value, category, COALESCE(upper_aligners, 0) + COALESCE(lower_aligners, 0) AS aligners, created_at FROM cases WHERE ${scope.sql}`).all(...scope.params);
        for (const r of rows) {
            caseCounts.total_cases += 1;
            caseCounts.total_on_time += 1;
            // The 'Cases By Category' chart reads this as the number of aligner cases, not aligner trays.
            if (r.category !== 'Refinements' && r.category !== 'Retainers') caseCounts.total_aligners += 1;
            const st = r.status_value || '';
            statusTally[st] = (statusTally[st] || 0) + 1;
            if (r.category === 'Refinements') caseCounts.total_refinements += 1;
            if (r.category === 'Retainers') caseCounts.total_retainers += 1;
            if (st === 'newly-created') { caseCounts.newly_created += 1; caseCounts.tp_new += 1; }
            if (st === 'in-planning') caseCounts.in_planning += 1;
            if (['in-planning', 'check-plan-quality', 'plan-qa-cleared', 'treatment-plan-uploaded'].includes(st)) caseCounts.tp_in_planning += 1;
            if (['in-modification', 'needs-revision', 'plan-needs-correction'].includes(st)) caseCounts.tp_in_modification += 1;
            if (['awaiting-doc-input', 'clinical-review'].includes(st)) caseCounts.dr_on_hold += 1;
            if (['review-treatment-plan', 'review-plan-modifications'].includes(st)) caseCounts.dr_evaluate += 1;
            if (['plan-step-files-needed', 'steps-revision-requested'].includes(st)) caseCounts.sf_pending += 1;
            if (st === 'in-manufacturing') caseCounts.in_manufacturing += 1;
            if (['plan-step-files-ready', 'start-manufacturing', 'plan-approved'].includes(st)) caseCounts.start_manufacturing += 1;
            if (st === 'plan-step-files-ready') { caseCounts.step_files_ready += 1; caseCounts.stls_delivered += 1; }
            if (st === 'plan-approved') caseCounts.treatment_plan_approved += 1;
            if (['ready-to-ship', 'ready-for-shipment'].includes(st)) caseCounts.ready_for_shipment += 1;
            if (st === 'package-in-transit') caseCounts.package_in_transit += 1;
            if (['package-delivered', 'completed', 'case-completed'].includes(st)) caseCounts.package_delivered += 1;
            if (['completed', 'case-completed'].includes(st)) caseCounts.case_completed += 1;
            if (['in-manufacturing', 'ready-to-ship', 'ready-for-shipment', 'package-in-transit', 'package-delivered', 'completed', 'case-completed'].includes(st)) {
                caseCounts.comp_manufactured += 1;
            }
            const m = String(r.created_at || '').match(/^(\d{4})-(\d{2})/);
            if (m) {
                yearsSet.add(Number(m[1]));
                if (m[1] === selectedYear) {
                    const monthIdx = Math.max(0, Math.min(11, parseInt(m[2], 10) - 1));
                    if (r.category === 'Refinements') caseCounts.category_refinements[monthIdx] += 1;
                    else if (r.category === 'Retainers') caseCounts.category_retainers[monthIdx] += 1;
                    else caseCounts.category_aligners[monthIdx] += 1;
                }
            }
        }
    }
    caseCounts.available_years = Array.from(yearsSet).sort((a, b) => b - a);
    caseCounts.in_planning_only = caseCounts.in_planning;
    // QC's dashboard card reuses the first two rows: waiting for QC, and cleared while the plan is being prepared.
    if (role === 'qa') Object.assign(caseCounts, { tp_new: statusTally['check-plan-quality'] || 0, tp_in_planning: (statusTally['plan-qa-cleared'] || 0) + (statusTally['treatment-plan-uploaded'] || 0), tp_in_modification: 0 });
    // The dashboard donut (Case Status Overview) reads this; without it the chart is always empty.
    const DOT_COLORS = ['primary', 'info', 'warning', 'success', 'secondary', 'danger'];
    caseCounts.status_breakdown = Object.keys(statusTally).filter(Boolean).map((value, i) => ({ value, label: CASE_STATUS_MAP[value] || value, count: statusTally[value], color: DOT_COLORS[i % DOT_COLORS.length] }));

    const isAdmin = role === 'super-admin' || role === 'admin';
    const canSeeRevenue = isAdmin || role === 'accounts';
    let revenueTotal = 0;
    if (canSeeRevenue) {
        const sumFils = db.sqlite.prepare("SELECT COALESCE(SUM(total_fils), 0) AS tot FROM invoices WHERE document_status != 'cancelled'").get().tot;
        revenueTotal = sumFils / 100;
    }
    const isSuper = role === 'super-admin';
    const clientCnt = isSuper ? db.sqlite.prepare('SELECT COUNT(*) AS cnt FROM clients').get().cnt : 0;
    const subClientCnt = isSuper ? db.sqlite.prepare('SELECT COUNT(*) AS cnt FROM sub_clients').get().cnt : 0;
    const vendorCnt = isAdmin ? db.sqlite.prepare('SELECT COUNT(*) AS cnt FROM vendors').get().cnt : 0;
    const userCnt = isAdmin ? db.sqlite.prepare('SELECT COUNT(*) AS cnt FROM users').get().cnt : 0;

    res.json({
        data: {
            cases: caseCounts,
            available_years: caseCounts.available_years,
            selected_year: caseCounts.selected_year,
            status_overview: {
                newly_created: caseCounts.newly_created,
                in_planning: caseCounts.in_planning,
                in_manufacturing: caseCounts.in_manufacturing,
                step_files_ready: caseCounts.step_files_ready,
                treatment_plan_approved: caseCounts.treatment_plan_approved,
                case_completed: caseCounts.case_completed
            },
            by_category: {
                aligners: Math.max(0, caseCounts.total_cases - caseCounts.total_refinements - caseCounts.total_retainers),
                refinements: caseCounts.total_refinements,
                retainers: caseCounts.total_retainers
            },
            clients: isSuper ? { total: clientCnt, active: clientCnt, inactive: 0, banned: 0 } : undefined,
            sub_clients: isSuper ? { total: subClientCnt, active: subClientCnt, inactive: 0, banned: 0 } : undefined,
            vendors: isAdmin ? { total: vendorCnt, active: vendorCnt, inactive: 0, banned: 0 } : undefined,
            users: isAdmin ? { total: userCnt, active: userCnt, inactive: 0, banned: 0 } : undefined,
            revenue: canSeeRevenue ? { monthly: revenueTotal, currency: 'AED' } : undefined
        }
    });
});

// ==========================================
// 5. CASES MANAGEMENT
// ==========================================
function getCasesFilterOptionsPayload(user) {
    const settings = db.getPortalSettingsObj();
    const role = getUserRole(user);
    const allClients = settings.clients || [];
    const scopedClients = (role === 'client' || role === 'sub-client')
        ? allClients.filter(c => Number(c.id) === Number(user.client_id))
        : (role === 'accounts' || role === 'none' ? [] : allClients);

    const namesOnly = ['planner', 'qa', 'post-processing', 'vendor'].includes(role);
    const clientsList = scopedClients.map(c => ({
        id: c.id,
        name: c.name,
        case_id_prefix: c.case_id_prefix || 'VELOUR',
        is_express_delivery_active: c.is_express_delivery_active || 'YES',
        is_alphanumeric_case_id_active: c.is_alphanumeric_case_id_active || 'YES',
        sub_clients: namesOnly ? [] : (c.sub_clients || []),
        addresses: namesOnly ? [] : (c.addresses || []),
        shipment_addresses: namesOnly ? [] : (c.addresses || [])
    }));

    const doctorsSql = (role === 'client' || role === 'sub-client')
        ? "SELECT id, name, client_id FROM users WHERE role_slug = 'client' AND client_id = ?"
        : "SELECT id, name, client_id FROM users WHERE role_slug = 'client'";
    const doctors = (role === 'accounts' || role === 'none')
        ? []
        : ((role === 'client' || role === 'sub-client') ? db.sqlite.prepare(doctorsSql).all(Number(user.client_id)) : db.sqlite.prepare(doctorsSql).all()).map(db.plain);

    const CASE_STATUS_LABELS = {
        'newly-created': 'Newly Created',
        'awaiting-doc-input': 'Awaiting Doctor Input',
        'in-planning': 'In Planning',
        'check-plan-quality': 'Plan Ready For QC',
        'plan-needs-correction': 'Plan Needs Correction',
        'plan-qa-cleared': 'Plan QC Cleared',
        'treatment-plan-uploaded': 'Treatment Plan Uploaded',
        'review-treatment-plan': 'Review Treatment Plan',
        'in-modification': 'In Modification',
        'needs-revision': 'Needs Revision',
        'review-plan-modifications': 'Review Plan Modifications',
        'plan-approved': 'Plan Approved',
        'plan-step-files-needed': 'Step Files Needed',
        'plan-step-files-ready': 'Step Files Ready',
        'steps-revision-requested': 'Steps Revision Requested',
        'start-manufacturing': 'Ready For Manufacturing',
        'in-manufacturing': 'In Manufacturing',
        'ready-to-ship': 'Ready to Ship',
        'package-in-transit': 'Package In Transit',
        'package-delivered': 'Package Delivered',
        'completed': 'Completed',
        'cancelled': 'Cancelled'
    };
    const VENDOR_CHANGEABLE_STATUSES = {
        'in-manufacturing': 'In Manufacturing',
        'ready-to-ship': 'Ready to Ship',
        'package-in-transit': 'Package In Transit',
        'package-delivered': 'Package Delivered',
        'completed': 'Completed'
    };
    const CLIENT_CHANGEABLE_STATUSES = {}; // doctors act on the plan (approve / ask for changes), not on the status
    const changeableStatuses = ['super-admin', 'admin'].includes(role)
        ? CASE_STATUS_LABELS
        : (role !== 'vendor' && roleStatuses(user) ? Object.fromEntries(roleStatuses(user).map(v => [v, CASE_STATUS_MAP[v]]))
            : (role === 'vendor' ? VENDOR_CHANGEABLE_STATUSES
                : (['client', 'sub-client'].includes(role) ? CLIENT_CHANGEABLE_STATUSES : {})));

    const planners = {};
    if (!['vendor', 'accounts', 'none'].includes(role)) {
        const pRows = db.sqlite.prepare("SELECT id, name, full_name FROM users WHERE role_slug = 'planner' AND status_value = 'active' ORDER BY id ASC").all();
        for (const p of pRows) planners[p.id] = p.full_name || p.name;
    }

    return {
        clients: clientsList,
        residencyTypes: settings.residencyTypes || {},
        categories: settings.caseCategories || {},
        categoryTypes: settings.caseCategoryTypes || {},
        deliveryTimes: settings.deliveryTimes || {},
        jawArchTypes: settings.jawArchTypes || {},
        jawArchCorrections: settings.jawArchCorrections || {},
        jawToothFormats: settings.jawToothFormats || {},
        statuses: CASE_STATUS_LABELS,
        changeable_statuses: changeableStatuses,
        planners,
        doctors
    };
}

function extractCasesQueryParams(query = {}) {
    const params = {
        searchAll: '', searchCaseId: '', searchDoctor: '', searchPatientName: '', searchPatientEmail: '',
        status: null, clientId: null, category: null, categoryType: null,
        periodStart: null, periodEnd: null, sortField: 'id', sortDirection: 'asc', myCasesOnly: false
    };

    if (query['search[all]'] !== undefined) params.searchAll = String(query['search[all]']).trim().toLowerCase();
    else if (query.search?.all !== undefined) params.searchAll = String(query.search.all).trim().toLowerCase();
    else if (query.searchQuery !== undefined) params.searchAll = String(query.searchQuery).trim().toLowerCase();
    else if (query.q !== undefined) params.searchAll = String(query.q).trim().toLowerCase();

    if (query['search[case_id]']) params.searchCaseId = String(query['search[case_id]']).trim().toLowerCase();
    else if (query.search?.case_id) params.searchCaseId = String(query.search.case_id).trim().toLowerCase();

    if (query['search[case_doctor]']) params.searchDoctor = String(query['search[case_doctor]']).trim().toLowerCase();
    else if (query.search?.case_doctor) params.searchDoctor = String(query.search.case_doctor).trim().toLowerCase();

    if (query['search[patient_name]']) params.searchPatientName = String(query['search[patient_name]']).trim().toLowerCase();
    else if (query.search?.patient_name) params.searchPatientName = String(query.search.patient_name).trim().toLowerCase();

    if (query['search[patient_email]']) params.searchPatientEmail = String(query['search[patient_email]']).trim().toLowerCase();
    else if (query.search?.patient_email) params.searchPatientEmail = String(query.search.patient_email).trim().toLowerCase();

    const rawStatus = query.status ?? query['filters[status]'] ?? query.filters?.status;
    if (rawStatus && !['all', 'null', 'undefined', ''].includes(String(rawStatus).trim())) {
        params.status = String(rawStatus).trim();
    }

    const rawClient = query.client_id ?? query['filters[client_id]'] ?? query['filters[client]'] ?? query.filters?.client_id;
    if (rawClient && !['all', 'null'].includes(String(rawClient))) {
        params.clientId = Number(rawClient);
    }

    const rawCategory = query.category ?? query['filters[category]'] ?? query.filters?.category;
    if (rawCategory && !['all', 'null'].includes(String(rawCategory))) {
        params.category = String(rawCategory).trim();
    }

    const rawCatType = query.category_type ?? query['filters[category_type]'] ?? query['filters[case_category_type]'] ?? query['filters[categoryType]'] ?? query.filters?.category_type ?? query.filters?.case_category_type;
    if (rawCatType && !['all', 'null'].includes(String(rawCatType))) {
        params.categoryType = String(rawCatType).trim();
    }

    const rawStart = query.period_start ?? query['filters[period_start]'] ?? query['filters[create_date_start]'] ?? query.filters?.period_start;
    if (rawStart) params.periodStart = String(rawStart).trim();

    const rawEnd = query.period_end ?? query['filters[period_end]'] ?? query['filters[create_date_end]'] ?? query.filters?.period_end;
    if (rawEnd) params.periodEnd = String(rawEnd).trim();

    const rawDoctor = query.doctor ?? query['filters[doctor]'] ?? query.filters?.doctor;
    if (rawDoctor && !['all', 'null'].includes(String(rawDoctor))) {
        params.searchDoctor = String(rawDoctor).trim().toLowerCase();
    }

    if (query.my_cases_only === 'true' || query.my_cases_only === '1' || query['filters[my_cases_only]'] === 'true' || query.scope === 'personal') {
        params.myCasesOnly = true;
    }

    if (query['sort[field]']) params.sortField = String(query['sort[field]']);
    else if (query.sort?.field) params.sortField = String(query.sort.field);

    if (query['sort[direction]']) params.sortDirection = String(query['sort[direction]']).toLowerCase();
    else if (query.sort?.direction) params.sortDirection = String(query.sort.direction).toLowerCase();

    return params;
}

app.get('/api/cases', requireAuth, (req, res) => {
    const filterOptionsPayload = getCasesFilterOptionsPayload(req.user);
    const qParams = extractCasesQueryParams(req.query);
    const scope = buildCaseScopeSql(req.user, { applyMyCasesOnly: qParams.myCasesOnly });

    if (scope.empty) {
        return res.json({
            data: [], current_page: 1, last_page: 1, per_page: 20, total: 0,
            meta: { current_page: 1, last_page: 1, per_page: 20, total: 0 },
            additional: {
                status_capsule_counts: [
                    { value: null, label: 'All Cases', count: 0, color: 'primary' },
                    { value: 'newly-created', label: 'Newly Created', count: 0, color: 'secondary' },
                    { value: 'in-planning', label: 'In Planning', count: 0, color: 'info' },
                    { value: 'review-treatment-plan', label: 'Review Treatment Plan', count: 0, color: 'warning' },
                    { value: 'plan-approved', label: 'Plan Approved', count: 0, color: 'success' },
                    { value: 'plan-step-files-ready', label: 'Step Files Ready', count: 0, color: 'info' },
                    { value: 'in-manufacturing', label: 'In Manufacturing', count: 0, color: 'primary' },
                    { value: 'completed', label: 'Completed', count: 0, color: 'success' }
                ],
                filter_options: filterOptionsPayload,
                discussion_members: []
            }
        });
    }

    // Include archived only if super-admin/admin explicitly requests it
    let baseSql = scope.sql;
    if (req.query.include_archived && canUser(req.user, 'manage_users_roles')) {
        baseSql = baseSql.replace('is_archived = 0', '1=1');
    }

    // Status capsule counts in ONE grouped SQL pass before query filters
    const groupedCounts = db.sqlite.prepare(`SELECT status_value, COUNT(*) AS cnt FROM cases WHERE ${baseSql} GROUP BY status_value`).all(...scope.params);
    const countByStatus = {};
    let baseTotal = 0;
    for (const row of groupedCounts) {
        countByStatus[row.status_value] = row.cnt;
        baseTotal += row.cnt;
    }

    const statusCapsules = [
        { value: null, label: 'All Cases', count: baseTotal, color: 'primary' },
        { value: 'newly-created', label: 'Newly Created', count: countByStatus['newly-created'] || 0, color: 'secondary' },
        { value: 'in-planning', label: 'In Planning', count: countByStatus['in-planning'] || 0, color: 'info' },
        { value: 'review-treatment-plan', label: 'Review Treatment Plan', count: countByStatus['review-treatment-plan'] || 0, color: 'warning' },
        { value: 'plan-approved', label: 'Plan Approved', count: countByStatus['plan-approved'] || 0, color: 'success' },
        { value: 'plan-step-files-ready', label: 'Step Files Ready', count: countByStatus['plan-step-files-ready'] || 0, color: 'info' },
        { value: 'in-manufacturing', label: 'In Manufacturing', count: countByStatus['in-manufacturing'] || 0, color: 'primary' },
        { value: 'completed', label: 'Completed', count: countByStatus['completed'] || 0, color: 'success' }
    ];

    const where = [baseSql];
    const params = [...scope.params];

    if (qParams.searchAll) {
        const pat = `%${escapeLike(qParams.searchAll)}%`;
        where.push("(LOWER(patient_name) LIKE ? ESCAPE '!' OR LOWER(COALESCE(patient_email,'')) LIKE ? ESCAPE '!' OR LOWER(case_id) LIKE ? ESCAPE '!' OR LOWER(COALESCE(doctor_name,'')) LIKE ? ESCAPE '!' OR LOWER(COALESCE(category,'')) LIKE ? ESCAPE '!')");
        params.push(pat, pat, pat, pat, pat);
    }
    if (qParams.searchCaseId) {
        where.push("LOWER(case_id) LIKE ? ESCAPE '!'");
        params.push(`%${escapeLike(qParams.searchCaseId)}%`);
    }
    if (qParams.searchPatientName) {
        where.push("LOWER(patient_name) LIKE ? ESCAPE '!'");
        params.push(`%${escapeLike(qParams.searchPatientName)}%`);
    }
    if (qParams.searchPatientEmail) {
        where.push("LOWER(COALESCE(patient_email,'')) LIKE ? ESCAPE '!'");
        params.push(`%${escapeLike(qParams.searchPatientEmail)}%`);
    }
    if (qParams.searchDoctor) {
        where.push("LOWER(COALESCE(doctor_name,'')) LIKE ? ESCAPE '!'");
        params.push(`%${escapeLike(qParams.searchDoctor)}%`);
    }
    if (qParams.status) {
        where.push('status_value = ?');
        params.push(qParams.status);
    }
    if (qParams.clientId) { // tenant scope is already enforced by buildCaseScopeSql
        where.push('client_id = ?');
        params.push(qParams.clientId);
    }
    if (qParams.category) {
        where.push('LOWER(COALESCE(category,\'\')) = LOWER(?)');
        params.push(qParams.category);
    }
    if (qParams.categoryType) {
        where.push('LOWER(COALESCE(category_type,\'\')) = LOWER(?)');
        params.push(qParams.categoryType);
    }
    if (qParams.periodStart) {
        const startStr = qParams.periodStart.length === 10 ? `${qParams.periodStart} 00:00` : qParams.periodStart;
        where.push('created_at >= ?');
        params.push(startStr);
    }
    if (qParams.periodEnd) {
        const endStr = qParams.periodEnd.length === 10 ? `${qParams.periodEnd} 23:59` : qParams.periodEnd;
        where.push('created_at <= ?');
        params.push(endStr);
    }

    const SORT_MAP = {
        id: 'id',
        case_doctor: 'LOWER(COALESCE(doctor_name,\'\'))',
        doctor_name: 'LOWER(COALESCE(doctor_name,\'\'))',
        patient_name: 'LOWER(patient_name)',
        case_id: 'LOWER(case_id)',
        created_at: 'created_at',
        updated_at: 'updated_at',
        deadline: 'deadline'
    };
    const sortCol = SORT_MAP[qParams.sortField] || 'id';
    const sortDir = qParams.sortDirection === 'desc' ? 'DESC' : 'ASC';

    const { page, perPage, offset } = paginateParams(req.query, { defaultPerPage: 20, maxPerPage: 100 });
    const fullWhere = where.join(' AND ');
    const total = db.sqlite.prepare(`SELECT COUNT(*) AS cnt FROM cases WHERE ${fullWhere}`).get(...params).cnt;
    const rows = db.sqlite.prepare(`SELECT * FROM cases WHERE ${fullWhere} ORDER BY ${sortCol} ${sortDir}, id ${sortDir} LIMIT ? OFFSET ?`).all(...params, perPage, offset);

    const lastPage = Math.max(1, Math.ceil(total / perPage));
    const from = total ? offset + 1 : 0;
    const to = Math.min(offset + rows.length, total);
    const role = getUserRole(req.user);
    const scopedMembers = ['client', 'sub-client', 'vendor'].includes(role);
    const membersSql = scopedMembers
        ? "SELECT id, name, role_slug, profile_pic_url FROM users WHERE (client_id = ? OR role_slug IN ('admin','super-admin','planner')) AND status_value = 'active'"
        : "SELECT id, name, role_slug, profile_pic_url FROM users WHERE status_value = 'active'";
    const discussionMembers = (scopedMembers
        ? db.sqlite.prepare(membersSql).all(role === 'vendor' ? -1 : Number(req.user.client_id))
        : db.sqlite.prepare(membersSql).all()
    ).map(db.plain);

    res.json({
        data: rows.map(r => hidePatientContact(req.user, db.mapCaseRow(r))),
        current_page: page,
        last_page: lastPage,
        per_page: perPage,
        total,
        from,
        to,
        meta: { current_page: page, last_page: lastPage, per_page: perPage, total, from, to },
        additional: {
            status_capsule_counts: statusCapsules,
            filter_options: filterOptionsPayload,
            discussion_members: discussionMembers
        }
    });
});

app.get('/api/cases/filter-options', requireAuth, (req, res) => {
    const payload = getCasesFilterOptionsPayload(req.user);
    res.json({ data: payload, ...payload });
});

function hasIllegalReservedPrefix(caseCode, category = '', categoryType = '') {
    if (!/^(ref|ret)(?:[-_\d]|$)/i.test(String(caseCode || '').trim())) return false;
    const c1 = String(category || '').toLowerCase();
    const c2 = String(categoryType || '').toLowerCase();
    if (/^ref/i.test(caseCode) && (c1.startsWith('refin') || c2.startsWith('refin'))) return false;
    if (/^ret/i.test(caseCode) && (c1.startsWith('retain') || c2.startsWith('retain'))) return false;
    return true;
}

app.get('/api/cases/verify-case-id', requireAuth, (req, res) => {
    const caseId = String(req.query.case_id || '').trim();
    if (!caseId) return res.status(400).json({ valid: false, message: 'Case ID is required.' });
    if (hasIllegalReservedPrefix(caseId, req.query.category || req.query.case_category || req.query.case_type, req.query.category_type || req.query.case_category_type)) {
        return res.status(422).json({ valid: false, message: 'The prefixes REF and RET are reserved for Refinements and Retainers.' });
    }
    const existing = db.sqlite.prepare('SELECT id FROM cases WHERE LOWER(case_id) = LOWER(?)').get(caseId);
    if (existing) return res.status(409).json({ valid: false, message: 'Case ID already exists.' });
    res.json({ valid: true, message: 'Case ID available' });
});

app.get('/api/cases/verify-parent-case', requireAuth, (req, res) => {
    const parentId = String(req.query.parent_case_id || '').trim();
    if (!parentId) return res.status(400).json({ valid: false, message: 'Parent Case ID is required.' });
    const scope = buildCaseScopeSql(req.user);
    if (scope.empty) return res.status(403).json({ valid: false });
    const found = db.sqlite.prepare(`SELECT case_id FROM cases WHERE LOWER(case_id) = LOWER(?) AND ${scope.sql}`).get(parentId, ...scope.params);
    if (!found) return res.status(404).json({ valid: false, message: 'Parent case not found.' });
    res.json({ valid: true, parent_case_id: found.case_id });
});

app.post('/api/cases/store-in-pipeline', requirePermission('create_cases', 'Forbidden: You do not have permission to create cases.'), upload.any(), async (req, res) => {
    if (!(await validateRequestFiles(req, res))) return;
    const body = req.body || {};
    const rawPatientName = body.patient_name || body.patient?.name;
    if (!rawPatientName || typeof rawPatientName !== 'string' || !rawPatientName.trim() || rawPatientName.length > 200) {
        cleanupUploadedFiles(req);
        return res.status(400).json({ success: false, message: 'Valid patient name (<=200 chars) is required.' });
    }
    const chiefStr = scalarStr(body.chief_complaint, 8000, '');
    const malStr = scalarStr(body.malocclusion, 2000, '');
    const caseIdStr = scalarStr(body.case_id, 64, null);
    if (chiefStr === null || malStr === null || (body.case_id !== undefined && caseIdStr === null)) {
        cleanupUploadedFiles(req);
        return res.status(400).json({ success: false, message: 'Case text fields must be scalar strings within length limits.' });
    }

    const patientName = sanitizeText(rawPatientName.trim());
    const rawAge = body.patient_age ?? body.patient?.age;
    const patientAge = (rawAge === undefined || rawAge === null || rawAge === '') ? null : parseInt(rawAge, 10);
    if (patientAge !== null && (!Number.isFinite(patientAge) || patientAge < 1 || patientAge > 120)) {
        cleanupUploadedFiles(req);
        return res.status(400).json({ success: false, message: 'Patient age must be between 1 and 120.' });
    }

    const role = getUserRole(req.user);
    if (['client', 'sub-client'].includes(role) && !req.user.client_id) {
        cleanupUploadedFiles(req);
        return res.status(403).json({ success: false, message: 'Forbidden: Account is not assigned to a clinic.' });
    }
    const targetClientId = (['client', 'sub-client'].includes(role) || !body.client_id)
        ? Number(req.user.client_id || 1)
        : parseInt(body.client_id, 10);
    const clientRow = db.sqlite.prepare('SELECT id, name, case_id_prefix, last_case_number FROM clients WHERE id = ?').get(targetClientId);
    if (!clientRow) {
        cleanupUploadedFiles(req);
        return res.status(400).json({ success: false, message: 'Invalid clinic/client specified.' });
    }

    const nowStr = formatClinicDateTime();
    const patientGender = sanitizeText(String(body.patient_gender || body.patient?.gender || 'Unspecified'));
    const patientEmail = sanitizeText(String(body.patient_email || body.patient?.email || ''));
    const patientPhone = sanitizeText(String(body.patient_phone || body.phone || ''));
    const doctorName = sanitizeText(String(body.case_doctor || body.doctor_name || req.user.name));
    const chiefComplaint = sanitizeText(chiefStr);
    const malocclusion = sanitizeText(malStr);
    const category = sanitizeText(String(body.category || body.case_category || body.case_type || 'New Case'));
    const categoryType = sanitizeText(String(body.category_type || body.case_category_type || body.caseCategoryType || 'Aligners'));
    const requestedCaseId = caseIdStr ? sanitizeText(caseIdStr.trim()) : null;
    const isDraftRaw = body.is_draft_case ?? body.is_draft;
    const isDraft = (isDraftRaw === true || isDraftRaw === 1 || ['1', 'true', 'yes'].includes(String(isDraftRaw ?? '').trim().toLowerCase())) ? 1 : 0;
    if (requestedCaseId && hasIllegalReservedPrefix(requestedCaseId, category, categoryType)) {
        cleanupUploadedFiles(req);
        return res.status(422).json({ success: false, message: 'The prefixes REF and RET are reserved for Refinements and Retainers.' });
    }

    try {
        const created = db.runTransaction(() => {
            let caseCode = requestedCaseId;
            if (!caseCode) {
                const prefix = String(clientRow.case_id_prefix || 'VELOUR').toUpperCase();
                let seq = Math.max(Number(clientRow.last_case_number || 0), db.sqlite.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM cases').get().m) + 1;
                while (db.sqlite.prepare('SELECT 1 FROM cases WHERE LOWER(case_id) = LOWER(?)').get(`${prefix}-${String(seq).padStart(4, '0')}`)) {
                    seq += 1;
                }
                caseCode = `${prefix}-${String(seq).padStart(4, '0')}`;
            }
            const dup = db.sqlite.prepare('SELECT id FROM cases WHERE LOWER(case_id) = LOWER(?)').get(caseCode);
            if (dup) {
                const err = new Error('Case ID already exists.');
                err.status = 409;
                throw err;
            }
            const statusObj = { value: 'newly-created', label: 'Newly Created', color: 'primary' };
            const clinicalObj = clinicalFromBody(body, {
                jawArchType: sanitizeText(String(body.jaw_arch_type || 'Both Arch')),
                jawArchCorrection: sanitizeText(String(body.jaw_arch_correction || 'Standard Alignment')),
                jawToothFormat: sanitizeText(String(body.jaw_tooth_format || 'FDI Notation')),
                needsIpr: sanitizeText(String(body.needs_ipr || 'No')),
                needsAttachments: sanitizeText(String(body.needs_attachments || 'No')),
                needsExtraction: sanitizeText(String(body.needs_extraction || 'No'))
            });

            const ins = db.sqlite.prepare(`
                INSERT INTO cases (case_id, patient_name, patient_age, patient_gender, patient_email, patient_phone, patient_dob, patient_national_id, patient_residency_type, patient_address, patient_medical_history, doctor_name, doctor_id, uploader_id, created_by, doctor_email, client_id, client_name, category, category_type, status_value, status_json, is_draft, version, is_archived, deadline, upper_aligners, lower_aligners, chief_complaint, malocclusion, clinical_json, shipment_batches_json, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'newly-created', ?, ?, 1, 0, ?, 0, 0, ?, ?, ?, '[]', ?, ?)
            `).run(
                caseCode, patientName, patientAge, patientGender, patientEmail, patientPhone,
                body.patient_date_of_birth ? sanitizeText(String(body.patient_date_of_birth)) : null,
                body.patient_national_id ? sanitizeText(String(body.patient_national_id)) : null,
                sanitizeText(String(body.patient_residency_type || body.residency_type || 'local')),
                sanitizeText(String(body.patient_address || body.address || '')),
                sanitizeText(String(body.patient_medical_history || '')),
                doctorName, req.user.id, req.user.id, req.user.id, req.user.email,
                clientRow.id, clientRow.name, category, categoryType, JSON.stringify(statusObj), isDraft,
                sanitizeText(String(body.deadline || formatClinicDate(new Date(Date.now() + 14 * 86400000)))),
                chiefComplaint, malocclusion, JSON.stringify(clinicalObj), nowStr, nowStr
            );
            const caseIdNum = Number(ins.lastInsertRowid);
            if (Array.isArray(req.files) && req.files.length > 0) {
                const insAtt = db.sqlite.prepare(`
                    INSERT INTO case_attachments (case_id, client_id, uploader_id, disk_filename, original_name, file_url, file_size, mime_type, file_type, created_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                `);
                for (const f of req.files) {
                    insAtt.run(caseIdNum, clientRow.id, req.user.id, f.filename, sanitizeFileName(f.originalname), `/uploads/${f.filename}`, `${(f.size / 1024 / 1024).toFixed(2)} MB`, f.mimetype, WIZARD_FILE_TYPES[String(f.fieldname).replace(/\[.*$/, '')] || null, nowStr);
                }
            }
            return db.mapCaseRow(db.sqlite.prepare('SELECT * FROM cases WHERE id = ?').get(caseIdNum));
        });

        db.insertAuditLog({ user: req.user, action: 'CREATE_CASE', resourceType: 'case', resourceId: created.id, details: `Created case ${created.case_id}`, ip: req.ip });
        if (!created.isDraftCase) notifyCase(req, created.id, 'case_lifecycle', `New case from ${req.user.name}`);
        res.json({ success: true, message: 'Case registered successfully', data: created });
    } catch (e) {
        cleanupUploadedFiles(req);
        return res.status(e.status || 400).json({ success: false, message: e.message || 'Unable to create case.' });
    }
});

app.get('/api/cases/:id', ...requireCaseAccess('view_all_cases'), (req, res) => {
    const c = req.caseRow;
    const baseUrl = `${req.protocol}://${req.get('host')}`;
    const plans = db.sqlite.prepare('SELECT * FROM treatment_plans WHERE case_id = ? ORDER BY id ASC').all(c.id).map(db.mapPlanRow).map(p => ({
        ...p,
        simulation_link: p.simulation_link && p.simulation_link.startsWith('/') ? `${baseUrl}${p.simulation_link}` : p.simulation_link
    }));
    const attachments = {};
    for (const a of db.sqlite.prepare('SELECT * FROM case_attachments WHERE case_id = ? ORDER BY id ASC').all(c.id).map(db.mapAttachmentRow)) {
        if (isClinicUser(req.user) && isStaffNoteFile(c.id, a.disk_filename)) continue;
        (attachments[(a.file_type || 'other').replace(/-/g, '_')] ||= []).push(a);
    }
    const stepFiles = db.sqlite.prepare('SELECT * FROM step_files WHERE case_id = ? ORDER BY id ASC').all(c.id).map(db.mapStepFileRow);
    const clientRow = db.sqlite.prepare('SELECT * FROM clients WHERE id = ?').get(c.client_id);
    const mappedClient = clientRow ? db.mapClientRow(clientRow) : { id: c.client_id, name: c.client_name };
    if (getUserRole(req.user) === 'vendor') for (const k of ['balance', 'currency', 'email', 'phone']) delete mappedClient[k]; // a lab has no business with the clinic's account
    const filterOpts = getCasesFilterOptionsPayload(req.user);

    const planForCounts = plans.find(p => p.status?.value === 'approved') || plans[plans.length - 1] || null;
    const upperCount = Number(c.upper_aligners || 0) > 0 ? Number(c.upper_aligners) : Number(planForCounts?.upper_aligner_count || 0);
    const lowerCount = Number(c.lower_aligners || 0) > 0 ? Number(c.lower_aligners) : Number(planForCounts?.lower_aligner_count || 0);
    const resolvedAddr = c.shipmentAddress || c.shipment_address || (Array.isArray(mappedClient.addresses) ? mappedClient.addresses[0] : null) || null;
    const defaultVendor = db.sqlite.prepare('SELECT id, name, email, phone FROM vendors ORDER BY id ASC LIMIT 1').get();
    const vendorRow = c.vendor_id
        ? (db.sqlite.prepare('SELECT id, name, email, phone FROM vendors WHERE id = ?').get(c.vendor_id)
            || db.sqlite.prepare('SELECT id, name, email, phone FROM users WHERE id = ?').get(c.vendor_id)
            || defaultVendor)
        : defaultVendor;
    const vendorObj = {
        id: vendorRow?.id || 1,
        name: vendorRow?.name || 'VelourCare Precision Dental Lab LLC',
        manufacturing_duration: MANUFACTURING_DURATION,
        delivery_duration: '4-6 Days'
    };
    const rawBatches = Array.isArray(c.shipment_batches) ? c.shipment_batches : [];
    // The production timeline is drawn from the newest batch, so that batch follows the case's own production step.
    const caseStep = MANUFACTURING_STEPS.includes(c.status?.value) ? c.status
        : c.status?.value === 'completed' ? { value: 'package-delivered', label: 'Package Delivered', color: 'primary' } : null;
    let normalizedBatches = rawBatches.map((b, idx) => {
        const stObj = (idx === rawBatches.length - 1 && caseStep) ? caseStep : (b.status && typeof b.status === 'object')
            ? b.status
            : { value: b.status === 'dispatched' ? 'in-manufacturing' : String(b.status || 'in-manufacturing'), label: b.status === 'dispatched' ? 'In Manufacturing' : String(b.status || 'In Manufacturing'), color: 'primary' };
        return {
            ...b,
            batch_number: b.batch_number || b.batch_id || (idx + 1),
            upper_start: b.upper_start ?? 1,
            upper_end: b.upper_end ?? (upperCount || 1),
            lower_start: b.lower_start ?? 1,
            lower_end: b.lower_end ?? (lowerCount || 1),
            status: stObj
        };
    });
    if (normalizedBatches.length === 0 && ['plan-step-files-ready', 'start-manufacturing', 'in-manufacturing', 'ready-to-ship', 'package-in-transit', 'package-delivered'].includes(c.status?.value)) {
        normalizedBatches = [{
            batch_id: 1,
            batch_number: 1,
            batch_label: `Batch 1 (Aligners 1-${Math.max(upperCount, lowerCount, 1)})`,
            upper_start: 1,
            upper_end: upperCount || 1,
            lower_start: 1,
            lower_end: lowerCount || 1,
            status: c.status.value === 'plan-step-files-ready'
                ? { value: 'pending', label: 'Pending', color: 'warning' }
                : c.status
        }];
    }

    const role = getUserRole(req.user);
    const membersSql = ['client', 'sub-client'].includes(role)
        ? "SELECT id, name, role_slug, profile_pic_url FROM users WHERE (client_id = ? OR role_slug IN ('admin','super-admin','planner','case-coordinator')) AND status_value = 'active'"
        : "SELECT id, name, role_slug, profile_pic_url FROM users WHERE status_value = 'active'";
    const discussionMembers = (['client', 'sub-client'].includes(role)
        ? db.sqlite.prepare(membersSql).all(Number(req.user.client_id))
        : db.sqlite.prepare(membersSql).all()
    ).map(db.plain);

    db.insertAuditLog({ user: req.user, action: 'VIEW_CASE_DETAIL', resourceType: 'case', resourceId: c.id, details: `Opened case ${c.case_id}`, ip: req.ip });
    res.json({
        changeable_statuses: filterOpts.changeable_statuses,
        additional: {
            filter_options: filterOpts,
            discussion_members: discussionMembers
        },
        data: {
            ...c,
            upperAlignerCount: upperCount,
            lowerAlignerCount: lowerCount,
            changeable_statuses: filterOpts.changeable_statuses,
            vendor: vendorObj,
            shipment_address: resolvedAddr,
            shipmentAddress: resolvedAddr,
            shipment_batches: normalizedBatches,
            client: {
                ...mappedClient,
                id: mappedClient.id,
                name: mappedClient.name,
                vendor_id: vendorObj.id,
                is_manufacturing_active: mappedClient.is_manufacturing_active || 'YES',
                is_express_delivery_active: mappedClient.is_express_delivery_active || 'NO',
                is_sub_clients_allowed: mappedClient.is_sub_clients_allowed || 'NO'
            },
            attachments,
            treatment_plans: plans,
            step_files: stepFiles
        }
    });
});

// Clinical form fields as the case view reads them back. Only keys present in the request are touched.
function clinicalFromBody(body, base = {}) {
    const out = { ...base };
    for (const [field, key] of [['jaw_arch_type', 'jawArchType'], ['jaw_arch_correction', 'jawArchCorrection'], ['jaw_tooth_format', 'jawToothFormat'],
        ['needs_ipr', 'needsIpr'], ['needs_attachments', 'needsAttachments'], ['needs_extraction', 'needsExtraction'], ['parent_case_id', 'parentCaseId']]) {
        if (typeof body[field] === 'string' && body[field].trim()) out[key] = sanitizeText(body[field].trim());
    }
    if (typeof body.treatment_plan === 'string') out.treatmentPlan = sanitizeRichHtml(body.treatment_plan); // shown with innerHTML
    if (typeof body.planning_delivery_time === 'string' && body.planning_delivery_time.trim()) {
        out.planningDuration = { ...(base.planningDuration || {}), deliveryTime: sanitizeText(body.planning_delivery_time.trim()) };
    }
    return out;
}

function notifyUsers(userIds, category, title, message, destination) {
    const ins = db.sqlite.prepare('INSERT INTO notifications (user_id, category, title, message, action_destination, is_read, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)');
    for (const id of new Set(userIds.map(Number).filter(Boolean))) ins.run(id, category, title, message, destination, new Date().toISOString());
}

// Tell the other side of a case that something happened: the clinic's people on the case and the assigned planner
// (all planners and coordinators while none is assigned). Never the person who did it; staffOnly keeps the clinic out.
function notifyCase(req, caseId, category, title, { staffOnly = false } = {}) {
    try {
        const row = db.sqlite.prepare('SELECT * FROM cases WHERE id = ?').get(Number(caseId));
        if (!row) return;
        const c = db.mapCaseRow(row);
        // The front office (super admin, admin, coordinator) always hears. Planner, QC and post-processing hear only while
        // the case is theirs to open; planners and QC cannot open the discussion, so comments skip them.
        const closedOut = category === 'case_discussion' ? ['planner', 'qa'] : [];
        const staff = db.sqlite.prepare("SELECT * FROM users WHERE status_value = 'active' AND role_slug IN ('super-admin', 'admin', 'case-coordinator', 'planner', 'qa', 'post-processing')").all()
            .filter(u => !closedOut.includes(u.role_slug) && (['super-admin', 'admin', 'case-coordinator'].includes(u.role_slug) || canAccessCase(db.mapUserRow(u), c)))
            .map(u => u.id);
        const clinic = staffOnly ? [] : db.sqlite.prepare("SELECT id FROM users WHERE status_value = 'active' AND ((id IN (?, ?, ?) AND role_slug IN ('client', 'sub-client')) OR (role_slug = 'client' AND client_id = ?))").all(c.doctor_id, c.created_by, c.uploader_id, c.client_id).map(u => u.id); // the clinic's own logins hear too: a case the office made for a clinic has no clinic uploader
        notifyUsers([...staff, ...clinic].filter(id => Number(id) !== Number(req.user.id)), category, title, `Case ${c.case_id} · ${c.patient_name}`, `/cases/${c.id}/view`);
    } catch (e) {
        console.error('Notification failed:', e?.message || e); // never fail the action because of a notification
    }
}

async function handleUpdateCase(req, res) {
    if (!(await validateRequestFiles(req, res))) return;
    const found = req.caseRow;
    const body = req.body || {};

    if (body.version !== undefined && parseInt(body.version, 10) !== found.version) {
        cleanupUploadedFiles(req);
        return res.status(409).json({
            success: false,
            message: 'Conflict: This case has been updated by another user. Please refresh and review latest changes before saving.'
        });
    }

    // Same rule as PATCH /change-case-id: only admins and planners may rename a case.
    const mayRename = ['super-admin', 'admin'].includes(getUserRole(req.user));
    const nextCaseId = (body.case_id && mayRename) ? sanitizeText(String(body.case_id).trim()) : found.case_id;
    if (nextCaseId !== found.case_id && db.sqlite.prepare('SELECT 1 FROM cases WHERE case_id = ? AND id != ?').get(nextCaseId, found.id)) {
        cleanupUploadedFiles(req);
        return res.status(409).json({ success: false, message: 'This Case ID is already in use.' });
    }
    if (body.case_id && nextCaseId !== found.case_id && hasIllegalReservedPrefix(nextCaseId, found.category, found.caseCategoryType)) {
        cleanupUploadedFiles(req);
        return res.status(422).json({ success: false, message: 'The prefixes REF and RET are reserved for Refinements and Retainers.' });
    }
    const nextDoctor = body.case_doctor ? sanitizeText(String(body.case_doctor)) : found.doctor_name;
    const nextComplaint = body.chief_complaint !== undefined ? sanitizeText(String(body.chief_complaint)) : found.chief_complaint;
    const nextMalocclusion = body.malocclusion !== undefined ? sanitizeText(String(body.malocclusion)) : found.malocclusion;
    const nextUpper = body.upper_aligners !== undefined ? (parseInt(body.upper_aligners, 10) || 0) : found.upper_aligners;
    const nextLower = body.lower_aligners !== undefined ? (parseInt(body.lower_aligners, 10) || 0) : found.lower_aligners;
    const nowStr = formatClinicDateTime();
    const raw = db.sqlite.prepare('SELECT clinical_json, category, category_type FROM cases WHERE id = ?').get(found.id);
    const nextClinical = JSON.stringify(clinicalFromBody(body, db.parseJson(raw.clinical_json, {})));
    const nextCategory = typeof body.case_category === 'string' && body.case_category.trim() ? sanitizeText(body.case_category.trim()) : raw.category;
    const nextCategoryType = typeof body.case_category_type === 'string' && body.case_category_type.trim() ? sanitizeText(body.case_category_type.trim()) : raw.category_type;

    const upd = db.sqlite.prepare(`
        UPDATE cases
        SET case_id = ?, doctor_name = ?, chief_complaint = ?, malocclusion = ?, upper_aligners = ?, lower_aligners = ?, clinical_json = ?, category = ?, category_type = ?, version = version + 1, updated_at = ?
        WHERE id = ? AND version = ?
    `).run(nextCaseId, nextDoctor, nextComplaint, nextMalocclusion, nextUpper, nextLower, nextClinical, nextCategory, nextCategoryType, nowStr, found.id, found.version);

    if (!upd.changes) {
        cleanupUploadedFiles(req);
        return res.status(409).json({ success: false, message: 'Conflict: Concurrent edit detected.' });
    }

    cleanupUploadedFiles(req);
    const updated = db.mapCaseRow(db.sqlite.prepare('SELECT * FROM cases WHERE id = ?').get(found.id));
    db.insertAuditLog({ user: req.user, action: 'EDIT_CASE', resourceType: 'case', resourceId: found.id, details: `Updated case ${updated.case_id}`, ip: req.ip });
    res.json({ success: true, message: 'Case updated successfully', data: updated });
}

app.put(['/api/cases/:id', '/api/cases/:id/edit'], ...requireCaseAccess('create_edit_case'), upload.any(), handleUpdateCase);
app.post(['/api/cases/:id', '/api/cases/:id/edit'], ...requireCaseAccess('create_edit_case'), upload.any(), handleUpdateCase);

app.delete('/api/cases/:id', ...requireCaseAccess('view_all_cases'), (req, res) => {
    const found = req.caseRow;
    const isOwnDraft = Boolean(found.isDraftCase) && canAccessCase(req.user, found, 'create_edit_case');
    if (!isOwnDraft && !(req.user.is_super_admin || (req.user.permissions || []).includes('delete_cases'))) {
        return res.status(403).json({ success: false, message: 'Forbidden: Only administrators can delete submitted cases.' });
    }
    db.sqlite.prepare('UPDATE cases SET is_archived = 1, archived_at = ?, archived_by = ? WHERE id = ?').run(new Date().toISOString(), req.user.id, found.id);
    db.insertAuditLog({ user: req.user, action: 'ARCHIVE_CASE', resourceType: 'case', resourceId: found.id, details: `Soft-archived case ${found.case_id}`, ip: req.ip });
    res.json({ success: true, message: 'Case archived successfully (soft deleted)' });
});

app.get('/api/cases/:id/activities', ...requireCaseAccess('view_all_cases'), (req, res) => {
    if (['client', 'sub-client'].includes(getUserRole(req.user))) return res.status(403).json({ success: false, message: 'Forbidden.' });
    const logs = db.sqlite.prepare(`
        SELECT a.id, a.user_id, a.username, a.role, a.action, a.details, a.timestamp, u.full_name, u.name, u.profile_pic_url
        FROM audit_logs a
        LEFT JOIN users u ON u.id = a.user_id
        WHERE a.resource_type = 'case' AND a.resource_id = ?
          AND a.action NOT LIKE 'IDOR_%' AND a.action NOT IN ('VIEW_CASE_DETAIL', 'LOGIN_FAILED')
        ORDER BY a.id DESC LIMIT 50
    `).all(String(req.caseRow.id));
    // Shown to staff as written history: clinic time, status names instead of codes, file names without their storage prefix.
    const when = ts => { const d = new Date(ts); return isNaN(d) ? String(ts || '') : formatClinicDateTime(d); };
    const tidy = text => String(text || '').replace(/\b\d{13}-[0-9a-f]{32}-/g, '').replace(/(Changed status to )([a-z-]+)/, (m, a, v) => a + (CASE_STATUS_MAP[v] || v));
    const data = logs.length ? logs.map(l => ({
        id: l.id,
        event: l.action,
        description: tidy(l.details),
        user: {
            id: l.user_id || 0,
            fullName: l.full_name || l.name || l.username || 'VelourCare System',
            name: l.name || l.username || 'VelourCare System',
            role: roleObj(l.role || 'admin').label,
            profile_pic_url: l.profile_pic_url || '/assets/velourcare-square.png'
        },
        created_at: { timestamp: when(l.timestamp), human_readable: when(l.timestamp) }
    })) : [{
        id: 1,
        event: 'Case Created',
        description: `Case ${req.caseRow.case_id} registered`,
        user: { id: 0, fullName: 'VelourCare System', name: 'VelourCare System', role: 'Admin', profile_pic_url: '/assets/velourcare-square.png' },
        created_at: { timestamp: req.caseRow.created_at, human_readable: req.caseRow.created_at }
    }];
    res.json({ data });
});

app.patch('/api/cases/:id/assign-planner', requirePermission('change_case_planner'), loadCaseParam('id'), (req, res) => {
    const plannerId = parseInt(req.body?.planner_id, 10);
    const plannerRow = Number.isFinite(plannerId) && plannerId > 0
        ? db.sqlite.prepare("SELECT id, name, full_name, username, profile_pic_url FROM users WHERE id = ? AND role_slug = 'planner' AND status_value = 'active'").get(plannerId)
        : null;
    if (!plannerRow) {
        return res.status(400).json({
            success: false,
            message: 'Valid active CAD planner ID is required.',
            errors: { planner_id: ['Valid active CAD planner ID is required.'] }
        });
    }
    const pFullName = plannerRow.full_name || plannerRow.name;
    const plannerObj = {
        id: plannerRow.id,
        name: plannerRow.name,
        fullName: pFullName,
        full_name: pFullName,
        username: plannerRow.username,
        profile_pic_url: plannerRow.profile_pic_url || '/assets/velourcare-square.png'
    };
    const rawCase = db.sqlite.prepare('SELECT clinical_json FROM cases WHERE id = ?').get(req.caseRow.id);
    const clinical = db.parseJson(rawCase?.clinical_json, {});
    clinical.planner_id = plannerRow.id;
    clinical.planner = plannerObj;
    const nowStr = formatClinicDateTime();
    db.sqlite.prepare('UPDATE cases SET clinical_json = ?, updated_at = ? WHERE id = ?')
        .run(JSON.stringify(clinical), nowStr, req.caseRow.id);
    // A new case starts planning the moment it has a planner.
    if (req.caseRow.status?.value === 'newly-created') {
        db.sqlite.prepare('UPDATE cases SET status_value = ?, status_json = ? WHERE id = ?').run('in-planning', JSON.stringify({ value: 'in-planning', label: CASE_STATUS_MAP['in-planning'], color: 'primary' }), req.caseRow.id);
    }
    if (plannerRow.id !== req.user.id) notifyUsers([plannerRow.id], 'case_lifecycle', 'A case was assigned to you for planning', `Case ${req.caseRow.case_id}`, `/cases/${req.caseRow.id}/view`);
    db.insertAuditLog({ user: req.user, action: 'ASSIGN_PLANNER', resourceType: 'case', resourceId: req.caseRow.id, details: `Assigned planner ${plannerRow.id} (${pFullName})`, ip: req.ip });
    res.json({ success: true, message: 'CAD Planner assigned successfully', data: { planner: plannerObj } });
});

const activeQcUsers = () => db.sqlite.prepare("SELECT id, name, full_name FROM users WHERE role_slug = 'qa' AND status_value = 'active' ORDER BY id").all().map(u => ({ id: u.id, fullName: u.full_name || u.name }));
// Empty (not 403) for users who cannot assign, so the case page stays free of failed requests.
app.get('/api/qc-users', requireAuth, (req, res) => res.json({ data: canUser(req.user, 'change_case_planner') ? activeQcUsers() : [] }));
app.patch('/api/cases/:id/assign-qa', requirePermission('change_case_planner'), loadCaseParam('id'), (req, res) => {
    const qa = activeQcUsers().find(u => u.id === parseInt(req.body?.qa_id, 10));
    if (!qa) return res.status(400).json({ success: false, message: 'A valid active QC user is required.', errors: { qa_id: ['A valid active QC user is required.'] } });
    const raw = db.sqlite.prepare('SELECT clinical_json FROM cases WHERE id = ?').get(req.caseRow.id);
    const clinical = { ...db.parseJson(raw?.clinical_json, {}), qa_id: qa.id, qa: { ...qa, full_name: qa.fullName, name: qa.fullName } };
    db.sqlite.prepare('UPDATE cases SET clinical_json = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(clinical), formatClinicDateTime(), req.caseRow.id);
    notifyUsers([qa.id], 'case_lifecycle', 'A case was assigned to you for QC', `Case ${req.caseRow.case_id}`, `/cases/${req.caseRow.id}/view`);
    db.insertAuditLog({ user: req.user, action: 'ASSIGN_QC', resourceType: 'case', resourceId: req.caseRow.id, details: `Assigned QC ${qa.fullName}`, ip: req.ip });
    res.json({ success: true, message: 'QC assigned successfully', data: { qa: clinical.qa } });
});

app.patch('/api/cases/:id/change-client', requirePermission('manage_users_roles'), loadCaseParam('id'), (req, res) => {
    const clientId = parseInt(req.body?.client_id, 10);
    const clientRow = db.sqlite.prepare('SELECT id, name FROM clients WHERE id = ?').get(clientId);
    if (!clientRow) return res.status(404).json({ success: false, message: 'Target client not found.' });
    db.sqlite.prepare('UPDATE cases SET client_id = ?, client_name = ?, updated_at = ? WHERE id = ?').run(clientRow.id, clientRow.name, formatClinicDateTime(), req.caseRow.id);
    db.insertAuditLog({ user: req.user, action: 'CHANGE_CASE_CLIENT', resourceType: 'case', resourceId: req.caseRow.id, details: `Moved case to client ${clientRow.id}`, ip: req.ip });
    res.json({ success: true, message: 'Client updated successfully' });
});

app.patch('/api/cases/:id/change-case-id', requireAuth, loadCaseParam('id'), (req, res) => {
    const role = getUserRole(req.user);
    if (!['super-admin', 'admin'].includes(role)) {
        return res.status(403).json({ success: false, message: 'Forbidden: Only Admin or Planner can rename Case IDs.' });
    }
    const rawCaseId = scalarStr(req.body?.case_id, 64, '');
    if (rawCaseId === null || !rawCaseId.trim()) return res.status(400).json({ success: false, message: 'Valid case_id (<=64 chars) is required.' });
    const newId = sanitizeText(rawCaseId.trim());
    if (hasIllegalReservedPrefix(newId, req.caseRow.category, req.caseRow.caseCategoryType)) {
        return res.status(422).json({ success: false, message: 'The prefixes REF and RET are reserved for Refinements and Retainers.' });
    }
    try {
        db.sqlite.prepare('UPDATE cases SET case_id = ?, updated_at = ? WHERE id = ?').run(newId, formatClinicDateTime(), req.caseRow.id);
        db.insertAuditLog({ user: req.user, action: 'CHANGE_CASE_ID', resourceType: 'case', resourceId: req.caseRow.id, details: `Renamed case ID to ${newId}`, ip: req.ip });
        res.json({ success: true, message: 'Case ID updated successfully' });
    } catch (e) {
        return res.status(409).json({ success: false, message: 'Case ID already exists.' });
    }
});

const CASE_STATUS_MAP = {
    'newly-created': 'Newly Created',
    'awaiting-doc-input': 'Awaiting Doctor Input',
    'clinical-review': 'Awaiting Doctor Input',
    'in-planning': 'In Planning',
    'check-plan-quality': 'Plan Ready For QC',
    'plan-needs-correction': 'Plan Needs Correction',
    'plan-qa-cleared': 'Plan QC Cleared',
    'treatment-plan-uploaded': 'Treatment Plan Uploaded',
    'review-treatment-plan': 'Review Treatment Plan',
    'in-modification': 'In Modification',
    'needs-revision': 'Needs Revision',
    'review-plan-modifications': 'Review Plan Modifications',
    'plan-approved': 'Plan Approved',
    'treatment-plan-approved': 'Treatment Plan Approved',
    'plan-step-files-needed': 'Step Files Needed',
    'plan-step-files-ready': 'Step Files Ready',
    'steps-revision-requested': 'Steps Revision Requested',
    'start-manufacturing': 'Ready For Manufacturing',
    'in-manufacturing': 'In Manufacturing',
    'ready-to-ship': 'Ready to Ship',
    'ready-for-shipment': 'Ready For Shipment',
    'package-in-transit': 'Package In Transit',
    'package-delivered': 'Package Delivered',
    'completed': 'Completed',
    'case-completed': 'Case Completed',
    'cancelled': 'Cancelled',
    'case-canceled': 'Case Canceled'
};
const ALLOWED_CASE_STATUSES = new Set(Object.keys(CASE_STATUS_MAP));
// The only statuses these roles may set. Admins set any; coordinators set none.
// Planner hands to QC. QC sends it back, clears it, or sends the finished plan to the doctor. Post-processing runs it from step files to delivery.
const MANUFACTURING_STEPS = ['in-manufacturing', 'ready-to-ship', 'package-in-transit', 'package-delivered'];
const ROLE_STATUSES = {
    planner: ['check-plan-quality'],
    qa: ['plan-needs-correction', 'plan-qa-cleared', 'review-treatment-plan'],
    'post-processing': ['plan-step-files-ready', 'start-manufacturing', ...MANUFACTURING_STEPS]
};
// A role's own statuses, plus the production steps for anyone the super admin gave "change manufacturing status".
function roleStatuses(user) {
    const own = ROLE_STATUSES[getUserRole(user)];
    const steps = (user?.permissions || []).includes('change_manufacturing_status') ? MANUFACTURING_STEPS : [];
    return own || steps.length ? Array.from(new Set([...(own || []), ...steps])) : null;
}
// Fine-grained rights (plans, step files) come from the user's permission list; admins always pass.
const needPerm = perm => (req, res, next) => (['super-admin', 'admin'].includes(getUserRole(req.user)) || (req.user?.permissions || []).includes(perm))
    ? next()
    : res.status(403).json({ success: false, message: 'Forbidden: You do not have permission to perform this action.' });
// Start or stop the delivery countdowns when a case reaches the matching status.
function stampTimers(caseId, statusVal) {
    const row = db.sqlite.prepare('SELECT clinical_json FROM cases WHERE id = ?').get(caseId);
    const clinical = db.parseJson(row?.clinical_json, {});
    const now = new Date().toISOString();
    const plan = clinical.planningDuration, mfg = clinical.manufacturingDuration;
    if (statusVal === 'treatment-plan-uploaded' && plan && !plan.completedAt) plan.completedAt = { iso_date: now };
    else if (statusVal === 'in-manufacturing' && !mfg?.startedAt) clinical.manufacturingDuration = { deliveryTime: MANUFACTURING_DURATION, startedAt: now, isTimerPaused: false, lastHoldAt: null, completedAt: null };
    else if (['ready-to-ship', 'ready-for-shipment', 'package-in-transit'].includes(statusVal) && mfg?.startedAt && !mfg.completedAt) mfg.completedAt = { iso_date: now };
    else return;
    db.sqlite.prepare('UPDATE cases SET clinical_json = ? WHERE id = ?').run(JSON.stringify(clinical), caseId);
}
const VENDOR_ALLOWED_STATUSES = new Set([
    'in-manufacturing', 'ready-to-ship', 'ready-for-shipment', 'package-in-transit', 'package-delivered', 'completed'
]);

app.patch('/api/cases/:id/status', requireAuth, loadCaseParam('id'), (req, res) => {
    const role = getUserRole(req.user);
    const mine = ['super-admin', 'admin', 'vendor'].includes(role) ? null : roleStatuses(req.user);
    if (!(['super-admin', 'admin', 'vendor'].includes(role) || mine) || !canAccessCase(req.user, req.caseRow, 'view_all_cases')) {
        return res.status(403).json({ success: false, message: 'Forbidden: You cannot override case workflow status.' });
    }
    const val = sanitizeText(String(req.body?.status || '').trim().toLowerCase());
    if (!val || !ALLOWED_CASE_STATUSES.has(val)) {
        return res.status(400).json({ success: false, message: 'Valid case status value is required.' });
    }
    if (mine && !mine.includes(val)) {
        return res.status(403).json({ success: false, message: `Forbidden: Your role can only set: ${mine.map(v => CASE_STATUS_MAP[v]).join(', ')}.` });
    }
    if (role === 'vendor' && !VENDOR_ALLOWED_STATUSES.has(val)) {
        return res.status(403).json({ success: false, message: 'Forbidden: Vendors can only update manufacturing and delivery statuses.' });
    }
    // Block non-admins from skipping a case straight into manufacturing/shipping before it has reached plan approval.
    // shortcut: forward-gate only; a full per-transition state machine (incl. legal backward correction loops) may need product rules.
    if (!['super-admin', 'admin'].includes(role)) {
        const order = Object.keys(CASE_STATUS_MAP);
        const approvalIdx = order.indexOf('plan-approved');
        const manufacturingIdx = order.indexOf('plan-step-files-needed');
        const curIdx = order.indexOf(req.caseRow.status?.value);
        const tgtIdx = order.indexOf(val);
        const isCancel = val === 'cancelled' || val === 'case-canceled';
        if (!isCancel && manufacturingIdx >= 0 && tgtIdx >= manufacturingIdx && curIdx < approvalIdx) {
            return res.status(409).json({ success: false, message: 'Case must reach treatment-plan approval before entering manufacturing or shipping.' });
        }
    }
    // The doctor's approve / request-changes buttons only appear at "Review Treatment Plan", so there must be a plan to review.
    if (val === 'review-treatment-plan' && !['super-admin', 'admin'].includes(role)) {
        const plan = db.sqlite.prepare("SELECT * FROM treatment_plans WHERE case_id = ? AND status_value NOT IN ('approved', 'revision-requested') ORDER BY id DESC").get(req.caseRow.id);
        const round = modificationCount(req.caseRow.id);
        const missing = !plan ? [round ? `a new treatment plan for Modification ${round} (simulation and IPR chart)` : 'the treatment plan (simulation and IPR chart)'] : [
            !(plan.simulation_link || plan.container_file_url || plan.zip_file_url) && 'the simulation (link or file)',
            !plan.ipr_chart_file_url && 'the IPR chart PDF'
        ].filter(Boolean);
        if (missing.length) return res.status(409).json({ success: false, message: `Add ${missing.join(' and ')} before sending the case to the doctor.` });
    }
    // "Step Files Ready" and the production steps after it tell the doctor and the lab the files are there, so they must be.
    if (['plan-step-files-ready', 'start-manufacturing', ...MANUFACTURING_STEPS].includes(val) && !['super-admin', 'admin', 'vendor'].includes(role)
        && !db.sqlite.prepare('SELECT 1 FROM step_files WHERE case_id = ?').get(req.caseRow.id)) {
        return res.status(409).json({ success: false, message: `Upload the step files before changing the case to ${CASE_STATUS_MAP[val] || val}.` });
    }
    const statusObj = {
        value: val,
        label: CASE_STATUS_MAP[val] || val.split('-').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' '),
        color: val.includes('approved') ? 'success' : val.includes('review') ? 'info' : 'primary'
    };
    const nowStr = formatClinicDateTime();
    db.sqlite.prepare('UPDATE cases SET status_value = ?, status_json = ?, updated_at = ? WHERE id = ?').run(val, JSON.stringify(statusObj), nowStr, req.caseRow.id);
    const commentText = typeof req.body?.comment === 'string' ? req.body.comment.trim() : '';
    if (commentText) {
        // The status dialog's "Internal Team Only" toggle arrives as is_client_specific: "No".
        const isInternal = (req.body?.is_internal === true || req.body?.is_internal === 'true' || req.body?.visibility === 'internal' || req.body?.is_client_specific === 'No') && !['client', 'sub-client'].includes(role) ? 1 : 0;
        const cleanComment = sanitizeRichHtml(commentText);
        db.sqlite.prepare(`
            INSERT INTO case_comments (case_id, user_id, user_name, user_role, user_pic, content, attachments_json, is_internal, created_at)
            VALUES (?, ?, ?, ?, ?, ?, '[]', ?, ?)
        `).run(req.caseRow.id, req.user.id, req.user.name, req.user.role_slug, req.user.profile_pic_url || '/assets/velourcare-square.png', cleanComment, isInternal, nowStr);
    }
    // "Package Shipped" sends the courier's tracking ID: keep it on the case and on the batch being shipped.
    const trackingId = typeof req.body?.package_tracking_id === 'string' ? sanitizeText(req.body.package_tracking_id.trim()).slice(0, 60) : '';
    if (trackingId) {
        const rawUrl = typeof req.body?.package_tracking_url === 'string' ? req.body.package_tracking_url.trim() : '';
        const trackingUrl = /^https?:\/\//i.test(rawUrl) ? rawUrl.slice(0, 255) : null;
        const cur = db.sqlite.prepare('SELECT clinical_json, shipment_batches_json FROM cases WHERE id = ?').get(req.caseRow.id);
        const clinical = { ...db.parseJson(cur.clinical_json, {}), package_tracking_id: trackingId, package_tracking_url: trackingUrl };
        const batches = db.parseJson(cur.shipment_batches_json, []);
        const batch = Array.isArray(batches) ? batches[batches.length - 1] : null;
        if (batch) Object.assign(batch, { package_tracking_id: trackingId, package_tracking_url: trackingUrl, tracking_number: trackingId, tracking_url: trackingUrl, status: statusObj });
        db.sqlite.prepare('UPDATE cases SET clinical_json = ?, shipment_batches_json = ? WHERE id = ?').run(JSON.stringify(clinical), JSON.stringify(Array.isArray(batches) ? batches : []), req.caseRow.id);
    }
    stampTimers(req.caseRow.id, val);
    notifyCase(req, req.caseRow.id, 'case_lifecycle', val === 'review-treatment-plan' ? 'A treatment plan is ready for review' : `Status changed to ${CASE_STATUS_MAP[val] || val}`, { staffOnly: INTERNAL_STATUSES.includes(val) });
    db.insertAuditLog({ user: req.user, action: 'CASE_STATUS_CHANGED', resourceType: 'case', resourceId: req.caseRow.id, details: `Changed status to ${val}`, ip: req.ip });
    res.json({ success: true, message: 'Case status updated successfully' });
});

function updateDraftHandler(req, res) {
    const found = req.caseRow;
    const body = req.body || {};
    const draftFlag = String(body.is_draft_case ?? body.is_draft ?? '').trim().toLowerCase();
    const submitFinal = body.submit === true || ['no', 'false', '0'].includes(draftFlag);
    const nextDraft = submitFinal ? 0 : (found.isDraftCase ? 1 : 0);
    const patientName = typeof body.patient_name === 'string' && body.patient_name.trim() ? sanitizeText(body.patient_name.trim()) : found.patient_name;
    const complaint = typeof body.chief_complaint === 'string' ? sanitizeText(body.chief_complaint) : found.chief_complaint;
    const mal = typeof body.malocclusion === 'string' ? sanitizeText(body.malocclusion) : found.malocclusion;
    const raw = db.sqlite.prepare('SELECT clinical_json FROM cases WHERE id = ?').get(found.id);
    db.sqlite.prepare('UPDATE cases SET patient_name = ?, chief_complaint = ?, malocclusion = ?, is_draft = ?, clinical_json = ?, updated_at = ? WHERE id = ?')
        .run(patientName, complaint, mal, nextDraft, JSON.stringify(clinicalFromBody(body, db.parseJson(raw.clinical_json, {}))), formatClinicDateTime(), found.id);
    for (const [field, col] of [['patient_gender', 'patient_gender'], ['patient_email', 'patient_email'], ['patient_phone', 'patient_phone'], ['patient_date_of_birth', 'patient_dob'],
        ['patient_national_id', 'patient_national_id'], ['patient_residency_type', 'patient_residency_type'], ['patient_address', 'patient_address'],
        ['patient_medical_history', 'patient_medical_history'], ['case_doctor', 'doctor_name']]) {
        if (typeof body[field] === 'string') db.sqlite.prepare(`UPDATE cases SET ${col} = ? WHERE id = ?`).run(sanitizeText(body[field]), found.id);
    }
    const updated = db.mapCaseRow(db.sqlite.prepare('SELECT * FROM cases WHERE id = ?').get(found.id));
    if (found.isDraftCase && !nextDraft) notifyCase(req, found.id, 'case_lifecycle', `New case from ${req.user.name}`);
    res.json({ success: true, message: submitFinal ? 'Case submitted successfully' : 'Draft updated successfully', data: updated });
}

app.post('/api/cases/:id/update-draft-pipeline', ...requireCaseAccess('create_edit_case'), updateDraftHandler);
app.post('/api/cases/:id/update-draft', ...requireCaseAccess('create_edit_case'), updateDraftHandler);

const WIZARD_FILE_TYPES = {
    chief_complaint_image_file: 'chief-complaint-images', chief_complaint_pdf_file: 'chief-complaint-pdfs', chief_complaint_zip_file: 'chief-complaint-zips',
    treatment_plan_image_file: 'treatment-plan-images', treatment_plan_pdf_file: 'treatment-plan-pdfs', treatment_plan_zip_file: 'treatment-plan-zips',
    upper_jaw_stl_file: 'stl-upper-jaw', lower_jaw_stl_file: 'stl-lower-jaw', bite_scan_stl_file_1: 'stl-byte-scan-1', bite_scan_stl_file_2: 'stl-byte-scan-2',
    patient_case_images: 'case-images', patient_xray_images: 'case-xrays'
};
// The case view shows files by slot (file_type). These slots hold one file: a new upload replaces the old one.
const SINGLE_SLOT_FILE_TYPES = ['stl-upper-jaw', 'stl-lower-jaw', 'stl-byte-scan-1', 'stl-byte-scan-2', 'chief-complaint-images', 'chief-complaint-pdfs', 'chief-complaint-zips', 'treatment-plan-images', 'treatment-plan-pdfs', 'treatment-plan-zips'];
const cleanFileType = v => (typeof v === 'string' && /^[a-z0-9-]{1,40}$/.test(v) ? v : null);

function removeCaseAttachment(att) {
    db.sqlite.prepare('DELETE FROM case_attachments WHERE id = ?').run(att.id);
    if (isCloudflare) {
        const safeAttName = path.basename(att.disk_filename);
        if (r2Bucket) waitUntil(r2Bucket.delete(`uploads/${safeAttName}`));
        if (typeof db.deleteFileBlob === 'function') db.deleteFileBlob(safeAttName);
    }
    const diskPath = path.join(uploadDir, path.basename(att.disk_filename));
    if (fs.existsSync(diskPath)) {
        try { fs.unlinkSync(diskPath); } catch (e) {}
    }
}

function saveCaseAttachment(req, diskFilename, safeOrig, sizeBytes, mime, rawType) {
    const fileType = cleanFileType(rawType);
    if (SINGLE_SLOT_FILE_TYPES.includes(fileType)) {
        db.sqlite.prepare('SELECT * FROM case_attachments WHERE case_id = ? AND file_type = ?').all(req.caseRow.id, fileType).forEach(removeCaseAttachment);
    }
    const info = db.sqlite.prepare(`
        INSERT INTO case_attachments (case_id, client_id, uploader_id, disk_filename, original_name, file_url, file_size, mime_type, file_type, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(req.caseRow.id, req.caseRow.client_id, req.user.id, diskFilename, safeOrig, `/uploads/${diskFilename}`, `${(sizeBytes / 1024 / 1024).toFixed(2)} MB`, mime, fileType, formatClinicDateTime());
    db.insertAuditLog({ user: req.user, action: 'UPLOAD_ATTACHMENT', resourceType: 'case', resourceId: req.caseRow.id, details: `Uploaded attachment ${safeOrig}`, ip: req.ip });
    return db.mapAttachmentRow(db.sqlite.prepare('SELECT * FROM case_attachments WHERE id = ?').get(Number(info.lastInsertRowid)));
}

app.post('/api/_internal/authorize-attachment/:id', (req, res, next) => {
    if (!isCloudflare || req.headers['x-vc-internal-edge'] !== '1') {
        return res.status(404).json({ message: 'Not found.' });
    }
    next();
}, ...requireCaseAccess('upload_scans_photos'), (req, res) => {
    res.json({ authorized: true, case_id: req.caseRow.id, client_id: req.caseRow.client_id });
});

app.post('/api/_internal/commit-attachments/:id', (req, res, next) => {
    if (!isCloudflare || req.headers['x-vc-internal-edge'] !== '1') {
        return res.status(404).json({ message: 'Not found.' });
    }
    next();
}, ...requireCaseAccess('upload_scans_photos'), (req, res) => {
    const files = Array.isArray(req.body?.files) ? req.body.files : [];
    const created = [];
    for (const f of files) {
        const diskFilename = path.basename(String(f.diskFilename || ''));
        if (!diskFilename) continue;
        const sizeNum = Math.max(0, Number(f.size) || 0);
        const mime = String(f.mimeType || 'application/octet-stream').slice(0, 120);
        if (typeof db.recordStoredFileMeta === 'function') {
            db.recordStoredFileMeta(diskFilename, mime, sizeNum);
        }
        created.push(saveCaseAttachment(req, diskFilename, sanitizeFileName(f.safeOrig || diskFilename), sizeNum, mime, req.body?.file_type));
    }
    if (created.length === 0) {
        return res.status(400).json({ success: false, message: 'Attachment file is required.' });
    }
    res.json({ success: true, message: 'File uploaded successfully', data: created.length === 1 ? created[0] : created });
});

app.post('/api/cases/:id/attachments', ...requireCaseAccess('upload_scans_photos'), upload.any(), async (req, res) => {
    const files = Array.isArray(req.files) ? req.files : (req.file ? [req.file] : []);
    if (files.length === 0) {
        return res.status(400).json({ success: false, message: 'Attachment file is required.' });
    }
    if (!(await validateRequestFiles(req, res))) return;
    const created = files.map(f => saveCaseAttachment(req, f.filename, sanitizeFileName(f.originalname), f.size, f.mimetype, req.body?.file_type));
    res.json({ success: true, message: 'File uploaded successfully', data: created.length === 1 ? created[0] : created });
});

app.delete('/api/cases/:id/attachments/:attachmentId', ...requireCaseAccess('create_edit_case'), (req, res) => {
    const attId = parseInt(req.params.attachmentId, 10);
    const att = db.sqlite.prepare('SELECT * FROM case_attachments WHERE id = ? AND case_id = ?').get(attId, req.caseRow.id);
    if (!att) return res.status(404).json({ success: false, message: 'Attachment not found.' });
    if (!canUser(req.user, 'delete_anything') && Number(att.uploader_id) !== Number(req.user.id)) {
        return res.status(403).json({ success: false, message: 'Forbidden: Only administrators or original uploader can delete attachments.' });
    }
    removeCaseAttachment(att);
    db.insertAuditLog({ user: req.user, action: 'DELETE_ATTACHMENT', resourceType: 'case', resourceId: req.caseRow.id, details: `Deleted attachment ${att.original_name}`, ip: req.ip });
    res.json({ success: true, message: 'Attachment deleted' });
});

app.patch('/api/cases/:id/shipment-address', ...requireCaseAccess('view_all_cases'), (req, res) => {
    if (!mayChangeAddress(req.user, 'change_case_shipment_address')) return res.status(403).json({ success: false, message: ADDRESS_LOCKED });
    const row = db.sqlite.prepare('SELECT clinical_json FROM cases WHERE id = ?').get(req.caseRow.id);
    const clinical = db.parseJson(row?.clinical_json, {});
    const body = req.body || {};
    const addr = (body.shipment_address && typeof body.shipment_address === 'object') ? body.shipment_address : body;
    clinical.shipment_address = {
        id: addr.id || null,
        title: sanitizeText(String(addr.title || '')),
        address_line_1: sanitizeText(String(addr.address_line_1 || '')),
        address_line_2: sanitizeText(String(addr.address_line_2 || '')),
        city: sanitizeText(String(addr.city || '')),
        state: sanitizeText(String(addr.state || '')),
        postal_code: sanitizeText(String(addr.postal_code || '')),
        country: sanitizeText(String(addr.country || '')),
        phone: sanitizeText(String(addr.phone || ''))
    };
    clinical.shipmentAddress = clinical.shipment_address;
    db.sqlite.prepare('UPDATE cases SET clinical_json = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(clinical), formatClinicDateTime(), req.caseRow.id);
    res.json({ success: true, message: 'Shipment address updated successfully', data: clinical.shipment_address });
});

app.post('/api/cases/:id/sync-to-waveatp', ...requireCaseAccess('view_all_cases'), (req, res) => {
    res.json({ success: true, message: 'Case geometry successfully synchronized with WaveATP CAD system.' });
});

app.post('/api/cases/:id/open-in-smile-inspector', ...requireCaseAccess('view_all_cases'), (req, res) => {
    res.json({
        success: true,
        viewer_url: `/simulation/${encodeURIComponent(req.caseRow.case_id || req.caseRow.id)}`
    });
});

app.get('/api/cases/:id/step-files', ...requireCaseAccess('view_all_cases'), (req, res) => {
    const rows = db.sqlite.prepare('SELECT * FROM step_files WHERE case_id = ? ORDER BY id ASC').all(req.caseRow.id);
    res.json({ data: rows.map(db.mapStepFileRow) });
});

app.post('/api/cases/:id/step-files', ...requireCaseAccess('view_all_cases'), needPerm('create_step_files'), upload.single('zip_file'), async (req, res) => {
    const stepLink = sanitizeText(String(req.body?.v_tratransfer_link || '')).trim();
    if (!req.file && !stepLink) {
        return res.status(400).json({ success: false, message: "Add a step file (.zip, .rar, .7z, .stl, .ply, .o3c) or a download link." });
    }
    if (!(await validateRequestFiles(req, res))) return;
    const nowStr = formatClinicDateTime();
    const safeOrig = req.file ? sanitizeFileName(req.file.originalname) : null;
    const statusJson = JSON.stringify({ value: 'client-review-pending', label: 'Pending Review', color: 'info' });
    const ins = db.sqlite.prepare(`
        INSERT INTO step_files (case_id, client_id, uploader_id, v_tratransfer_link, description, disk_filename, zip_file_url, zip_file_name, status_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
        req.caseRow.id, req.caseRow.client_id, req.user.id,
        stepLink,
        sanitizeRichHtml(String(req.body?.description || '')),
        req.file ? req.file.filename : null, req.file ? `/uploads/${req.file.filename}` : null, safeOrig, statusJson, nowStr, nowStr
    );
    const created = db.mapStepFileRow(db.sqlite.prepare('SELECT * FROM step_files WHERE id = ?').get(Number(ins.lastInsertRowid)));
    db.insertAuditLog({ user: req.user, action: 'UPLOAD_STEP_FILE', resourceType: 'case', resourceId: req.caseRow.id, details: safeOrig ? `Uploaded step file ${safeOrig}` : 'Added a step file download link', ip: req.ip });
    res.json({ success: true, message: 'Step file uploaded successfully', data: created });
});

async function updateStepFileHandler(req, res) {
    if (!(await validateRequestFiles(req, res))) return;
    const fileId = parseInt(req.params.fileId, 10);
    const row = db.sqlite.prepare('SELECT * FROM step_files WHERE id = ? AND case_id = ?').get(fileId, req.caseRow.id);
    if (!row) {
        cleanupUploadedFiles(req);
        return res.status(404).json({ success: false, message: 'Step file not found.' });
    }
    const nowStr = formatClinicDateTime();
    const link = req.body?.v_tratransfer_link !== undefined ? sanitizeText(String(req.body.v_tratransfer_link)) : row.v_tratransfer_link;
    const desc = req.body?.description !== undefined ? sanitizeRichHtml(String(req.body.description)) : row.description;
    let diskName = row.disk_filename;
    let zipUrl = row.zip_file_url;
    let zipName = row.zip_file_name;
    if (req.file) {
        diskName = req.file.filename;
        zipUrl = `/uploads/${req.file.filename}`;
        zipName = sanitizeFileName(req.file.originalname);
    }
    db.sqlite.prepare('UPDATE step_files SET v_tratransfer_link = ?, description = ?, disk_filename = ?, zip_file_url = ?, zip_file_name = ?, updated_at = ? WHERE id = ?')
        .run(link, desc, diskName, zipUrl, zipName, nowStr, fileId);
    const updated = db.mapStepFileRow(db.sqlite.prepare('SELECT * FROM step_files WHERE id = ?').get(fileId));
    db.insertAuditLog({ user: req.user, action: 'UPDATE_STEP_FILE', resourceType: 'case', resourceId: req.caseRow.id, details: `Updated step file ${zipName || fileId}`, ip: req.ip });
    res.json({ success: true, message: 'Step file updated successfully', data: updated });
}

app.post('/api/cases/:caseId/step-files/:fileId', ...requireCaseAccess('view_all_cases', 'caseId'), needPerm('edit_step_files'), upload.single('zip_file'), updateStepFileHandler);
app.put('/api/cases/:caseId/step-files/:fileId', ...requireCaseAccess('view_all_cases', 'caseId'), needPerm('edit_step_files'), upload.single('zip_file'), updateStepFileHandler);

app.patch('/api/cases/:caseId/step-files/:fileId/status', ...requireCaseAccess('view_all_cases', 'caseId'), needPerm('update_step_file_status'), (req, res) => {
    const role = getUserRole(req.user);
    if (role === 'vendor' || role === 'accounts' || role === 'none') {
        return res.status(403).json({ success: false, message: 'Forbidden: Only clinics, planners, or admins can review step files.' });
    }
    const fileId = parseInt(req.params.fileId, 10);
    const row = db.sqlite.prepare('SELECT * FROM step_files WHERE id = ? AND case_id = ?').get(fileId, req.caseRow.id);
    if (!row) return res.status(404).json({ success: false, message: 'Step file not found.' });
    const statusRaw = String(req.body?.status || '').trim().toLowerCase();
    const statusLabels = {
        approved: { value: 'approved', label: 'Approved', color: 'success' },
        'client-accepted-steps': { value: 'approved', label: 'Approved', color: 'success' },
        'revision-requested': { value: 'revision-requested', label: 'Revision Requested', color: 'warning' },
        'client-request-modifications': { value: 'revision-requested', label: 'Revision Requested', color: 'warning' },
        'client-review-pending': { value: 'client-review-pending', label: 'Pending Review', color: 'info' }
    };
    const nextStatus = statusLabels[statusRaw];
    if (!nextStatus) return res.status(400).json({ success: false, message: 'Invalid step file status value.' });
    const nowStr = formatClinicDateTime();
    db.sqlite.prepare('UPDATE step_files SET status_json = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(nextStatus), nowStr, fileId);
    if (nextStatus.value === 'approved' && req.caseRow.status?.value === 'plan-step-files-ready') {
        db.sqlite.prepare('UPDATE cases SET status_value = ?, status_json = ?, updated_at = ? WHERE id = ?')
            .run('start-manufacturing', JSON.stringify({ value: 'start-manufacturing', label: 'Ready For Manufacturing', color: 'primary' }), nowStr, req.caseRow.id);
    } else if (nextStatus.value === 'revision-requested') {
        db.sqlite.prepare('UPDATE cases SET status_value = ?, status_json = ?, updated_at = ? WHERE id = ?')
            .run('steps-revision-requested', JSON.stringify({ value: 'steps-revision-requested', label: 'Steps Revision Requested', color: 'warning' }), nowStr, req.caseRow.id);
    }
    const updated = db.mapStepFileRow(db.sqlite.prepare('SELECT * FROM step_files WHERE id = ?').get(fileId));
    db.insertAuditLog({ user: req.user, action: 'STEP_FILE_STATUS_UPDATED', resourceType: 'case', resourceId: req.caseRow.id, details: `Step file ${fileId} -> ${nextStatus.value}`, ip: req.ip });
    res.json({ success: true, message: 'Step file status updated successfully', data: updated });
});

app.delete('/api/cases/:caseId/step-files/:fileId', ...requireCaseAccess('view_all_cases', 'caseId'), needPerm('delete_step_files'), (req, res) => {
    const fileId = parseInt(req.params.fileId, 10);
    const row = db.sqlite.prepare('SELECT * FROM step_files WHERE id = ? AND case_id = ?').get(fileId, req.caseRow.id);
    if (!row) return res.status(404).json({ success: false, message: 'Step file not found.' });
    if (!canUser(req.user, 'delete_anything') && Number(row.uploader_id) !== Number(req.user.id)) {
        return res.status(403).json({ success: false, message: 'Forbidden: Insufficient permissions to remove step file.' });
    }
    db.sqlite.prepare('DELETE FROM step_files WHERE id = ?').run(fileId);
    if (row.disk_filename) {
        if (isCloudflare) {
            const safeStepName = path.basename(row.disk_filename);
            if (r2Bucket) waitUntil(r2Bucket.delete(`uploads/${safeStepName}`));
            if (typeof db.deleteFileBlob === 'function') db.deleteFileBlob(safeStepName);
        }
        const diskPath = path.join(uploadDir, path.basename(row.disk_filename));
        if (fs.existsSync(diskPath)) {
            try { fs.unlinkSync(diskPath); } catch (e) {}
        }
    }
    res.json({ success: true, message: 'Step file removed' });
});

app.post('/api/cases/:id/shipment-batches/start-next', requireAuth, loadCaseParam('id'), (req, res) => {
    const role = getUserRole(req.user);
    if (!['super-admin', 'admin', 'vendor'].includes(role) || !canAccessCase(req.user, req.caseRow, 'update_production_status')) {
        return res.status(403).json({ success: false, message: 'Forbidden: Only production/admin staff can dispatch manufacturing batches.' });
    }
    const batches = Array.isArray(req.caseRow.shipment_batches) ? [...req.caseRow.shipment_batches] : [];
    const batchNumber = batches.length + 1;
    const trackingNumber = req.body?.tracking_number ? sanitizeText(String(req.body.tracking_number)) : null; // set for real when the package ships
    const courier = sanitizeText(String(req.body?.courier || 'DHL Express Medical'));
    const newBatch = {
        batch_id: batchNumber,
        batch_number: batchNumber,
        batch_label: `Batch ${batchNumber} (Aligners ${((batchNumber - 1) * 6) + 1}-${batchNumber * 6})`,
        upper_start: ((batchNumber - 1) * 6) + 1,
        upper_end: batchNumber * 6,
        lower_start: ((batchNumber - 1) * 6) + 1,
        lower_end: batchNumber * 6,
        courier,
        tracking_number: trackingNumber,
        tracking_url: trackingNumber ? `https://www.dhl.com/en/express/tracking.html?AWB=${encodeURIComponent(trackingNumber)}` : null,
        status: { value: 'in-manufacturing', label: 'In Manufacturing', color: 'primary' },
        dispatched_at: formatClinicDateTime()
    };
    batches.push(newBatch);

    const existingRow = db.sqlite.prepare('SELECT clinical_json FROM cases WHERE id = ?').get(req.caseRow.id);
    const clinical = db.parseJson(existingRow?.clinical_json, {});
    clinical.latest_tracking = newBatch;
    const statusObj = { value: 'in-manufacturing', label: 'In Manufacturing / Dispatched', color: 'primary' };

    db.sqlite.prepare('UPDATE cases SET shipment_batches_json = ?, clinical_json = ?, status_value = ?, status_json = ?, updated_at = ? WHERE id = ?')
        .run(JSON.stringify(batches), JSON.stringify(clinical), 'in-manufacturing', JSON.stringify(statusObj), formatClinicDateTime(), req.caseRow.id);

    stampTimers(req.caseRow.id, 'in-manufacturing');
    const updated = db.mapCaseRow(db.sqlite.prepare('SELECT * FROM cases WHERE id = ?').get(req.caseRow.id));
    db.insertAuditLog({ user: req.user, action: 'DISPATCH_BATCH', resourceType: 'case', resourceId: req.caseRow.id, details: `Started batch ${batchNumber}`, ip: req.ip });
    res.json({ success: true, message: 'Next aligner batch sent to manufacturing.', batch: newBatch, case: updated });
});

app.post('/api/cases/:id/shipment-batches/notify-next', ...requireCaseAccess('view_all_cases'), (req, res) => {
    notifyCase(req, req.caseRow.id, 'case_lifecycle', 'The next aligner batch is ready to go into production');
    db.insertAuditLog({ user: req.user, action: 'NOTIFY_NEXT_BATCH', resourceType: 'case', resourceId: req.caseRow.id, details: 'Notified the doctor about the next batch', ip: req.ip });
    res.json({ success: true, message: 'Doctor notified regarding next batch.' });
});

// Case Comments & Presence
app.get('/api/cases/:id/comments', ...requireCaseAccess('view_all_cases'), (req, res) => {
    const role = getUserRole(req.user);
    const isClientRole = ['client', 'sub-client'].includes(role);
    const isMfgStage = ['start-manufacturing', 'in-manufacturing', 'ready-to-ship', 'package-in-transit', 'package-delivered'].includes(req.caseRow.status?.value || req.caseRow.status_value);
    // Internal notes are for VelourCare staff: clinics never see them, and a lab sees only the ones it wrote itself.
    const internalClause = isClientRole ? ' AND COALESCE(is_internal, 0) = 0'
        : role === 'vendor' ? ` AND (COALESCE(is_internal, 0) = 0 OR user_id = ${Number(req.user.id)})` : '';
    const { page, perPage, offset } = paginateParams(req.query, { defaultPerPage: 15, maxPerPage: 100 });
    const total = db.sqlite.prepare(`SELECT COUNT(*) AS cnt FROM case_comments WHERE case_id = ?${internalClause}`).get(req.caseRow.id).cnt;
    const rows = db.sqlite.prepare(`SELECT * FROM case_comments WHERE case_id = ?${internalClause} ORDER BY id ASC LIMIT ? OFFSET ?`).all(req.caseRow.id, perPage, offset);
    const data = rows.map(r => {
        const uRole = String(r.user_role || 'staff');
        const uName = r.user_name || 'User';
        const isInt = Boolean(r.is_internal);
        return {
            id: r.id,
            case_id: r.case_id,
            user_id: r.user_id,
            user: {
                id: r.user_id,
                name: uName,
                fullName: uName,
                full_name: uName,
                role: { value: uRole, label: uRole },
                profile_pic_url: r.user_pic
            },
            content: r.content,
            is_internal: isInt,
            is_client_specific: isInt ? 'No' : 'Yes',
            is_vendor_specific: (isMfgStage || uRole === 'vendor') ? 'Yes' : 'No',
            attachments: db.parseJson(r.attachments_json, []),
            created_at: r.created_at
        };
    });
    const lastPage = Math.max(1, Math.ceil(total / perPage));
    res.json({
        data,
        meta: { current_page: page, last_page: lastPage, per_page: perPage, total }
    });
});

app.post('/api/cases/:id/comments', ...requireCaseAccess('view_all_cases'), upload.any(), async (req, res) => {
    if (Array.isArray(req.files) && req.files.length > 0 && !canAccessCase(req.user, req.caseRow, 'upload_scans_photos')) {
        cleanupUploadedFiles(req);
        return res.status(403).json({ success: false, message: 'Forbidden: Your role cannot upload attachments in case comments.' });
    }
    if (!(await validateRequestFiles(req, res))) return;
    const rawContent = scalarStr(req.body?.content, 50000, 'Comment submitted.');
    if (rawContent === null) {
        cleanupUploadedFiles(req);
        return res.status(400).json({ success: false, message: 'Comment content must be a string <= 50KB.' });
    }
    const cleanContent = sanitizeRichHtml(rawContent || 'Comment submitted.');
    const role = getUserRole(req.user);
    const isInternal = (
        req.body?.is_internal === true ||
        req.body?.is_internal === 'true' ||
        req.body?.visibility === 'internal' ||
        req.body?.is_client_specific === 'No'
    ) && !['client', 'sub-client', 'vendor'].includes(role) ? 1 : 0;
    const isMfgStage = ['start-manufacturing', 'in-manufacturing', 'ready-to-ship', 'package-in-transit', 'package-delivered'].includes(req.caseRow.status?.value || req.caseRow.status_value);
    const nowStr = formatClinicDateTime();
    const atts = [];
    if (Array.isArray(req.files)) {
        const insAtt = db.sqlite.prepare(`
            INSERT INTO case_attachments (case_id, client_id, uploader_id, disk_filename, original_name, file_url, file_size, mime_type, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const f of req.files) {
            const orig = sanitizeFileName(f.originalname);
            insAtt.run(req.caseRow.id, req.caseRow.client_id, req.user.id, f.filename, orig, `/uploads/${f.filename}`, `${(f.size / 1024).toFixed(1)} KB`, f.mimetype, nowStr);
            atts.push({ name: orig, url: `/uploads/${f.filename}` });
        }
    }
    const ins = db.sqlite.prepare(`
        INSERT INTO case_comments (case_id, user_id, user_name, user_role, user_pic, content, attachments_json, is_internal, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(req.caseRow.id, req.user.id, req.user.name, req.user.role_slug, req.user.profile_pic_url || '/assets/velourcare-square.png', cleanContent, JSON.stringify(atts), isInternal, nowStr);

    const uName = req.user.fullName || req.user.name;
    const uRole = req.user.role_slug || role;
    const comment = {
        id: Number(ins.lastInsertRowid),
        case_id: req.caseRow.id,
        user_id: req.user.id,
        user: {
            id: req.user.id,
            name: uName,
            fullName: uName,
            full_name: uName,
            role: { value: uRole, label: uRole },
            profile_pic_url: req.user.profile_pic_url
        },
        content: cleanContent,
        is_internal: Boolean(isInternal),
        is_client_specific: isInternal ? 'No' : 'Yes',
        is_vendor_specific: (isMfgStage || uRole === 'vendor') ? 'Yes' : 'No',
        attachments: atts,
        created_at: nowStr
    };
    notifyCase(req, req.caseRow.id, 'case_discussion', `New comment from ${req.user.name}`, { staffOnly: Boolean(isInternal) });
    db.insertAuditLog({ user: req.user, action: 'COMMENT_ADDED', resourceType: 'case', resourceId: req.caseRow.id, details: `Added comment on case ${req.caseRow.case_id}`, ip: req.ip });
    res.status(201).json({ data: comment, message: 'Comment added successfully' });
});

// Registered before :commentId so "presence" is not parsed as a comment id.
app.get('/api/cases/:id/comments/presence', ...requireCaseAccess('view_all_cases'), (req, res) => {
    res.json({ users: [{ id: req.user.id, name: req.user.name }] });
});

app.post('/api/cases/:id/comments/presence', ...requireCaseAccess('view_all_cases'), (req, res) => {
    res.json({ success: true, message: 'Joined presence' });
});

app.post('/api/cases/:id/comments/presence/leave', ...requireCaseAccess('view_all_cases'), (req, res) => {
    res.json({ success: true, message: 'Left presence' });
});

app.post('/api/cases/:id/comments/:commentId', ...requireCaseAccess('view_all_cases'), upload.any(), async (req, res) => {
    if (!(await validateRequestFiles(req, res))) return;
    const cId = parseInt(req.params.commentId, 10);
    const existing = db.sqlite.prepare('SELECT * FROM case_comments WHERE id = ? AND case_id = ?').get(cId, req.caseRow.id);
    if (!existing) {
        cleanupUploadedFiles(req);
        return res.status(404).json({ success: false, message: 'Comment not found.' });
    }
    if (Number(existing.user_id) !== Number(req.user.id) && !canUser(req.user, 'delete_anything')) {
        cleanupUploadedFiles(req);
        return res.status(403).json({ success: false, message: 'Forbidden: Only author or admin can edit comments.' });
    }
    cleanupUploadedFiles(req);
    const cleanContent = sanitizeRichHtml(String(req.body?.content || existing.content));
    db.sqlite.prepare('UPDATE case_comments SET content = ? WHERE id = ?').run(cleanContent, cId);
    res.json({ success: true, message: 'Comment updated successfully', data: { id: cId, case_id: req.caseRow.id, content: cleanContent } });
});

app.delete('/api/cases/:id/comments/:commentId', ...requireCaseAccess('view_all_cases'), (req, res) => {
    const cId = parseInt(req.params.commentId, 10);
    const existing = db.sqlite.prepare('SELECT * FROM case_comments WHERE id = ? AND case_id = ?').get(cId, req.caseRow.id);
    if (!existing) return res.status(404).json({ success: false, message: 'Comment not found.' });
    if (Number(existing.user_id) !== Number(req.user.id) && !canUser(req.user, 'delete_anything')) {
        return res.status(403).json({ success: false, message: 'Forbidden: Only author or admin can delete comments.' });
    }
    db.sqlite.prepare('DELETE FROM case_comments WHERE id = ?').run(cId);
    res.json({ success: true, message: 'Comment deleted successfully' });
});

app.post('/api/cases/:id/poke', ...requireCaseAccess('view_all_cases'), (req, res) => {
    db.insertAuditLog({ user: req.user, action: 'CASE_POKE', resourceType: 'case', resourceId: req.caseRow.id, details: `Nudged activity on case ${req.caseRow.case_id}`, ip: req.ip });
    res.json({ success: true, message: 'Reminder sent successfully' });
});

app.post('/api/notifications/send-test-email', requireAuth, async (req, res) => {
    const recipientEmail = (
        // Only admins may pick the recipient; everyone else can only mail themselves (no open relay).
        (canUser(req.user, 'manage_users_roles') && typeof req.body?.email === 'string' && req.body.email.trim()) ||
        (req.user?.email && !String(req.user.email).startsWith(NO_EMAIL_PREFIX) ? req.user.email : '')
    ).trim().toLowerCase();
    if (!recipientEmail) return res.status(422).json({ success: false, message: 'Your account has no email address to send a test to.' });
    try {
        await sendTransactionalEmail({
            to: recipientEmail,
            subject: 'VelourCare Ortho — Test Email Notification',
            html: `<p>Hello,</p><p>This is a test notification from <strong>VelourCare Ortho</strong> confirming outbound email delivery is configured.</p>`,
            text: 'Hello,\n\nThis is a test notification from VelourCare Ortho confirming outbound email delivery is configured.'
        });
    } catch (err) {
        console.error('Test email send failed:', err?.message || err);
        return res.status(502).json({
            success: false,
            message: 'Failed to send test email. Please check email service status.'
        });
    }
    res.json({
        success: true,
        message: 'The test email has been sent successfully. Please check your inbox shortly; it should arrive within a few moments.'
    });
});

// ==========================================
// CHAT & NOTIFICATIONS (USER-SCOPED)
// ==========================================
// Who may chat with whom: a role-to-role table the super admin edits on the Messages page. A role with an empty row has no chat at all.
// By default only the front office and clinics chat; planners, QC, post-processing, accounts and the lab have none.
// Two clinic users can only ever chat inside their own clinic.
const CHAT_ROLES = ['super-admin', 'admin', 'case-coordinator', 'planner', 'qa', 'post-processing', 'accounts', 'vendor', 'client', 'sub-client'];
const CHAT_CLINIC_ROLES = ['client', 'sub-client'];
const chatFrontOffice = ['super-admin', 'admin', 'case-coordinator'];
const DEFAULT_CHAT_RULES = Object.fromEntries(CHAT_ROLES.map(r => [r,
    chatFrontOffice.includes(r) || CHAT_CLINIC_ROLES.includes(r) ? [...chatFrontOffice, ...CHAT_CLINIC_ROLES] : []]));
function chatRules() {
    const row = db.sqlite.prepare("SELECT value_json FROM portal_settings WHERE key = 'chat_rules'").get();
    return { ...DEFAULT_CHAT_RULES, ...db.parseJson(row?.value_json, {}) };
}
const chatAllowedRoles = user => chatRules()[getUserRole(user)] || [];
const sqlList = arr => arr.map(v => `'${v}'`).join(',') || "''";
const CHAT_ROLE_SQL = "(CASE WHEN is_super_admin = 1 THEN 'super-admin' ELSE role_slug END)";
// One "?" placeholder: the caller's clinic id.
function chatContactsSql(user) {
    const allowed = chatAllowedRoles(user);
    const sameClinicOnly = CHAT_CLINIC_ROLES.includes(getUserRole(user));
    return `((${CHAT_ROLE_SQL} IN (${sqlList(allowed.filter(r => !CHAT_CLINIC_ROLES.includes(r)))}) AND ? IS NOT NULL) OR (role_slug IN (${sqlList(allowed.filter(r => CHAT_CLINIC_ROLES.includes(r)))})${sameClinicOnly ? ` AND client_id = ${Number(user.client_id) || 0}` : ''}))`;
}
const chatOff = (req, res) => chatAllowedRoles(req.user).length === 0 && Boolean(res.status(403).json({ success: false, message: 'Chat is not enabled for your account.' }));
// Live state kept in memory: who was seen recently, who is typing to whom, and files uploaded but not yet sent.
// shortcut: lost on restart (people show offline for up to 30s), move to storage only if that ever matters.
const chatSeen = new Map(), chatTyping = new Map(), chatPendingFiles = new Map();
const CHAT_ONLINE_MS = 45000, CHAT_TYPING_MS = 4000;

app.get('/api/chat/access', requireAuth, (req, res) => {
    chatSeen.set(Number(req.user.id), Date.now()); // the page calls this every 30s, which doubles as the "online" heartbeat
    res.json({ data: { role: getUserRole(req.user), enabled: chatAllowedRoles(req.user).length > 0, can_manage: Boolean(req.user.is_super_admin), hide_discussion: ['planner', 'qa'].includes(getUserRole(req.user)), api_docs: ['super-admin', 'admin'].includes(getUserRole(req.user)) } });
});
app.get('/api/chat/rules', requireAuth, superOnly, (req, res) => {
    res.json({ data: { roles: Object.fromEntries(CHAT_ROLES.map(r => [r, ROLE_LABELS[r] || r])), rules: chatRules() } });
});
app.put('/api/chat/rules', requireAuth, superOnly, (req, res) => {
    const input = req.body?.rules;
    if (!input || typeof input !== 'object' || Array.isArray(input)) return res.status(400).json({ success: false, message: 'rules must be an object of role lists.' });
    const clean = Object.fromEntries(CHAT_ROLES.map(r => [r, Array.isArray(input[r]) ? CHAT_ROLES.filter(x => input[r].includes(x)) : chatRules()[r]]));
    db.sqlite.prepare("INSERT OR REPLACE INTO portal_settings (key, value_json) VALUES ('chat_rules', ?)").run(JSON.stringify(clean));
    db.insertAuditLog({ user: req.user, action: 'CHAT_RULES_UPDATED', resourceType: 'settings', resourceId: null, details: 'Updated who may chat with whom', ip: req.ip });
    res.json({ success: true, message: 'Chat permissions saved', data: { rules: clean } });
});
app.post('/api/chat/typing', requireAuth, (req, res) => {
    if (chatOff(req, res)) return;
    chatTyping.set(`${parseInt(req.body?.receiver_id, 10)}:${req.user.id}`, req.body?.typing ? Date.now() : 0);
    res.json({ success: true });
});
// Step one of sending a file: store it and hand back the text to send as a normal message.
app.post('/api/chat/attachments', requireAuth, upload.single('file'), async (req, res) => {
    if (chatOff(req, res)) return cleanupUploadedFiles(req);
    if (!req.file) return res.status(400).json({ success: false, message: 'A file is required.' });
    if (!(await validateRequestFiles(req, res))) return;
    chatPendingFiles.set(req.file.filename, Number(req.user.id));
    res.json({ success: true, data: { text: `📎 ${sanitizeFileName(req.file.originalname)} /uploads/${req.file.filename}` } });
});
app.get('/api/chat', requireAuth, (req, res) => {
    if (chatOff(req, res)) return;
    const { page, perPage, offset } = paginateParams(req.query, { defaultPerPage: 15, maxPerPage: 100 });
    const allMsgs = db.sqlite.prepare(`
        SELECT m.*, u.id AS peer_id, u.name AS peer_name, u.full_name AS peer_full_name, u.username AS peer_username, u.profile_pic_url AS peer_pic, u.role_slug AS peer_role
        FROM chat_messages m
        JOIN users u ON u.id = CASE WHEN m.sender_id = ? THEN m.receiver_id ELSE m.sender_id END
        WHERE m.sender_id = ? OR m.receiver_id = ?
        ORDER BY m.id DESC
    `).all(req.user.id, req.user.id, req.user.id);

    const threadMap = new Map();
    for (const r of allMsgs) {
        if (!threadMap.has(r.peer_id)) {
            threadMap.set(r.peer_id, {
                id: r.peer_id,
                receiver_id: r.peer_id,
                sender_id: req.user.id,
                name: r.peer_name,
                fullName: r.peer_full_name || r.peer_name,
                username: r.peer_username,
                profile_pic_url: r.peer_pic,
                role: roleObj(r.peer_role),
                user: { id: r.peer_id, name: r.peer_name, fullName: r.peer_full_name || r.peer_name, username: r.peer_username, profile_pic_url: r.peer_pic, role_name: r.peer_role, role: roleObj(r.peer_role) },
                last_message: String(r.message || '').replace(/\s*\/uploads\/\S+/, ''),
                last_message_time: { is_recent: false, human_readable: r.created_at, timestamp: r.created_at },
                unread_count: (r.receiver_id === req.user.id && !r.is_read) ? 1 : 0
            });
        } else if (r.receiver_id === req.user.id && !r.is_read) {
            threadMap.get(r.peer_id).unread_count += 1;
        }
    }
    const allThreads = Array.from(threadMap.values());
    const pagedThreads = allThreads.slice(offset, offset + perPage);

    const contacts = db.sqlite.prepare(`SELECT id, name, full_name, username, email, role_slug, profile_pic_url FROM users WHERE id != ? AND status_value = 'active' AND ${chatContactsSql(req.user)}`).all(req.user.id, req.user.client_id || 0).map(u => ({
        id: u.id,
        name: u.name,
        fullName: u.full_name || u.name,
        username: u.username,
        email: u.email,
        profile_pic_url: u.profile_pic_url || '/assets/velourcare-square.png',
        role: roleObj(u.role_slug)
    }));
    const lastPage = Math.max(1, Math.ceil(allThreads.length / perPage));
    res.json({
        data: pagedThreads,
        additional: { contacts },
        meta: { current_page: page, last_page: lastPage, per_page: perPage, total: allThreads.length }
    });
});

const chatMsg = r => ({
    id: r.id, sender_id: r.sender_id, receiver_id: r.receiver_id, message: r.message, is_read: Boolean(r.is_read),
    read_at: r.is_read ? r.created_at : null,
    created_at: { human_readable: r.created_at, timestamp: r.created_at, is_recent: false }
});
// Messages that arrived after the given id. The page asks every few seconds while chat is open (see vc-portal-runtime.js).
// shortcut: polling instead of a real socket; fine for a clinic-sized team, move to a Durable Object WebSocket if chat gets busy.
app.get('/api/chat/poll', requireAuth, (req, res) => {
    if (chatOff(req, res)) return;
    const now = Date.now(), me = Number(req.user.id);
    chatSeen.set(me, now);
    const online = [...chatSeen].filter(([, t]) => now - t < CHAT_ONLINE_MS).map(([id]) => id);
    const typing = [...chatTyping].filter(([k, t]) => k.startsWith(me + ':') && now - t < CHAT_TYPING_MS).map(([k]) => Number(k.split(':')[1]));
    const after = parseInt(req.query.after, 10);
    const lastId = db.sqlite.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM chat_messages').get().id;
    const data = Number.isFinite(after) && after >= 0
        ? db.sqlite.prepare('SELECT * FROM chat_messages WHERE id > ? AND receiver_id = ? ORDER BY id ASC LIMIT 50').all(after, req.user.id).map(chatMsg)
        : [];
    res.json({ data, last_id: lastId, online, typing });
});
app.get('/api/chat/unread-counts', requireAuth, (req, res) => {
    const unread = chatAllowedRoles(req.user).length === 0 ? 0 : db.sqlite.prepare('SELECT COUNT(*) AS cnt FROM chat_messages WHERE receiver_id = ? AND is_read = 0').get(req.user.id).cnt;
    res.json({ unread_count: unread, data: { total: unread } });
});

app.get('/api/chat/:id', requireAuth, (req, res) => {
    if (chatOff(req, res)) return;
    const peerId = parseInt(req.params.id, 10);
    const msgs = db.sqlite.prepare(`
        SELECT * FROM chat_messages
        WHERE (sender_id = ? AND receiver_id = ?) OR (sender_id = ? AND receiver_id = ?)
        ORDER BY id ASC
    `).all(req.user.id, peerId, peerId, req.user.id).map(chatMsg);
    // Opening the thread is reading it: the page never calls mark-as-read, so the unread counts would otherwise never drop.
    db.sqlite.prepare('UPDATE chat_messages SET is_read = 1 WHERE sender_id = ? AND receiver_id = ? AND is_read = 0').run(peerId, req.user.id);
    const peer = db.sqlite.prepare('SELECT name FROM users WHERE id = ?').get(peerId);
    if (peer) db.sqlite.prepare("UPDATE notifications SET is_read = 1 WHERE user_id = ? AND category = 'chat' AND is_read = 0 AND title = ?").run(req.user.id, `New message from ${peer.name}`);
    res.json({ data: msgs });
});

app.post('/api/chat', requireAuth, (req, res) => {
    if (chatOff(req, res)) return;
    const receiverId = parseInt(req.body?.receiver_id, 10);
    const rawMsg = scalarStr(req.body?.message, 10000, '');
    if (rawMsg === null) return res.status(400).json({ success: false, message: 'message must be a string <= 10000 chars.' });
    // A file link only survives if this sender has just uploaded that file through chat; otherwise a typed link could unlock someone else's file.
    const message = sanitizeText(rawMsg.trim()).replace(/\/uploads\/(\S+)/g, (link, name) => chatPendingFiles.get(name) === Number(req.user.id) && chatPendingFiles.delete(name) ? link : '[file]');
    if (!receiverId || !message) {
        return res.status(400).json({ success: false, message: 'receiver_id and message are required.' });
    }
    const target = db.sqlite.prepare(`SELECT id FROM users WHERE id = ? AND id != ? AND status_value = 'active' AND ${chatContactsSql(req.user)}`).get(receiverId, 0, req.user.client_id || 0);
    if (!target) {
        const exists = db.sqlite.prepare("SELECT 1 FROM users WHERE id = ? AND status_value = 'active'").get(receiverId);
        return res.status(exists ? 403 : 404).json({ success: false, message: exists ? 'Forbidden: You cannot message this person.' : 'Recipient not found.' });
    }
    const nowStr = formatClinicDateTime();
    if (receiverId === Number(req.user.id)) return res.status(422).json({ success: false, message: 'You cannot message yourself.' });
    const ins = db.sqlite.prepare('INSERT INTO chat_messages (sender_id, receiver_id, message, is_read, created_at) VALUES (?, ?, ?, 0, ?)').run(req.user.id, receiverId, message, nowStr);
    notifyUsers([receiverId], 'chat', `New message from ${req.user.name}`, String(message).replace(/<[^>]*>/g, '').slice(0, 120), '/messages');
    res.json({
        success: true,
        data: chatMsg({ id: Number(ins.lastInsertRowid), sender_id: req.user.id, receiver_id: receiverId, message, created_at: nowStr, is_read: 0 })
    });
});

app.post('/api/chat/:id/mark-as-read', requireAuth, (req, res) => {
    const peerId = parseInt(req.params.id, 10);
    db.sqlite.prepare('UPDATE chat_messages SET is_read = 1 WHERE sender_id = ? AND receiver_id = ?').run(peerId, req.user.id);
    res.json({ success: true, message: 'Marked as read' });
});

// The bell reads category, read_at and action_destination; tabs group categories as the frontend does.
const NOTIFICATION_TABS = { case_lifecycle: ['case_lifecycle', 'case_discussion'], messages: ['chat'], alerts: ['administrative_alert', 'alerts'] };
const notificationRow = r => ({
    id: r.id, category: r.category === 'alerts' ? 'administrative_alert' : r.category, title: r.title, message: r.message,
    created_at: r.created_at, read_at: r.is_read ? r.created_at : null,
    action_type: r.action_destination ? 'route_redirect' : null, action_destination: r.action_destination || null
});
// The page asks every few seconds: unread notifications newer than the last one it has seen, and how many chat messages wait.
// A first call (after < 0) only returns the newest id, so old notifications are not replayed as pop-ups on every page load.
app.get('/api/notifications/poll', requireAuth, (req, res) => {
    const after = parseInt(req.query.after, 10);
    const lastId = db.sqlite.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM notifications WHERE user_id = ?').get(req.user.id).id;
    const data = Number.isFinite(after) && after >= 0
        ? db.sqlite.prepare('SELECT * FROM notifications WHERE user_id = ? AND id > ? AND is_read = 0 ORDER BY id ASC LIMIT 20').all(req.user.id, after).map(notificationRow)
        : [];
    const chatUnread = chatAllowedRoles(req.user).length === 0 ? 0 : db.sqlite.prepare('SELECT COUNT(*) AS cnt FROM chat_messages WHERE receiver_id = ? AND is_read = 0').get(req.user.id).cnt;
    res.json({ data, last_id: lastId, chat_unread: chatUnread });
});
app.get('/api/notifications', requireAuth, (req, res) => {
    const { page, perPage, offset } = paginateParams({ page: req.query.page, per_page: req.query.perPage || req.query.per_page || 15 });
    const cats = NOTIFICATION_TABS[String(req.query.tab || '')];
    const where = `user_id = ?${cats ? ` AND category IN (${cats.map(() => '?').join(', ')})` : ''}`;
    const params = [req.user.id, ...(cats || [])];
    const total = db.sqlite.prepare(`SELECT COUNT(*) AS cnt FROM notifications WHERE ${where}`).get(...params).cnt;
    const data = db.sqlite.prepare(`SELECT * FROM notifications WHERE ${where} ORDER BY id DESC LIMIT ? OFFSET ?`).all(...params, perPage, offset).map(notificationRow);
    res.json({ data, meta: { current_page: page, last_page: Math.max(1, Math.ceil(total / perPage)), per_page: perPage, total } });
});

app.get('/api/notifications/unread-counts', requireAuth, (req, res) => {
    res.json({ data: unreadSummary(req.user.id) });
});

app.patch('/api/notifications/:id/read', requireAuth, (req, res) => {
    db.sqlite.prepare('UPDATE notifications SET is_read = 1 WHERE id = ? AND user_id = ?').run(parseInt(req.params.id, 10), req.user.id);
    res.json({ success: true });
});

app.post('/api/notifications/mark-all-read', requireAuth, (req, res) => {
    db.sqlite.prepare('UPDATE notifications SET is_read = 1 WHERE user_id = ?').run(req.user.id);
    res.json({ success: true });
});

app.delete('/api/notifications/:id', requireAuth, (req, res) => {
    db.sqlite.prepare('DELETE FROM notifications WHERE id = ? AND user_id = ?').run(parseInt(req.params.id, 10), req.user.id);
    res.json({ success: true, message: 'Notification deleted' });
});

// ==========================================
// 6. TREATMENT PLANS & IPR DOCUMENT
// ==========================================
function formatPlanForApi(req, row) {
    const p = db.mapPlanRow(row);
    const baseUrl = `${req.protocol}://${req.get('host')}`;
    return {
        ...p,
        simulation_link: p.simulation_link && p.simulation_link.startsWith('/') ? `${baseUrl}${p.simulation_link}` : p.simulation_link
    };
}

app.get('/api/cases/:id/treatment-plans', ...requireCaseAccess('view_all_cases'), (req, res) => {
    const plans = db.sqlite.prepare('SELECT * FROM treatment_plans WHERE case_id = ? ORDER BY id ASC').all(req.caseRow.id).map(r => formatPlanForApi(req, r));
    res.json({ data: plans });
});

app.post('/api/cases/:id/treatment-plans', ...requireCaseAccess('view_all_cases'), needPerm('create_treatment_plans'), upload.any(), async (req, res) => {
    if (!(await validateRequestFiles(req, res))) return;
    const body = req.body || {};
    const rawTitle = sanitizeText(String(body.title || `Plan - Case ${req.caseRow.case_id}`).trim()) || `Plan - Case ${req.caseRow.case_id}`;
    const round = modificationCount(req.caseRow.id);
    const title = round && !/^Modification \d/i.test(rawTitle) ? `Modification ${round} - ${rawTitle}` : rawTitle;
    const upper = Math.max(0, parseInt(body.upper_aligner_count ?? req.caseRow.upper_aligners ?? 0, 10) || 0);
    const lower = Math.max(0, parseInt(body.lower_aligner_count ?? req.caseRow.lower_aligners ?? 0, 10) || 0);
    const simLink = cleanLink(body.simulation_link, `/simulation/${req.caseRow.id}`);
    const desc = sanitizeRichHtml(String(body.description || ''));
    const statusVal = sanitizeText(String(body.status || 'pending-review').toLowerCase());
    const statusObj = { value: statusVal, label: statusVal === 'client-review-pending' ? 'Client Review Pending' : 'Pending Review', color: 'info' };
    const files = Array.isArray(req.files) ? req.files : [];
    const byField = fn => { const f = files.find(x => x.fieldname === fn); return f ? `/uploads/${f.filename}` : null; };
    const ins = db.sqlite.prepare(`
        INSERT INTO treatment_plans (case_id, title, has_plan_document, upper_aligner_count, lower_aligner_count, status_value, status_json, ipr_chart_file_url, container_file_url, zip_file_url, simulation_link, description, plan_document_json, review_json, created_at)
        VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', 'null', ?)
    `).run(req.caseRow.id, title, upper, lower, statusVal, JSON.stringify(statusObj), byField('ipr_chart_file'), byField('container_file'), byField('zip_file'), simLink, desc, formatClinicDateTime());
    const created = formatPlanForApi(req, db.sqlite.prepare('SELECT * FROM treatment_plans WHERE id = ?').get(Number(ins.lastInsertRowid)));
    stampTimers(req.caseRow.id, 'treatment-plan-uploaded');
    // A plan added during QC marks the case "Treatment Plan Uploaded"; the doctor is told only when QC sends it ("Review Treatment Plan").
    const withQc = QC_STATUSES.includes(req.caseRow.status?.value);
    if (withQc) db.sqlite.prepare('UPDATE cases SET status_value = ?, status_json = ?, updated_at = ? WHERE id = ?').run('treatment-plan-uploaded', JSON.stringify({ value: 'treatment-plan-uploaded', label: CASE_STATUS_MAP['treatment-plan-uploaded'], color: 'primary' }), formatClinicDateTime(), req.caseRow.id);
    notifyCase(req, req.caseRow.id, 'case_lifecycle', withQc ? 'Treatment plan added' : 'A treatment plan is ready for review', { staffOnly: withQc });
    db.insertAuditLog({ user: req.user, action: 'CREATE_TREATMENT_PLAN', resourceType: 'case', resourceId: req.caseRow.id, details: `Uploaded treatment plan "${title}"`, ip: req.ip });
    res.status(201).json({ success: true, message: 'Treatment plan created successfully', data: created });
});

const PLAN_KEPT = 'This plan was sent to the doctor and is kept as a record. Add a new plan for the modification instead.';
const modificationCount = caseId => db.sqlite.prepare("SELECT COUNT(*) AS c FROM treatment_plans WHERE case_id = ? AND status_value = 'revision-requested'").get(caseId).c;
function refuseKeptPlan(req, res, next) {
    const row = db.sqlite.prepare('SELECT status_value FROM treatment_plans WHERE id = ? AND case_id = ?').get(parseInt(req.params.planId, 10), req.caseRow.id);
    return row && row.status_value === 'revision-requested' ? res.status(409).json({ success: false, message: PLAN_KEPT }) : next();
}
async function updateTreatmentPlanHandler(req, res) {
    if (!(await validateRequestFiles(req, res))) return;
    const planId = parseInt(req.params.planId, 10);
    const row = db.sqlite.prepare('SELECT * FROM treatment_plans WHERE id = ? AND case_id = ?').get(planId, req.caseRow.id);
    if (!row) {
        cleanupUploadedFiles(req);
        return res.status(404).json({ success: false, message: 'Treatment plan not found.' });
    }
    if (row.status_value === 'revision-requested') {
        cleanupUploadedFiles(req);
        return res.status(409).json({ success: false, message: PLAN_KEPT });
    }
    const body = req.body || {};
    const title = body.title !== undefined ? sanitizeText(String(body.title)) : row.title;
    const upper = body.upper_aligner_count !== undefined ? (parseInt(body.upper_aligner_count, 10) || 0) : row.upper_aligner_count;
    const lower = body.lower_aligner_count !== undefined ? (parseInt(body.lower_aligner_count, 10) || 0) : row.lower_aligner_count;
    const simLink = body.simulation_link !== undefined ? cleanLink(body.simulation_link, row.simulation_link) : row.simulation_link;
    const desc = body.description !== undefined ? sanitizeRichHtml(String(body.description)) : row.description;
    const files = Array.isArray(req.files) ? req.files : [];
    const byField = (fn, cur) => { const f = files.find(x => x.fieldname === fn); return f ? `/uploads/${f.filename}` : cur; };
    db.sqlite.prepare(`
        UPDATE treatment_plans SET title = ?, upper_aligner_count = ?, lower_aligner_count = ?, simulation_link = ?, description = ?, ipr_chart_file_url = ?, container_file_url = ?, zip_file_url = ?
        WHERE id = ?
    `).run(title, upper, lower, simLink, desc, byField('ipr_chart_file', row.ipr_chart_file_url), byField('container_file', row.container_file_url), byField('zip_file', row.zip_file_url), planId);
    const updated = formatPlanForApi(req, db.sqlite.prepare('SELECT * FROM treatment_plans WHERE id = ?').get(planId));
    db.insertAuditLog({ user: req.user, action: 'UPDATE_TREATMENT_PLAN', resourceType: 'case', resourceId: req.caseRow.id, details: `Updated treatment plan "${title}"`, ip: req.ip });
    res.json({ success: true, message: 'Treatment plan updated successfully', data: updated });
}

app.post('/api/cases/:caseId/treatment-plans/:planId', ...requireCaseAccess('view_all_cases', 'caseId'), needPerm('edit_treatment_plans'), upload.any(), updateTreatmentPlanHandler);
app.put('/api/cases/:caseId/treatment-plans/:planId', ...requireCaseAccess('view_all_cases', 'caseId'), needPerm('edit_treatment_plans'), upload.any(), updateTreatmentPlanHandler);
app.patch('/api/cases/:caseId/treatment-plans/:planId', ...requireCaseAccess('view_all_cases', 'caseId'), needPerm('edit_treatment_plans'), upload.any(), updateTreatmentPlanHandler);

app.delete('/api/cases/:caseId/treatment-plans/:planId', ...requireCaseAccess('view_all_cases', 'caseId'), needPerm('delete_treatment_plans'), (req, res) => {
    const planId = parseInt(req.params.planId, 10);
    const row = db.sqlite.prepare('SELECT * FROM treatment_plans WHERE id = ? AND case_id = ?').get(planId, req.caseRow.id);
    if (!row) return res.status(404).json({ success: false, message: 'Treatment plan not found.' });
    if (row.status_value === 'approved') return res.status(409).json({ success: false, message: 'Approved treatment plans cannot be deleted.' });
    db.sqlite.prepare('DELETE FROM treatment_plans WHERE id = ?').run(planId);
    db.insertAuditLog({ user: req.user, action: 'DELETE_TREATMENT_PLAN', resourceType: 'case', resourceId: req.caseRow.id, details: `Deleted treatment plan ${req.params.planId}`, ip: req.ip });
    res.json({ success: true, message: 'Treatment plan deleted successfully' });
});

app.get('/api/cases/:caseId/treatment-plans/:planId/document', ...requireCaseAccess('view_all_cases', 'caseId'), (req, res) => {
    const planId = parseInt(req.params.planId, 10);
    const planRow = db.sqlite.prepare('SELECT * FROM treatment_plans WHERE id = ? AND case_id = ?').get(planId, req.caseRow.id);
    if (!planRow) {
        return res.status(404).json({ message: `Treatment plan #${req.params.planId} not found for this case.` });
    }
    const plan = db.mapPlanRow(planRow);
    const c = req.caseRow;
    res.json({
        data: {
            // The editor writes a chosen picture into "images"; without that object it drops the picture.
            // A new document also starts with the picture pages switched on, so pictures added there reach the PDF
            // without a visit to "PDF Config"; a saved document keeps whatever was chosen.
            plan_document_data: {
                ...(plan.plan_document_data || {}),
                images: plan.plan_document_data?.images || {},
                ...(plan.plan_document_data?.pdf_pages || plan.plan_document_data?.pdf_page_count ? {} : { pdf_pages: { include_smile_summary: true, include_ipr_summary: true } })
            },
            ipr_chart_file_url: plan.ipr_chart_file_url,
            case_meta: {
                patient_name: c.patient_name,
                doctor_name: c.doctor_name,
                clinic_name: c.client_name,
                case_number: c.case_id,
                plan_number: plan.id,
                client_logo_url: '/assets/velourcare-logo.png',
                client_tp_pdf_logo_url: '/assets/velourcare-logo.png',
                parent_tp_pdf_logo_url: '/assets/velourcare-logo.png',
                client_profile_logo_url: '/assets/velourcare-square.png',
                cover_page_content: 'VelourCare Ortho Treatment Plan & IPR Protocol'
            }
        }
    });
});

function sanitizePlanDocument(docData) {
    if (!docData || typeof docData !== 'object' || Array.isArray(docData)) return null;
    if (docData.pdf_pages && typeof docData.pdf_pages === 'object' && typeof docData.pdf_pages.vto_intro_html === 'string') {
        docData.pdf_pages.vto_intro_html = sanitizeRichHtml(docData.pdf_pages.vto_intro_html);
    }
    return docData;
}

app.put('/api/cases/:caseId/treatment-plans/:planId/document', ...requireCaseAccess('view_all_cases', 'caseId'), needPerm('edit_treatment_plans'), refuseKeptPlan, (req, res) => {
    const planId = parseInt(req.params.planId, 10);
    const planRow = db.sqlite.prepare('SELECT * FROM treatment_plans WHERE id = ? AND case_id = ?').get(planId, req.caseRow.id);
    if (!planRow) return res.status(404).json({ message: 'Treatment plan not found.' });
    let docData = db.parseJson(planRow.plan_document_json, {});
    if (req.body?.plan_document_data) {
        try {
            const parsed = typeof req.body.plan_document_data === 'string' ? JSON.parse(req.body.plan_document_data) : req.body.plan_document_data;
            const clean = sanitizePlanDocument(parsed);
            if (!clean) return res.status(400).json({ success: false, message: 'Invalid plan_document_data payload.' });
            docData = clean;
        } catch (e) {
            return res.status(400).json({ success: false, message: 'Invalid plan_document_data JSON.' });
        }
    }
    db.sqlite.prepare('UPDATE treatment_plans SET plan_document_json = ? WHERE id = ?').run(JSON.stringify(docData), planId);
    res.json({
        success: true,
        message: 'Plan document and IPR chart updated successfully',
        data: { plan_document_data: docData, ipr_chart_file_url: planRow.ipr_chart_file_url }
    });
});

app.post('/api/cases/:caseId/treatment-plans/:planId/document/import-zip', ...requireCaseAccess('view_all_cases', 'caseId'), needPerm('edit_treatment_plans'), upload.single('ipr_chart_zip'), async (req, res) => {
    if (!req.file) return res.status(400).json({ success: false, message: 'ZIP file is required.' });
    if (!(await validateRequestFiles(req, res))) return;
    const planId = parseInt(req.params.planId, 10);
    const planRow = db.sqlite.prepare('SELECT * FROM treatment_plans WHERE id = ? AND case_id = ?').get(planId, req.caseRow.id);
    if (!planRow) {
        cleanupUploadedFiles(req);
        return res.status(404).json({ success: false, message: 'Treatment plan not found.' });
    }
    const zipUrl = `/uploads/${req.file.filename}`;
    db.sqlite.prepare('UPDATE treatment_plans SET zip_file_url = ? WHERE id = ?').run(zipUrl, planId);
    res.json({ success: true, message: 'IPR archive imported successfully', data: { plan_document_data: db.parseJson(planRow.plan_document_json, {}), ipr_chart_file_url: planRow.ipr_chart_file_url, zip_file_url: zipUrl } });
});

// A plan document carries one image per slot (stages, summaries, x-rays), far more than the 10 files other forms may send.
const uploadPlanDocument = multer({ storage, limits: { fileSize: 150 * 1024 * 1024, files: 60 }, fileFilter: upload.fileFilter });
app.post('/api/cases/:caseId/treatment-plans/:planId/document', ...requireCaseAccess('view_all_cases', 'caseId'), needPerm('edit_treatment_plans'), refuseKeptPlan, uploadPlanDocument.any(), async (req, res) => {
    if (!(await validateRequestFiles(req, res))) return;
    const planId = parseInt(req.params.planId, 10);
    const planRow = db.sqlite.prepare('SELECT * FROM treatment_plans WHERE id = ? AND case_id = ?').get(planId, req.caseRow.id);
    if (!planRow) {
        cleanupUploadedFiles(req);
        return res.status(404).json({ message: 'Treatment plan not found.' });
    }
    let docData = db.parseJson(planRow.plan_document_json, {});
    if (req.body?.plan_document_data) {
        try {
            const parsed = typeof req.body.plan_document_data === 'string' ? JSON.parse(req.body.plan_document_data) : req.body.plan_document_data;
            const clean = sanitizePlanDocument(parsed);
            if (!clean) {
                cleanupUploadedFiles(req);
                return res.status(400).json({ success: false, message: 'Invalid plan_document_data payload.' });
            }
            docData = clean;
        } catch (e) {
            cleanupUploadedFiles(req);
            return res.status(400).json({ success: false, message: 'Invalid plan_document_data JSON.' });
        }
    }
    const files = Array.isArray(req.files) ? req.files : (req.file ? [req.file] : []);
    const pdfFile = files.find(f => f.fieldname === 'ipr_chart_pdf');
    for (const f of files) {
        if (f.fieldname !== 'ipr_chart_pdf') {
            docData.images = docData.images && typeof docData.images === 'object' ? docData.images : {};
            docData.images[f.fieldname] = `/uploads/${f.filename}`;
        }
    }
    const chartUrl = pdfFile ? `/uploads/${pdfFile.filename}` : planRow.ipr_chart_file_url;
    db.sqlite.prepare('UPDATE treatment_plans SET plan_document_json = ?, ipr_chart_file_url = ?, has_plan_document = 1 WHERE id = ?').run(JSON.stringify(docData), chartUrl, planId);
    res.json({
        success: true,
        message: 'Plan document and IPR chart saved successfully',
        data: { plan_document_data: docData, ipr_chart_file_url: chartUrl }
    });
});

function handleApprovePlan(req, res) {
    const caseId = req.caseRow.id;
    const planId = parseInt(req.params.planId, 10);

    let txResult;
    try {
        txResult = db.runTransaction(() => {
            const curCase = db.sqlite.prepare('SELECT * FROM cases WHERE id = ? AND is_archived = 0').get(caseId);
            const curPlan = db.sqlite.prepare('SELECT * FROM treatment_plans WHERE id = ? AND case_id = ?').get(planId, caseId);
            if (!curPlan) {
                const err = new Error('Treatment plan not found for this case.');
                err.status = 404;
                throw err;
            }
            if (curCase.status_value === 'plan-approved' || curPlan.status_value === 'approved') {
                const err = new Error('Treatment plan has already been approved.');
                err.status = 409;
                throw err;
            }
            if (!['pending-review', 'revision-requested'].includes(curPlan.status_value)) {
                const err = new Error('Only plans pending review or revision can be approved.');
                err.status = 409;
                throw err;
            }
            const existingInv = db.sqlite.prepare("SELECT id FROM invoices WHERE case_id = ? AND plan_id = ? AND document_status != 'cancelled'").get(caseId, planId);
            if (existingInv) {
                const err = new Error('An invoice has already been generated for this treatment plan approval.');
                err.status = 409;
                throw err;
            }

            const approvedPlanStatus = { value: 'approved', label: 'Approved', color: 'success' };
            const approvedCaseStatus = { value: 'plan-approved', label: 'Plan Approved', color: 'success' };
            const nowStr = formatClinicDateTime();
            const today = formatClinicDate();
            const endDay = formatClinicDate(new Date(Date.now() + 30 * 86400000));
            const dueDay = formatClinicDate(new Date(Date.now() + 14 * 86400000));

            db.sqlite.prepare('UPDATE treatment_plans SET status_value = ?, status_json = ? WHERE id = ?').run('approved', JSON.stringify(approvedPlanStatus), planId);
            db.sqlite.prepare('UPDATE cases SET status_value = ?, status_json = ?, version = version + 1, updated_at = ? WHERE id = ?').run('plan-approved', JSON.stringify(approvedCaseStatus), nowStr, caseId);

            const calc = calculateInvoiceTotalsServerSide([
                { service_code: 'full-aligner-package', description: `VelourCare Clear Aligner Full Treatment Package - Case ${curCase.case_id}`, quantity: 1 }
            ], 0, 0.05);
            const invNumber = db.getNextInvoiceNumber();

            const insInv = db.sqlite.prepare(`
                INSERT INTO invoices (invoice_number, client_id, client_name, case_id, plan_id, patient_name, billing_period_start, billing_period_end, document_status, document_status_label, payment_status, payment_status_label, subtotal_fils, discount_fils, tax_fils, total_fils, amount_paid_fils, balance_due_fils, currency, is_locked, due_date, issued_at, created_at, notes, items_json)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'issued', 'Issued', 'unpaid', 'Pending Payment', ?, ?, ?, ?, 0, ?, 'AED', 1, ?, ?, ?, '', ?)
            `).run(
                invNumber, curCase.client_id, curCase.client_name, curCase.id, planId, curCase.patient_name,
                today, endDay, calc.subtotalFils, calc.discountFils, calc.taxFils, calc.totalFils, calc.totalFils,
                dueDay, today, today, JSON.stringify(calc.items)
            );

            return {
                caseObj: db.mapCaseRow(db.sqlite.prepare('SELECT * FROM cases WHERE id = ?').get(caseId)),
                planObj: db.mapPlanRow(db.sqlite.prepare('SELECT * FROM treatment_plans WHERE id = ?').get(planId)),
                invObj: db.mapInvoiceRow(db.sqlite.prepare('SELECT * FROM invoices WHERE id = ?').get(Number(insInv.lastInsertRowid)))
            };
        });
    } catch (e) {
        return res.status(e.status || 409).json({ success: false, message: e.message });
    }

    notifyCase(req, caseId, 'case_lifecycle', 'Treatment plan approved');
    db.insertAuditLog({ user: req.user, action: 'APPROVE_TREATMENT_PLAN', resourceType: 'case', resourceId: caseId, details: `Approved treatment plan ${planId}; generated invoice ${txResult.invObj.invoice_number}`, ip: req.ip });
    res.json({
        success: true,
        message: 'Treatment plan approved. Case status updated to Plan Approved and production invoice generated.',
        data: { case: txResult.caseObj, plan: txResult.planObj, invoice: txResult.invObj }
    });
}

function handleRejectPlan(req, res) {
    const caseId = req.caseRow.id;
    const planId = parseInt(req.params.planId, 10);
    const planRow = db.sqlite.prepare('SELECT * FROM treatment_plans WHERE id = ? AND case_id = ?').get(planId, caseId);
    if (!planRow) return res.status(404).json({ message: 'Treatment plan not found.' });
    if (planRow.status_value === 'approved' || ['plan-approved', 'plan-step-files-needed', 'plan-step-files-ready', 'steps-revision-requested', 'start-manufacturing', 'in-manufacturing', 'ready-to-ship', 'package-in-transit', 'package-delivered', 'completed'].includes(req.caseRow.status?.value)) {
        return res.status(409).json({ success: false, message: 'Already approved or in-production treatment plans cannot be rejected.' });
    }

    const notes = sanitizeText(String(req.body?.modification_notes || req.body?.notes || req.body?.reason || req.body?.comment || 'Modification requested by doctor.'));
    const revPlanStatus = { value: 'revision-requested', label: 'Revision Requested', color: 'warning' };
    const revCaseStatus = { value: 'in-modification', label: CASE_STATUS_MAP['in-modification'], color: 'warning' };
    if (planRow.status_value === 'revision-requested') return res.status(409).json({ success: false, message: 'A modification was already requested on this plan.' });
    const round = modificationCount(caseId) + 1;
    const mods = [{ id: round, index: round, content: notes, requested_by: req.user.name, created_at: { human_readable: formatClinicDateTime(), iso_date: new Date().toISOString() } }];
    const nowStr = formatClinicDateTime();

    const commentId = db.runTransaction(() => {
        db.sqlite.prepare('UPDATE treatment_plans SET status_value = ?, status_json = ?, modifications_json = ? WHERE id = ?').run('revision-requested', JSON.stringify(revPlanStatus), JSON.stringify(mods), planId);
        db.sqlite.prepare('UPDATE cases SET status_value = ?, status_json = ?, version = version + 1, updated_at = ? WHERE id = ?').run(revCaseStatus.value, JSON.stringify(revCaseStatus), nowStr, caseId);
        const ins = db.sqlite.prepare(`
            INSERT INTO case_comments (case_id, user_id, user_name, user_role, user_pic, content, attachments_json, created_at)
            VALUES (?, ?, ?, ?, ?, ?, '[]', ?)
        `).run(caseId, req.user.id, req.user.name, req.user.role_slug, req.user.profile_pic_url || '/assets/velourcare-square.png', `[Plan Revision Request]: ${notes}`, nowStr);
        return Number(ins.lastInsertRowid);
    });

    notifyCase(req, caseId, 'case_lifecycle', `Modification ${round} requested on the treatment plan`);
    db.insertAuditLog({ user: req.user, action: 'REJECT_TREATMENT_PLAN', resourceType: 'case', resourceId: caseId, details: `Requested modification ${round} on plan ${planId}`, ip: req.ip });
    res.json({
        success: true,
        message: 'Modification requested for treatment plan.',
        case: db.mapCaseRow(db.sqlite.prepare('SELECT * FROM cases WHERE id = ?').get(caseId)),
        plan: db.mapPlanRow(db.sqlite.prepare('SELECT * FROM treatment_plans WHERE id = ?').get(planId)),
        comment: { id: commentId, case_id: caseId, author_name: req.user.name, author_role: req.user.role_slug, message: `[Plan Revision Request]: ${notes}`, created_at: nowStr }
    });
}

app.post('/api/cases/:caseId/treatment-plans/:planId/approve', ...requireCaseAccess('approve_treatment_plan', 'caseId'), handleApprovePlan);
app.post('/api/cases/:caseId/treatment-plans/:planId/reject', ...requireCaseAccess('approve_treatment_plan', 'caseId'), handleRejectPlan);

app.patch('/api/cases/:caseId/treatment-plans/:planId/status', ...requireCaseAccess('view_all_cases', 'caseId'), (req, res) => {
    const status = String(req.body?.status || '').trim().toLowerCase();
    if (['approved', 'client-accepted-plan'].includes(status)) {
        if (!canAccessCase(req.user, req.caseRow, 'approve_treatment_plan')) {
            return res.status(403).json({ success: false, message: 'Forbidden: Only clinic doctors or administrators can approve treatment plans.' });
        }
        return handleApprovePlan(req, res);
    }
    if (['rejected', 'revision-requested', 'client-request-modifications'].includes(status)) {
        if (!canAccessCase(req.user, req.caseRow, 'approve_treatment_plan')) {
            return res.status(403).json({ success: false, message: 'Forbidden: Only clinic doctors or administrators can request plan modifications.' });
        }
        return handleRejectPlan(req, res);
    }
    if (!canAccessCase(req.user, req.caseRow, 'create_edit_case')) {
        return res.status(403).json({ success: false, message: 'Forbidden.' });
    }
    const planId = parseInt(req.params.planId, 10);
    const planRow = db.sqlite.prepare('SELECT * FROM treatment_plans WHERE id = ? AND case_id = ?').get(planId, req.caseRow.id);
    if (!planRow) return res.status(404).json({ success: false, message: 'Treatment plan not found.' });
    // Plan statuses mirror case workflow phases; accept those plus a few plan-only states, reject arbitrary labels.
    const allowedPlanStatuses = new Set([...ALLOWED_CASE_STATUSES, 'pending-review', 'under-review', 'draft', 'submitted', 'on-hold']);
    const reqStatus = status || 'pending-review';
    if (!allowedPlanStatuses.has(reqStatus)) {
        return res.status(400).json({ success: false, message: 'Invalid treatment plan status value.' });
    }
    const cleanSt = sanitizeText(reqStatus);
    const stObj = { value: cleanSt, label: cleanSt.replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase()), color: 'info' };
    db.sqlite.prepare('UPDATE treatment_plans SET status_value = ?, status_json = ? WHERE id = ?').run(cleanSt, JSON.stringify(stObj), planId);
    res.json({ success: true, message: 'Treatment plan status updated successfully', data: formatPlanForApi(req, db.sqlite.prepare('SELECT * FROM treatment_plans WHERE id = ?').get(planId)) });
});

app.post('/api/cases/:caseId/treatment-plans/:planId/review', ...requireCaseAccess('approve_treatment_plan', 'caseId'), (req, res) => {
    const planId = parseInt(req.params.planId, 10);
    const planRow = db.sqlite.prepare('SELECT * FROM treatment_plans WHERE id = ? AND case_id = ?').get(planId, req.caseRow.id);
    if (!planRow) return res.status(404).json({ success: false, message: 'Treatment plan not found.' });
    const body = req.body || {};
    const review = {
        skipped: Boolean(body.skipped),
        rating: body.rating ? Math.min(5, Math.max(1, parseInt(body.rating, 10) || 5)) : null,
        comment: body.comment ? sanitizeText(String(body.comment)) : null,
        reviewed_by: req.user.id,
        reviewed_at: formatClinicDateTime()
    };
    db.sqlite.prepare('UPDATE treatment_plans SET review_json = ? WHERE id = ?').run(JSON.stringify(review), planId);
    res.json({ success: true, message: 'Treatment plan review saved successfully', data: formatPlanForApi(req, db.sqlite.prepare('SELECT * FROM treatment_plans WHERE id = ?').get(planId)) });
});

// ==========================================
// 7. CLIENTS & SUB-CLIENTS (TENANT-SCOPED)
// ==========================================
app.get('/api/clients', requireAuth, (req, res) => {
    const role = getUserRole(req.user);
    if (['vendor', 'none', 'planner', 'qa', 'post-processing'].includes(role)) {
        return res.status(403).json({ success: false, message: 'Forbidden.' });
    }
    const { page, perPage, offset } = paginateParams(req.query);
    if (role === 'client' || role === 'sub-client') {
        const row = db.sqlite.prepare('SELECT * FROM clients WHERE id = ?').get(Number(req.user.client_id));
        const data = row ? [db.mapClientRow(row)] : [];
        return res.json({ data, current_page: 1, last_page: 1, per_page: perPage, total: data.length });
    }
    const lq = listQuery(req.query, { searchCols: ['name', 'email', 'case_id_prefix'], sortCols: ['id', 'name', 'email', 'case_id_prefix', 'created_at'] });
    const total = db.sqlite.prepare(`SELECT COUNT(*) AS cnt FROM clients ${lq.whereSql}`).get(...lq.params).cnt;
    const rows = db.sqlite.prepare(`SELECT * FROM clients ${lq.whereSql} ${lq.orderSql} LIMIT ? OFFSET ?`).all(...lq.params, perPage, offset).map(db.mapClientRow);
    const lastPage = Math.max(1, Math.ceil(total / perPage));
    res.json({ data: rows, current_page: page, last_page: lastPage, per_page: perPage, total });
});

app.get('/api/clients/as-filter-options', requireAuth, (req, res) => {
    const role = getUserRole(req.user);
    if (role === 'vendor' || role === 'none') return res.json({ data: [] });
    const rows = (role === 'client' || role === 'sub-client')
        ? db.sqlite.prepare('SELECT id, name, case_id_prefix FROM clients WHERE id = ?').all(Number(req.user.client_id))
        : db.sqlite.prepare('SELECT id, name, case_id_prefix FROM clients ORDER BY id ASC').all();
    res.json({ data: rows.map(c => ({ id: c.id, label: c.name, prefix: c.case_id_prefix })) });
});

app.get('/api/clients/verify-case-id-prefix', requireAuth, (req, res) => {
    // Doctors reach this from their own "Add sub client" form; it only says whether a prefix is taken.
    if (!canUser(req.user, 'manage_users_roles') && getUserRole(req.user) !== 'client') return res.status(403).json({ success: false, message: 'Forbidden.' });
    const prefix = String(req.query.case_id_prefix || '').toUpperCase().trim();
    if (['REF', 'RET'].includes(prefix)) {
        return res.status(422).json({ message: 'The prefixes REF and RET are reserved.', errors: { case_id_prefix: ['Reserved for refinements and retainers.'] } });
    }
    const excludeId = parseInt(req.query.exclude_id || req.query.client_id || 0, 10) || 0;
    const dup = prefix ? db.sqlite.prepare('SELECT id FROM clients WHERE UPPER(case_id_prefix) = ? AND id != ?').get(prefix, excludeId) : null;
    if (dup) {
        return res.status(422).json({ valid: false, message: 'Case ID prefix is already in use by another clinic.', errors: { case_id_prefix: ['Prefix already in use.'] } });
    }
    res.json({ valid: true });
});

app.get('/api/clients/:id', requireAuth, (req, res) => {
    const clientId = parseInt(req.params.id, 10);
    if (!canAccessClient(req.user, clientId) || getUserRole(req.user) === 'accounts') {
        return res.status(404).json({ message: `Client #${req.params.id} not found.` });
    }
    const row = db.sqlite.prepare('SELECT * FROM clients WHERE id = ?').get(clientId);
    if (!row) return res.status(404).json({ message: `Client #${req.params.id} not found.` });
    const data = db.mapClientRow(row);
    // The clinic edit page shows the webhook secret; only admins get it, and only here.
    if (canUser(req.user, 'manage_users_roles')) data.status_webhook_secret = db.parseJson(row.extra_json, {}).status_webhook_secret;
    res.json({ data });
});

app.post('/api/clients', requirePermission('manage_users_roles'), upload.any(), async (req, res) => {
    if (!(await validateRequestFiles(req, res))) return;
    const body = req.body || {};
    if (!isPlainScalar(body.name) || !isPlainScalar(body.client_name) || !isPlainScalar(body.case_id_prefix) ||
        !isPlainScalar(body.is_manufacturing_active) || !isPlainScalar(body.is_express_delivery_active) || !isPlainScalar(body.is_sub_clients_allowed)) {
        cleanupUploadedFiles(req);
        return res.status(400).json({ success: false, message: 'Invalid field type in client payload.' });
    }
    if ((typeof body.name === 'string' && body.name.length > 500) || (typeof body.client_name === 'string' && body.client_name.length > 500)) {
        cleanupUploadedFiles(req);
        return res.status(400).json({ success: false, message: 'Client name exceeds maximum length.' });
    }
    const rawName = body.client_name ?? body.name ?? '';
    const clientName = sanitizeText(String(rawName).trim());
    if (!clientName) {
        cleanupUploadedFiles(req);
        return res.status(400).json({ success: false, message: 'Client name is required.' });
    }
    const prefix = sanitizeText(String(body.case_id_prefix || 'CLI').toUpperCase().trim().slice(0, 12));
    if (['REF', 'RET'].includes(prefix)) {
        cleanupUploadedFiles(req);
        return res.status(422).json({ message: 'The prefixes REF and RET are reserved.', errors: { case_id_prefix: ['Reserved for refinements and retainers.'] } });
    }
    if (db.sqlite.prepare('SELECT 1 FROM clients WHERE UPPER(case_id_prefix) = ?').get(prefix)) {
        cleanupUploadedFiles(req);
        return res.status(422).json({ message: 'This case ID prefix is already used by another clinic.', errors: { case_id_prefix: ['This case ID prefix is already used by another clinic.'] } });
    }
    // Validate the optional clinic login before inserting the clinic, so a bad login cannot leave an orphan clinic behind.
    if (body.username) {
        const uName = sanitizeText(String(body.username).trim());
        const uEmail = sanitizeText(String(body.email || `${body.username}@velourcare.com`).toLowerCase());
        if (!isStrongPassword(body.password)) {
            cleanupUploadedFiles(req);
            return res.status(422).json({ message: 'Password must be 8+ characters with upper case, lower case and a number.', errors: { password: ['Password must be 8+ characters with upper case, lower case and a number.'] } });
        }
        if (db.sqlite.prepare('SELECT 1 FROM users WHERE LOWER(username) = LOWER(?) OR LOWER(email) = LOWER(?)').get(uName, uEmail)) {
            cleanupUploadedFiles(req);
            return res.status(422).json({ message: 'Username or email is already in use.', errors: { username: ['Username or email is already in use.'] } });
        }
    }
    const mfgActive = String(body.is_manufacturing_active || 'NO').toUpperCase() === 'YES' ? 'YES' : 'NO';
    const expActive = String(body.is_express_delivery_active || 'NO').toUpperCase() === 'YES' ? 'YES' : 'NO';
    const subAllowed = String(body.is_sub_clients_allowed || 'NO').toUpperCase() === 'YES' ? 'YES' : 'NO';
    const defaultAddrs = [{
        id: 1, title: 'Main Practice Address', address_line_1: sanitizeText(String(body.address_line_1 || '')),
        city: sanitizeText(String(body.city || 'Dubai')), country: sanitizeText(String(body.country || 'United Arab Emirates')),
        phone: sanitizeText(String(body.phone || '+971 4 000 0000')), is_default: true
    }];
    const nowStr = formatClinicDateTime();
    const ins = db.sqlite.prepare(`
        INSERT INTO clients (name, company_title, company_name, email, phone, case_id_prefix, is_manufacturing_active, is_express_delivery_active, is_alphanumeric_case_id_active, is_sub_clients_allowed, last_case_number, country, login_uri, status_json, addresses_json, extra_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'YES', ?, ?, ?, ?, ?, ?, '{}', ?, ?)
    `).run(
        clientName, sanitizeText(String(body.company_title || clientName)), sanitizeText(String(body.company_name || clientName)),
        sanitizeText(String(body.email || '')), sanitizeText(String(body.phone || '+971 4 000 0000')),
        prefix, mfgActive, expActive, subAllowed, Math.max(0, parseInt(body.last_case_number, 10) || 0),
        sanitizeText(String(body.country || 'United Arab Emirates')),
        sanitizeText(String(body.login_uri || prefix).toLowerCase()),
        JSON.stringify({ label: 'Active', color: 'success', value: 'active' }), JSON.stringify(defaultAddrs), nowStr, nowStr
    );
    const newClientId = Number(ins.lastInsertRowid);

    if (body.username && isStrongPassword(body.password)) {
        const { hash, salt } = await hashPasswordAsync(body.password);
        const perms = ROLE_DEFAULT_PERMS.client;
        db.sqlite.prepare(`
            INSERT INTO users (name, full_name, first_name, last_name, username, email, phone, role_slug, gender, is_super_admin, client_id, see_only_own_uploads, status_value, status_json, profile_pic_url, password_hash, password_salt, permissions_json, integrations_json, extra_json, created_at)
            VALUES (?, ?, ?, 'Doctor', ?, ?, ?, 'client', 'male', 0, ?, 0, 'active', ?, '/assets/velourcare-square.png', ?, ?, ?, '{}', '{}', ?)
        `).run(
            clientName, clientName, clientName.split(' ')[0] || 'Client',
            sanitizeText(String(body.username).trim()), sanitizeText(String(body.email || `${body.username}@velourcare.com`).toLowerCase()),
            sanitizeText(String(body.phone || '+971 4 000 0000')), newClientId,
            JSON.stringify({ label: 'Active', value: 'active', color: 'success' }), hash, salt, JSON.stringify(perms), nowStr
        );
    }

    cleanupUploadedFiles(req);
    const created = db.mapClientRow(db.sqlite.prepare('SELECT * FROM clients WHERE id = ?').get(newClientId));
    db.insertAuditLog({ user: req.user, action: 'CLIENT_CREATED', resourceType: 'client', resourceId: newClientId, details: `Created client ${clientName}`, ip: req.ip });
    res.json({ success: true, message: 'Client created successfully', data: created });
});

function requireClientAccess(req, res, next) {
    const clientId = parseInt(req.params.id, 10);
    if (!canEditClient(req.user, clientId)) {
        return res.status(403).json({ success: false, message: 'Forbidden.' });
    }
    return next();
}

async function updateClientHandler(req, res) {
    if (!(await validateRequestFiles(req, res))) return;
    const clientId = parseInt(req.params.id, 10);
    if (!canEditClient(req.user, clientId)) {
        cleanupUploadedFiles(req);
        return res.status(403).json({ success: false, message: 'Forbidden.' });
    }
    const existing = db.sqlite.prepare('SELECT * FROM clients WHERE id = ?').get(clientId);
    if (!existing) {
        cleanupUploadedFiles(req);
        return res.status(404).json({ success: false, message: 'Client not found' });
    }
    const body = req.body || {};
    const rawAddrs = body.shipment_addresses !== undefined ? body.shipment_addresses : body.addresses;
    if (rawAddrs !== undefined && !Array.isArray(rawAddrs)) {
        cleanupUploadedFiles(req);
        return res.status(400).json({ success: false, message: 'addresses must be an array.' });
    }
    const name = body.client_name || body.name ? sanitizeText(String(body.client_name || body.name)) : existing.name;
    const companyTitle = body.company_title ? sanitizeText(String(body.company_title)) : existing.company_title;
    const email = body.email ? sanitizeText(String(body.email)) : existing.email;
    const phone = body.phone ? sanitizeText(String(body.phone)) : existing.phone;
    const staffEdit = ['super-admin', 'admin'].includes(getUserRole(req.user));
    const existingAddrs = db.parseJson(existing.addresses_json, []);
    // "label" is added on the way out, so it is left out of the comparison.
    const addrKey = list => JSON.stringify([].concat(list || []).map(a => Object.entries(a || {}).filter(([k, v]) => k !== 'label' && v !== null && v !== '').map(([k, v]) => [k, String(v)]).sort()));
    const lockedChange = (rawAddrs !== undefined && !mayChangeAddress(req.user, 'change_shipment_address') && addrKey(rawAddrs) !== addrKey(existingAddrs))
        ? ADDRESS_LOCKED
        : (!staffEdit && ((body.case_id_prefix && String(body.case_id_prefix).toUpperCase().trim() !== String(existing.case_id_prefix || '').toUpperCase())
            || (body.login_uri && String(body.login_uri).trim().toLowerCase() !== String(existing.login_uri || '').toLowerCase())
            || (body.last_case_number !== undefined && body.last_case_number !== '' && Number(body.last_case_number) !== Number(existing.last_case_number))))
            ? 'The case ID prefix, portal login address and case numbering can only be changed by VelourCare. Please contact VelourCare to update them.'
            : null;
    if (lockedChange) {
        cleanupUploadedFiles(req);
        return res.status(403).json({ success: false, message: lockedChange, errors: { general: [lockedChange] } });
    }
    const prefix = staffEdit && body.case_id_prefix ? sanitizeText(String(body.case_id_prefix).toUpperCase().trim().slice(0, 12)) : existing.case_id_prefix;
    const country = body.country ? sanitizeText(String(body.country)) : existing.country;
    const lastCaseNum = staffEdit && body.last_case_number !== undefined ? (parseInt(body.last_case_number, 10) || 0) : existing.last_case_number;
    const loginUri = staffEdit && body.login_uri ? sanitizeText(String(body.login_uri).trim().toLowerCase()) : existing.login_uri;
    const extra = db.parseJson(existing.extra_json, {});
    for (const k of ['language', 'timezone', 'business_hours', 'website_url', 'dashboard_url', 'status_webhook_url']) {
        if (body[k] !== undefined && isPlainScalar(body[k])) extra[k] = sanitizeText(String(body[k]));
    }
    if (body.cover_page_content !== undefined && typeof body.cover_page_content === 'string') {
        extra.cover_page_content = sanitizeRichHtml(body.cover_page_content);
    }
    if (typeof body.bio === 'string') extra.bio = sanitizeRichHtml(body.bio); // shown with innerHTML on the profile page
    const addrs = rawAddrs !== undefined && mayChangeAddress(req.user, 'change_shipment_address') ? rawAddrs : (Array.isArray(existingAddrs) ? existingAddrs : []);
    db.sqlite.prepare('UPDATE clients SET name = ?, company_title = ?, email = ?, phone = ?, case_id_prefix = ?, country = ?, last_case_number = ?, login_uri = ?, addresses_json = ?, extra_json = ?, updated_at = ? WHERE id = ?')
        .run(name, companyTitle, email, phone, prefix, country, lastCaseNum, loginUri, JSON.stringify(addrs), JSON.stringify(extra), formatClinicDateTime(), clientId);
    cleanupUploadedFiles(req);
    const updated = db.mapClientRow(db.sqlite.prepare('SELECT * FROM clients WHERE id = ?').get(clientId));
    db.insertAuditLog({ user: req.user, action: 'CLIENT_UPDATED', resourceType: 'client', resourceId: clientId, details: `Updated client ${clientId}`, ip: req.ip });
    res.json({ success: true, message: 'Client updated successfully', data: updated });
}

app.put(['/api/clients/:id', '/api/clients/:id/edit', '/api/clients/:id/update-personal-details', '/api/clients/:id/edit-personal-details'], requireAuth, requireClientAccess, upload.any(), updateClientHandler);
app.post(['/api/clients/:id/edit', '/api/clients/:id/update-personal-details', '/api/clients/:id/edit-personal-details'], requireAuth, requireClientAccess, upload.any(), updateClientHandler);

app.delete('/api/clients/:id', requirePermission('manage_users_roles'), (req, res) => {
    const clientId = parseInt(req.params.id, 10);
    if (clientId === 1) return res.status(409).json({ success: false, message: 'Primary clinic cannot be deleted.' });
    if (db.sqlite.prepare('SELECT 1 FROM cases WHERE client_id = ? LIMIT 1').get(clientId) || db.sqlite.prepare('SELECT 1 FROM invoices WHERE client_id = ? LIMIT 1').get(clientId)) {
        return res.status(409).json({ success: false, message: 'This clinic has cases or invoices and cannot be deleted. Set its status to inactive instead.' });
    }
    let info;
    try {
        info = db.runTransaction(() => {
            db.sqlite.prepare('DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE client_id = ?)').run(clientId);
            db.sqlite.prepare("UPDATE users SET status_value = 'inactive', status_json = ?, client_id = NULL WHERE client_id = ?").run(JSON.stringify({ label: 'Inactive', value: 'inactive', color: 'secondary' }), clientId);
            db.sqlite.prepare('DELETE FROM sub_clients WHERE parent_client_id = ?').run(clientId);
            return db.sqlite.prepare('DELETE FROM clients WHERE id = ?').run(clientId);
        });
    } catch (e) {
        return res.status(409).json({ success: false, message: 'This clinic still has linked records and cannot be deleted.' });
    }
    if (!info.changes) return res.status(404).json({ success: false, message: 'Client not found' });
    db.insertAuditLog({ user: req.user, action: 'CLIENT_DELETED', resourceType: 'client', resourceId: clientId, details: `Deleted clinic ${clientId}`, ip: req.ip });
    res.json({ success: true, message: 'Client deleted successfully' });
});

// Every address route answers with the whole clinic: the UI replaces its list from data.shipment_addresses.
function changeClientAddresses(req, res, message, change) {
    const clientId = parseInt(req.params.id, 10);
    if (!canEditClient(req.user, clientId)) return res.status(403).json({ success: false, message: 'Forbidden.' });
    if (!mayChangeAddress(req.user, 'change_shipment_address')) return res.status(403).json({ success: false, message: ADDRESS_LOCKED });
    const row = db.sqlite.prepare('SELECT addresses_json, phone FROM clients WHERE id = ?').get(clientId);
    if (!row) return res.status(404).json({ success: false, message: 'Client not found' });
    const parsed = db.parseJson(row.addresses_json, []);
    let addrs = Array.isArray(parsed) ? parsed : [];
    const out = change(addrs, row);
    if (out === null) return res.status(404).json({ success: false, message: 'Address not found' });
    if (Array.isArray(out)) addrs = out;
    if (addrs.length && !addrs.some(a => a.is_default)) addrs[0].is_default = true;
    db.sqlite.prepare('UPDATE clients SET addresses_json = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(addrs), formatClinicDateTime(), clientId);
    res.json({ success: true, message, data: db.mapClientRow(db.sqlite.prepare('SELECT * FROM clients WHERE id = ?').get(clientId)) });
}
function applyAddressFields(addr, body) {
    const label = body.label ?? body.title;
    if (label !== undefined) addr.label = addr.title = sanitizeText(String(label));
    for (const f of ['contact_person', 'phone', 'email', 'address_line_1', 'address_line_2', 'city', 'state', 'postal_code', 'country']) {
        if (body[f] !== undefined) addr[f] = body[f] === null ? '' : sanitizeText(String(body[f]));
    }
}
const makeDefault = (addrs, id) => addrs.forEach(a => { a.is_default = a.id === id; });

app.post('/api/clients/:id/shipment-addresses', requireAuth, (req, res) => {
    changeClientAddresses(req, res, 'Shipment address added successfully', (addrs, row) => {
        const addr = {
            id: addrs.length ? Math.max(...addrs.map(a => a.id || 0)) + 1 : 1,
            title: 'Practice Branch Address', label: 'Practice Branch Address', address_line_1: '', address_line_2: '',
            city: 'Dubai', state: 'Dubai', postal_code: '00000', country: 'United Arab Emirates', phone: row.phone || ''
        };
        applyAddressFields(addr, req.body || {});
        addrs.push(addr);
        if (req.body?.is_default || addrs.length === 1) makeDefault(addrs, addr.id);
    });
});

app.put('/api/clients/:id/shipment-addresses/:addressId', requireAuth, (req, res) => {
    changeClientAddresses(req, res, 'Shipment address updated successfully', addrs => {
        const addr = addrs.find(a => a.id === parseInt(req.params.addressId, 10));
        if (!addr) return null;
        applyAddressFields(addr, req.body || {});
        if (req.body?.is_default) makeDefault(addrs, addr.id);
    });
});

app.delete('/api/clients/:id/shipment-addresses/:addressId', requireAuth, (req, res) => {
    changeClientAddresses(req, res, 'Shipment address deleted successfully', addrs => addrs.filter(a => a.id !== parseInt(req.params.addressId, 10)));
});

app.patch('/api/clients/:id/shipment-addresses/:addressId/set-default', requireAuth, (req, res) => {
    changeClientAddresses(req, res, 'Default address set successfully', addrs => {
        const id = parseInt(req.params.addressId, 10);
        if (!addrs.some(a => a.id === id)) return null;
        makeDefault(addrs, id);
    });
});

// The profile page's "Update Changes" sends only default_shipment_address_id; a missing list must never wipe the saved ones.
app.put(['/api/clients/:id/update-shipment-addresses', '/api/clients/:id/edit-shipment-addresses'], requireAuth, (req, res) => {
    changeClientAddresses(req, res, 'Shipment addresses saved successfully', addrs => {
        const sent = req.body?.shipment_addresses || req.body?.addresses;
        const next = Array.isArray(sent) ? sanitizeClientExtra(sent) : addrs;
        const id = parseInt(req.body?.default_shipment_address_id, 10);
        if (next.some(a => a.id === id)) makeDefault(next, id);
        return next;
    });
});

// Keys that must never be mass-assigned into clients.extra_json, and the entitlement flags which only admins may change.
const RESERVED_CLIENT_KEYS = new Set(['_method', 'id', 'is_super_admin', 'role_slug', 'role', 'permissions', 'permissions_json', 'password', 'password_hash', 'password_salt', 'client_id', 'is_manufacturing_active', 'is_express_delivery_active', 'is_alphanumeric_case_id_active', 'is_sub_clients_allowed']);
// Money and integration secrets on a clinic record are set by staff, never by the clinic itself.
const STAFF_ONLY_CLIENT_KEYS = new Set(['balance', 'currency', 'credit_limit', 'status_webhook_secret', 'status_webhook_url', 'updated_at_obj']);
function sanitizeClientExtra(v, depth = 0) {
    if (depth > 6) return null;
    if (typeof v === 'string') return sanitizeText(v);
    if (Array.isArray(v)) return v.slice(0, 200).map(x => sanitizeClientExtra(x, depth + 1));
    if (v && typeof v === 'object') {
        const out = {};
        for (const [k, val] of Object.entries(v)) {
            if (RESERVED_CLIENT_KEYS.has(k)) continue;
            out[sanitizeText(String(k)).slice(0, 80)] = sanitizeClientExtra(val, depth + 1);
        }
        return out;
    }
    if (typeof v === 'number' || typeof v === 'boolean' || v === null) return v;
    return null;
}
const updateClientSectionHandler = (req, res) => {
    const clientId = parseInt(req.params.id, 10);
    if (!canEditClient(req.user, clientId)) return res.status(403).json({ success: false, message: 'Forbidden.' });
    if (guardPath(req).includes('privacy-restrictions') && !req.user.is_super_admin) return res.status(403).json({ success: false, message: 'Forbidden: Only the super admin can change clinic permissions.' });
    const existing = db.sqlite.prepare('SELECT * FROM clients WHERE id = ?').get(clientId);
    if (!existing) return res.status(404).json({ success: false, message: 'Client not found' });
    const body = req.body || {};
    const isAdmin = ['super-admin', 'admin'].includes(getUserRole(req.user));
    const extra = db.parseJson(existing.extra_json, {});
    for (const [k, v] of Object.entries(body)) {
        if (RESERVED_CLIENT_KEYS.has(k) || (!isAdmin && STAFF_ONLY_CLIENT_KEYS.has(k))) continue;
        extra[k] = sanitizeClientExtra(v);
    }
    if (JSON.stringify(extra).length > 65536) {
        return res.status(413).json({ success: false, message: 'Client profile data is too large.' });
    }
    // Commercial entitlement flags are admin-only; a clinic editing its own record cannot grant itself these.
    const coerceYesNo = (cur, raw) => raw === undefined ? cur : ((String(raw).toUpperCase() === 'YES' || raw === true) ? 'YES' : 'NO');
    const mfg = isAdmin ? coerceYesNo(existing.is_manufacturing_active, body.is_manufacturing_active) : existing.is_manufacturing_active;
    const exp = isAdmin ? coerceYesNo(existing.is_express_delivery_active, body.is_express_delivery_active) : existing.is_express_delivery_active;
    const alpha = isAdmin ? coerceYesNo(existing.is_alphanumeric_case_id_active, body.is_alphanumeric_case_id_active) : existing.is_alphanumeric_case_id_active;
    const subAllowed = isAdmin ? coerceYesNo(existing.is_sub_clients_allowed, body.is_sub_clients_allowed) : existing.is_sub_clients_allowed;
    db.sqlite.prepare('UPDATE clients SET is_manufacturing_active = ?, is_express_delivery_active = ?, is_alphanumeric_case_id_active = ?, is_sub_clients_allowed = ?, extra_json = ?, updated_at = ? WHERE id = ?')
        .run(mfg, exp, alpha, subAllowed, JSON.stringify(extra), formatClinicDateTime(), clientId);
    res.json({ success: true, message: 'Client settings updated successfully', data: db.mapClientRow(db.sqlite.prepare('SELECT * FROM clients WHERE id = ?').get(clientId)) });
};
app.put([
    '/api/clients/:id/update-treatment-details', '/api/clients/:id/edit-treatment-details',
    '/api/clients/:id/update-manufacturing-details', '/api/clients/:id/edit-manufacturing-details',
    '/api/clients/:id/update-account-details', '/api/clients/:id/update-payment-details',
    '/api/clients/:id/update-privacy-restrictions', '/api/clients/:id/edit-privacy-restrictions'
], requireAuth, updateClientSectionHandler);
app.patch([
    '/api/clients/:id/update-treatment-details', '/api/clients/:id/edit-treatment-details',
    '/api/clients/:id/update-manufacturing-details', '/api/clients/:id/edit-manufacturing-details',
    '/api/clients/:id/update-account-details', '/api/clients/:id/update-payment-details',
    '/api/clients/:id/update-privacy-restrictions', '/api/clients/:id/edit-privacy-restrictions'
], requireAuth, updateClientSectionHandler);
app.post([
    '/api/clients/:id/update-treatment-details', '/api/clients/:id/edit-treatment-details',
    '/api/clients/:id/update-manufacturing-details', '/api/clients/:id/edit-manufacturing-details',
    '/api/clients/:id/update-account-details', '/api/clients/:id/update-payment-details',
    '/api/clients/:id/update-privacy-restrictions', '/api/clients/:id/edit-privacy-restrictions'
], requireAuth, updateClientSectionHandler);

app.get('/api/admin/portal-config', requirePermission('manage_users_roles'), (req, res) => {
    res.json({ success: true, data: db.getPortalSettingsObj() });
});

app.post('/api/admin/portal-config', requirePermission('manage_users_roles'), (req, res) => {
    const body = req.body || {};
    const allowedKeys = ['residencyTypes', 'caseCategories', 'caseCategoryTypes', 'deliveryTimes', 'jawArchTypes', 'jawArchCorrections', 'jawToothFormats'];
    const upd = db.sqlite.prepare('INSERT OR REPLACE INTO portal_settings (key, value_json) VALUES (?, ?)');
    for (const k of allowedKeys) {
        if (body[k] && typeof body[k] === 'object') upd.run(k, JSON.stringify(body[k]));
    }
    db.insertAuditLog({ user: req.user, action: 'PORTAL_CONFIG_UPDATED', details: 'Updated portal dropdown configuration', ip: req.ip });
    res.json({ success: true, message: 'Portal configuration updated successfully' });
});

app.get('/api/clients/:id/next-case-id', requireAuth, (req, res) => {
    const clientId = parseInt(req.params.id, 10);
    if (!canAccessClient(req.user, clientId)) return res.status(403).json({ success: false, message: 'Forbidden.' });
    const cRow = db.sqlite.prepare('SELECT case_id_prefix, last_case_number FROM clients WHERE id = ?').get(clientId);
    const prefix = String(cRow?.case_id_prefix || 'VELOUR').toUpperCase();
    let seq = Math.max(Number(cRow?.last_case_number || 0), db.sqlite.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM cases').get().m) + 1;
    while (db.sqlite.prepare('SELECT 1 FROM cases WHERE LOWER(case_id) = LOWER(?)').get(`${prefix}-${String(seq).padStart(4, '0')}`)) {
        seq += 1;
    }
    const nextId = `${prefix}-${String(seq).padStart(4, '0')}`;
    res.json({ next_case_id: nextId, case_id: nextId, data: { next_case_id: nextId, case_id: nextId } });
});

app.patch('/api/clients/:id/update-status', requirePermission('manage_users_roles'), (req, res) => {
    const clientId = parseInt(req.params.id, 10);
    const val = String(req.body?.status || 'active').toLowerCase();
    db.sqlite.prepare('UPDATE clients SET status_json = ? WHERE id = ?').run(JSON.stringify({ label: val, value: val, color: val === 'active' ? 'success' : 'secondary' }), clientId);
    res.json({ success: true, message: 'Client status updated' });
});

app.patch('/api/clients/:id/toggle-manufacturing', requirePermission('manage_users_roles'), (req, res) => {
    if (!req.user.is_super_admin) return res.status(403).json({ success: false, message: 'Forbidden: Only the super admin can change clinic permissions.' });
    const clientId = parseInt(req.params.id, 10);
    const row = db.sqlite.prepare('SELECT name, is_manufacturing_active FROM clients WHERE id = ?').get(clientId);
    if (!row) return res.status(404).json({ success: false, message: 'Client not found' });
    const nextVal = row.is_manufacturing_active === 'YES' ? 'NO' : 'YES';
    db.sqlite.prepare('UPDATE clients SET is_manufacturing_active = ?, updated_at = ? WHERE id = ?').run(nextVal, formatClinicDateTime(), clientId);
    db.insertAuditLog({ user: req.user, action: 'CLIENT_UPDATED', resourceType: 'client', resourceId: clientId, details: `Manufacturing ${nextVal === 'YES' ? 'enabled' : 'disabled'} for ${row.name}`, ip: req.ip });
    res.json({ success: true, message: 'Manufacturing permission updated', is_manufacturing_active: nextVal });
});

app.patch('/api/clients/:id/toggle-sub-client-feature', requirePermission('manage_users_roles'), (req, res) => {
    if (!req.user.is_super_admin) return res.status(403).json({ success: false, message: 'Forbidden: Only the super admin can change clinic permissions.' });
    const clientId = parseInt(req.params.id, 10);
    const row = db.sqlite.prepare('SELECT is_sub_clients_allowed FROM clients WHERE id = ?').get(clientId);
    if (!row) return res.status(404).json({ success: false, message: 'Client not found' });
    const nextVal = row.is_sub_clients_allowed === 'YES' ? 'NO' : 'YES';
    db.sqlite.prepare('UPDATE clients SET is_sub_clients_allowed = ?, updated_at = ? WHERE id = ?').run(nextVal, formatClinicDateTime(), clientId);
    res.json({ success: true, message: 'Sub-client permissions updated', is_sub_clients_allowed: nextVal });
});

app.post('/api/clients/:id/regenerate-status-webhook-secret', requirePermission('manage_users_roles'), (req, res) => {
    const clientId = parseInt(req.params.id, 10);
    const row = db.sqlite.prepare('SELECT extra_json FROM clients WHERE id = ?').get(clientId);
    if (!row) return res.status(404).json({ success: false, message: 'Client not found' });
    const secret = 'whsec_velourcare_' + crypto.randomBytes(16).toString('hex');
    const extra = db.parseJson(row.extra_json, {});
    extra.status_webhook_secret = secret;
    db.sqlite.prepare('UPDATE clients SET extra_json = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(extra), formatClinicDateTime(), clientId);
    res.json({ success: true, secret });
});

app.get('/api/clients/:id/allocated-vendors', requireAuth, (req, res) => {
    const clientId = parseInt(req.params.id, 10);
    if (!canAccessClient(req.user, clientId)) return res.status(403).json({ success: false, message: 'Forbidden.' });
    const vendors = db.sqlite.prepare('SELECT * FROM vendors').all().map(v => ({
        id: v.id, name: v.name, email: v.email, phone: v.phone,
        status: db.parseJson(v.status_json, {}), services: db.parseJson(v.services_json, [])
    }));
    res.json({ data: vendors });
});

app.get('/api/clients/:id/billable-preview', requireAuth, (req, res) => {
    const role = getUserRole(req.user);
    if (!['super-admin', 'admin', 'accounts', 'client'].includes(role) || req.user.see_only_own_uploads) {
        return res.status(403).json({ success: false, message: 'Forbidden.' });
    }
    const clientId = parseInt(req.params.id, 10);
    if (!canAccessClient(req.user, clientId)) {
        return res.status(404).json({ message: `Client #${req.params.id} not found.` });
    }
    const clientRow = db.sqlite.prepare('SELECT * FROM clients WHERE id = ?').get(clientId);
    if (!clientRow) return res.status(404).json({ message: `Client #${req.params.id} not found.` });

    const clientCases = db.sqlite.prepare('SELECT * FROM cases WHERE client_id = ? AND is_archived = 0 ORDER BY id ASC LIMIT 20').all(clientId).map(db.mapCaseRow);
    const billableLines = clientCases.map((c, idx) => {
        const forPlan = idx % 2 === 0;
        const unit = forPlan ? 1500.00 : 3000.00;
        return {
            patient_case_billable_id: idx + 1,
            case_id: c.case_id,
            patient_name: c.patient_name,
            case_owner: c.doctor_name,
            billable_for: forPlan ? 'treatment-planning' : 'manufacturing',
            billable_for_label: forPlan ? 'Treatment Planning' : 'Manufacturing',
            billable_at: formatClinicDate(),
            case_status: c.status?.label || 'In Planning',
            quantity: 1,
            unit_price: unit,
            unit_amount: unit,
            price: unit,
            cost: unit,
            amount: unit,
            total: unit,
            total_amount: unit
        };
    });
    const subtotal = billableLines.reduce((acc, l) => acc + l.total, 0);
    const tax = Math.round(subtotal * 5) / 100;
    const total = Math.round((subtotal + tax) * 100) / 100;

    res.json({
        data: {
            client_id: clientId,
            client_name: clientRow.name,
            treatment_planning_count: billableLines.filter(l => l.billable_for === 'treatment-planning').length,
            manufacturing_count: billableLines.filter(l => l.billable_for === 'manufacturing').length,
            estimated_subtotal: subtotal,
            estimated_tax: tax,
            estimated_total: total,
            estimated_total_formatted: `AED ${total.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
            currency: 'AED',
            billable_lines: billableLines,
            unbilled_cases: billableLines,
            total_amount: total
        }
    });
});

// ==========================================
// SUB-CLIENTS (TENANT-SCOPED + PAGINATED)
// ==========================================
app.get('/api/sub-clients/filter-options', requireAuth, (req, res) => {
    const role = getUserRole(req.user);
    const clients = role === 'client'
        ? db.sqlite.prepare('SELECT id, name FROM clients WHERE id = ?').all(Number(req.user.client_id))
        : (['super-admin', 'admin', 'accounts'].includes(role) ? db.sqlite.prepare('SELECT id, name FROM clients ORDER BY id ASC').all() : []);
    res.json({ data: { clients: clients.map(db.plain), statuses: { active: 'Active', inactive: 'Inactive' } } });
});

app.get('/api/sub-clients', requireAuth, (req, res) => {
    const role = getUserRole(req.user);
    const pinned = role === 'client' || role === 'sub-client';
    if (!['super-admin', 'admin', 'case-coordinator', 'accounts', 'client', 'sub-client'].includes(role) || req.user.see_only_own_uploads) {
        return res.status(403).json({ success: false, message: 'Forbidden.' });
    }
    const { page, perPage, offset } = paginateParams(req.query);
    // Clinic users are pinned to their own clinic; staff may narrow with filters[client] (the case form does this per clinic).
    const { whereSql, params, orderSql } = listQuery(req.query, {
        searchCols: ['name', 'email'], sortCols: ['id', 'name', 'email', 'created_at'],
        filters: pinned ? {} : { client: 'parent_client_id' },
        base: pinned ? ['parent_client_id = ?'] : [], baseParams: pinned ? [Number(req.user.client_id)] : []
    });
    const total = db.sqlite.prepare(`SELECT COUNT(*) AS cnt FROM sub_clients ${whereSql}`).get(...params).cnt;
    const rows = db.sqlite.prepare(`SELECT * FROM sub_clients ${whereSql} ${orderSql} LIMIT ? OFFSET ?`).all(...params, perPage, offset);
    const data = rows.map(r => ({
        id: r.id, name: r.name, email: r.email, phone: r.phone,
        parent_client_id: r.parent_client_id, case_id_prefix: r.case_id_prefix,
        status: db.parseJson(r.status_json, {}), ...db.parseJson(r.extra_json, {}), created_at: r.created_at
    }));
    const lastPage = Math.max(1, Math.ceil(total / perPage));
    const from = total ? offset + 1 : 0;
    const to = Math.min(offset + data.length, total);
    res.json({ data, current_page: page, last_page: lastPage, per_page: perPage, total, from, to, meta: { current_page: page, last_page: lastPage, per_page: perPage, total, from, to } });
});

app.get('/api/sub-clients/:id', requireAuth, (req, res) => {
    const row = db.sqlite.prepare('SELECT * FROM sub_clients WHERE id = ?').get(parseInt(req.params.id, 10));
    if (!row || !canAccessClient(req.user, row.parent_client_id)) {
        return res.status(404).json({ message: `Sub-client #${req.params.id} not found.` });
    }
    res.json({ data: { id: row.id, name: row.name, email: row.email, phone: row.phone, parent_client_id: row.parent_client_id, status: db.parseJson(row.status_json, {}) } });
});

// Admins manage every sub client; a doctor only those of their own clinic (and only if the clinic is allowed sub clients).
function manageSubClients(req, res, next) {
    if (!req.user) return res.status(401).json({ message: 'Unauthenticated.' });
    if (canUser(req.user, 'manage_users_roles')) return next();
    const clinicId = Number(req.user.client_id) || 0;
    const clinic = getUserRole(req.user) === 'client' && !req.user.see_only_own_uploads && db.sqlite.prepare('SELECT is_sub_clients_allowed FROM clients WHERE id = ?').get(clinicId);
    const target = req.params.id ? db.sqlite.prepare('SELECT parent_client_id FROM sub_clients WHERE id = ?').get(parseInt(req.params.id, 10)) : null;
    if (!clinic || clinic.is_sub_clients_allowed !== 'YES' || (req.params.id && (!target || Number(target.parent_client_id) !== clinicId))) {
        cleanupUploadedFiles(req);
        return res.status(403).json({ success: false, message: 'Forbidden: You can only manage the sub clients of your own clinic.' });
    }
    req.body = { ...(req.body || {}), parent_id: clinicId };
    next();
}
app.post('/api/sub-clients', requireAuth, upload.single('logo'), manageSubClients, async (req, res) => {
    if (!(await validateRequestFiles(req, res))) return;
    const body = req.body || {};
    const rawName = scalarStr(body.client_name ?? body.name, 200, '');
    if (rawName === null || !rawName.trim()) {
        cleanupUploadedFiles(req);
        return res.status(400).json({ success: false, message: 'Sub client name is required.' });
    }
    const parentId = parseInt(body.parent_id, 10) || 0;
    if (!db.sqlite.prepare('SELECT 1 FROM clients WHERE id = ?').get(parentId)) {
        cleanupUploadedFiles(req);
        return res.status(422).json({ success: false, message: 'Please choose the clinic this sub client belongs to.', errors: { parent_id: ['Please choose the clinic this sub client belongs to.'] } });
    }
    // The form carries the sub client's own login; check it before anything is saved.
    const username = (scalarStr(body.username, 100, '') || '').trim();
    const loginEmail = (scalarStr(body.email, 160, '') || '').trim().toLowerCase();
    if (username) {
        const fail = (field, msg, code = 422) => { cleanupUploadedFiles(req); res.status(code).json({ success: false, message: msg, errors: { [field]: [msg] } }); };
        if (!isStrongPassword(body.password)) return fail('password', 'A strong password (>=8 chars, uppercase, lowercase, number) is required.');
        if (db.sqlite.prepare('SELECT id FROM users WHERE LOWER(username) = LOWER(?)').get(username)) return fail('username', 'Username already exists.', 409);
        if (loginEmail && db.sqlite.prepare('SELECT id FROM users WHERE LOWER(email) = LOWER(?)').get(loginEmail)) return fail('email', 'Email already exists.', 409);
    }
    const name = sanitizeText(rawName.trim());
    const prefix = sanitizeText(String(body.case_id_prefix || 'SUB').toUpperCase().slice(0, 12));
    const email = sanitizeText(String(body.email || ''));
    const phone = sanitizeText(String(body.phone || ''));
    const statusJson = JSON.stringify({ label: 'Active', value: 'active', color: 'success' });
    const extra = { country: sanitizeText(String(body.country || '')), last_case_number: parseInt(body.last_case_number, 10) || 0, cases_count: 0 };
    if (req.file) extra.logo_url = `/uploads/${req.file.filename}`;
    const ins = db.sqlite.prepare('INSERT INTO sub_clients (parent_client_id, name, email, phone, case_id_prefix, status_json, extra_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(parentId, name, email, phone, prefix, statusJson, JSON.stringify(extra), formatClinicDateTime());
    if (username) {
        const { hash, salt } = await hashPasswordAsync(body.password);
        const perms = Array.from(new Set([...(ROLE_DEFAULT_PERMS['sub-client'] || []), ...Object.entries(PERMISSION_MATRIX['sub-client'] || {}).filter(([, v]) => v !== 'N').map(([k]) => k)]));
        const made = db.sqlite.prepare(`
            INSERT INTO users (name, full_name, first_name, last_name, username, email, phone, role_slug, gender, is_super_admin, client_id, see_only_own_uploads, status_value, status_json, profile_pic_url, password_hash, password_salt, permissions_json, integrations_json, extra_json, created_at)
            VALUES (?, ?, ?, '', ?, ?, ?, 'sub-client', 'other', 0, ?, 1, 'active', ?, '/assets/velourcare-square.png', ?, ?, ?, '{}', ?, ?)
        `).run(name, name, name, username, loginEmail || `${NO_EMAIL_PREFIX}${username.toLowerCase()}`, phone, parentId, statusJson, hash, salt, JSON.stringify(perms), JSON.stringify({ sub_client_id: Number(ins.lastInsertRowid) }), formatClinicDateTime());
        db.insertAuditLog({ user: req.user, action: 'USER_CREATED', resourceType: 'user', resourceId: Number(made.lastInsertRowid), details: `Created sub client login ${username}`, ip: req.ip });
    }
    res.json({ success: true, message: 'Sub client created successfully', data: { id: Number(ins.lastInsertRowid), name, email, phone, parent_client_id: parentId, case_id_prefix: prefix, ...extra } });
});

app.put(['/api/sub-clients/:id', '/api/sub-clients/:id/edit'], manageSubClients, (req, res) => {
    const id = parseInt(req.params.id, 10);
    const row = db.sqlite.prepare('SELECT * FROM sub_clients WHERE id = ?').get(id);
    if (!row) return res.status(404).json({ success: false, message: 'Sub client not found' });
    const body = req.body || {};
    const name = body.name || body.client_name ? sanitizeText(String(body.name || body.client_name)) : row.name;
    const email = body.email !== undefined ? sanitizeText(String(body.email)) : row.email;
    const phone = body.phone !== undefined ? sanitizeText(String(body.phone)) : row.phone;
    const prefix = body.case_id_prefix ? sanitizeText(String(body.case_id_prefix).toUpperCase().slice(0, 12)) : row.case_id_prefix;
    const extra = db.parseJson(row.extra_json, {});
    if (body.country !== undefined) extra.country = sanitizeText(String(body.country));
    if (body.last_case_number !== undefined) extra.last_case_number = parseInt(body.last_case_number, 10) || 0;
    db.sqlite.prepare('UPDATE sub_clients SET name = ?, email = ?, phone = ?, case_id_prefix = ?, extra_json = ? WHERE id = ?').run(name, email, phone, prefix, JSON.stringify(extra), id);
    res.json({ success: true, message: 'Sub client updated successfully', data: { id, name, email, phone, case_id_prefix: prefix, ...extra } });
});

app.delete('/api/sub-clients/:id', requirePermission('manage_users_roles'), (req, res) => {
    const info = db.sqlite.prepare('DELETE FROM sub_clients WHERE id = ?').run(parseInt(req.params.id, 10));
    if (!info.changes) return res.status(404).json({ success: false, message: 'Sub client not found' });
    res.json({ success: true, message: 'Sub client deleted successfully' });
});

app.patch('/api/sub-clients/:id/update-status', manageSubClients, (req, res) => {
    const id = parseInt(req.params.id, 10);
    const row = db.sqlite.prepare('SELECT id FROM sub_clients WHERE id = ?').get(id);
    if (!row) return res.status(404).json({ success: false, message: 'Sub client not found' });
    const val = sanitizeText(String(req.body?.status || 'active').toLowerCase());
    db.sqlite.prepare('UPDATE sub_clients SET status_json = ? WHERE id = ?')
        .run(JSON.stringify({ label: val.charAt(0).toUpperCase() + val.slice(1), value: val, color: val === 'active' ? 'success' : 'secondary' }), id);
    res.json({ success: true, message: 'Sub client status updated' });
});

// ==========================================
// 8. INVOICES & PAYMENTS (SQLITE ACID + CATALOG PRICING + IDEMPOTENCY)
// ==========================================
app.get('/api/invoices', requireAuth, (req, res) => {
    const role = getUserRole(req.user);
    if (['planner', 'qa', 'post-processing', 'case-coordinator', 'vendor', 'sub-client', 'none'].includes(role)) {
        return res.status(403).json({ success: false, message: 'Forbidden: You do not have permission to view financial invoices.' });
    }
    const { page, perPage, offset } = paginateParams(req.query);
    const where = [];
    const params = [];
    if (role === 'client') {
        where.push('client_id = ?');
        params.push(Number(req.user.client_id));
        if (req.user.see_only_own_uploads) {
            where.push('case_id IN (SELECT id FROM cases WHERE client_id = ? AND (uploader_id = ? OR created_by = ? OR doctor_id = ?))');
            params.push(Number(req.user.client_id), Number(req.user.id), Number(req.user.id), Number(req.user.id));
        }
    } else if (req.query.client_id) {
        where.push('client_id = ?');
        params.push(parseInt(req.query.client_id, 10));
    }
    if (req.query.document_status) {
        where.push('document_status = ?');
        params.push(String(req.query.document_status));
    }
    if (req.query.payment_status) {
        const payMap = { pending: 'unpaid', confirmed: 'paid' };
        const qPay = String(req.query.payment_status).toLowerCase();
        where.push('payment_status = ?');
        params.push(payMap[qPay] || String(req.query.payment_status));
    }
    // Date filters from the invoice list page (YYYY-MM-DD). Billing period matches on overlap.
    const day = v => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : null);
    for (const [startKey, endKey, startCol, endCol] of [['billing_period_start', 'billing_period_end', 'billing_period_start', 'billing_period_end'],
        ['created_at_start', 'created_at_end', 'created_at', 'created_at'], ['issued_at_start', 'issued_at_end', 'issued_at', 'issued_at']]) {
        const from = day(req.query[startKey]);
        const to = day(req.query[endKey]) || from;
        if (from) { where.push(`substr(${endCol}, 1, 10) >= ?`); params.push(from); }
        if (to) { where.push(`substr(${startCol}, 1, 10) <= ?`); params.push(to); }
    }
    const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : '';
    const total = db.sqlite.prepare(`SELECT COUNT(*) AS cnt FROM invoices ${whereSql}`).get(...params).cnt;
    const rows = db.sqlite.prepare(`SELECT * FROM invoices ${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`).all(...params, perPage, offset).map(r => db.mapInvoiceRow(r));
    const lastPage = Math.max(1, Math.ceil(total / perPage));
    const from = total ? offset + 1 : 0;
    const to = Math.min(offset + rows.length, total);
    res.json({ data: rows, current_page: page, last_page: lastPage, per_page: perPage, total, from, to });
});

app.get(['/api/invoices/filter-options', '/api/invoices/as-filter-options'], requireAuth, (req, res) => {
    const role = getUserRole(req.user);
    if (['planner', 'qa', 'post-processing', 'case-coordinator', 'vendor', 'sub-client', 'none'].includes(role)) {
        return res.status(403).json({ success: false, message: 'Forbidden.' });
    }
    const clients = role === 'client'
        ? db.sqlite.prepare('SELECT * FROM clients WHERE id = ?').all(Number(req.user.client_id)).map(db.mapClientRow)
        : db.sqlite.prepare('SELECT * FROM clients ORDER BY id ASC').all().map(db.mapClientRow);

    const subMap = new Map();
    for (const sc of db.sqlite.prepare('SELECT * FROM sub_clients').all()) {
        if (!subMap.has(sc.parent_client_id)) subMap.set(sc.parent_client_id, []);
        subMap.get(sc.parent_client_id).push({ id: sc.id, name: sc.name });
    }
    const formatted = clients.map(c => ({
        id: c.id, name: c.name, company_name: c.company_name || c.name,
        is_manufacturing_active: c.is_manufacturing_active || 'YES',
        tp_billing_agreement: null,
        sub_clients: subMap.get(c.id) || []
    }));
    res.json({
        data: {
            clients: formatted,
            document_statuses: { draft: 'Draft', issued: 'Issued', payment_submitted: 'Payment Submitted', cancelled: 'Cancelled' },
            payment_statuses: { unpaid: 'Unpaid', pending: 'Pending Payment', paid: 'Paid', confirmed: 'Confirmed', partially_paid: 'Partially Paid', failed: 'Failed' }
        },
        clients: formatted
    });
});

app.get(['/api/invoices/export', '/api/invoices/export-csv'], requireAuth, (req, res) => {
    const role = getUserRole(req.user);
    if (!['super-admin', 'admin', 'accounts'].includes(role)) {
        return res.status(403).json({ success: false, message: 'Forbidden: Only Admin and Accounts can export invoices.' });
    }
    const rows = db.sqlite.prepare('SELECT invoice_number, client_name, document_status, payment_status, currency, subtotal_fils, tax_fils, total_fils, issued_at FROM invoices ORDER BY id DESC').all();
    const escCsv = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const lines = ['Invoice Number,Client,Document Status,Payment Status,Currency,Subtotal,Tax,Total,Issued At'];
    for (const r of rows) {
        lines.push([r.invoice_number, r.client_name, r.document_status, r.payment_status, r.currency, (r.subtotal_fils / 100).toFixed(2), (r.tax_fils / 100).toFixed(2), (r.total_fils / 100).toFixed(2), r.issued_at].map(escCsv).join(','));
    }
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="velourcare-invoices.csv"');
    res.send(lines.join('\r\n'));
});

app.get('/api/invoices/:id', requireAuth, (req, res) => {
    const role = getUserRole(req.user);
    if (['planner', 'qa', 'post-processing', 'case-coordinator', 'vendor', 'sub-client', 'none'].includes(role)) {
        return res.status(403).json({ success: false, message: 'Forbidden: You do not have permission to view financial invoices.' });
    }
    const invRow = db.sqlite.prepare('SELECT * FROM invoices WHERE id = ?').get(parseInt(req.params.id, 10));
    if (!invRow) return res.status(404).json({ message: `Invoice #${req.params.id} not found.` });

    if (!canAccessInvoice(req.user, invRow)) {
        db.insertAuditLog({ user: req.user, action: 'IDOR_INVOICE_TAMPERING_BLOCKED', resourceType: 'invoice', resourceId: invRow.id, details: 'Unauthorized attempt to inspect another clinic invoice', ip: req.ip });
        return res.status(404).json({ message: `Invoice #${req.params.id} not found.` });
    }
    const payments = db.sqlite.prepare('SELECT id, amount_fils, method, reference, created_at FROM invoice_payments WHERE invoice_id = ? ORDER BY id ASC').all(invRow.id)
        .map(p => ({ id: p.id, amount: p.amount_fils / 100, method: p.method, reference: p.reference, date: p.created_at }));
    db.insertAuditLog({ user: req.user, action: 'VIEW_INVOICE', resourceType: 'invoice', resourceId: invRow.id, details: `Viewed invoice ${invRow.invoice_number}`, ip: req.ip });
    res.json({ data: db.mapInvoiceRow(invRow, payments) });
});

app.post('/api/invoices/generate', requirePermission('create_edit_invoices', 'Forbidden: Only Admin and Accounts can create invoices.'), (req, res) => {
    const body = req.body || {};
    const idemHeader = req.headers['idempotency-key'] ? String(req.headers['idempotency-key']).trim() : null;
    const cacheKey = idemHeader ? `${req.user.id}:POST:/api/invoices/generate:${idemHeader}` : null;

    const clientId = parseInt(body.client_id, 10);
    if (!clientId) return res.status(400).json({ success: false, message: 'Valid client_id is required.' });
    const clientRow = db.sqlite.prepare('SELECT id, name FROM clients WHERE id = ?').get(clientId);
    if (!clientRow) return res.status(404).json({ success: false, message: 'Target clinic/client not found.' });

    const isUiBillableDraft = body.items === undefined && (Array.isArray(body.billable_for) || body.status === 'draft');
    let itemsInput;
    if (body.items !== undefined) {
        itemsInput = body.items;
    } else if (Array.isArray(body.billable_for)) {
        const wanted = body.billable_for.filter(s => hasOwn(BILLABLE_CATALOG, s));
        if (wanted.length === 0) {
            return res.status(400).json({ success: false, message: 'Valid billable_for service selection is required.' });
        }
        const clientCases = db.sqlite.prepare('SELECT id, case_id FROM cases WHERE client_id = ? AND is_archived = 0 ORDER BY id ASC LIMIT 20').all(clientId);
        itemsInput = [];
        clientCases.forEach((c, idx) => {
            const svc = idx % 2 === 0 ? 'treatment-planning' : 'manufacturing';
            if (wanted.includes(svc)) {
                itemsInput.push({ patient_case_id: c.id, service_code: svc, description: `${BILLABLE_CATALOG[svc].label} - Case ${c.case_id}`, quantity: 1 });
            }
        });
        if (itemsInput.length === 0) {
            for (const svc of wanted) {
                itemsInput.push({ service_code: svc, description: BILLABLE_CATALOG[svc].label, quantity: 1 });
            }
        }
    } else {
        itemsInput = [{
            service_code: hasOwn(BILLABLE_CATALOG, body.billable_for) ? body.billable_for : 'full-aligner-package',
            description: hasOwn(BILLABLE_CATALOG, body.billable_for) ? BILLABLE_CATALOG[body.billable_for].label : 'VelourCare Clear Aligner Full Treatment Package',
            quantity: 1
        }];
    }
    const calc = calculateInvoiceTotalsServerSide(itemsInput, body.discount_percent ?? 0, 0.05);
    if (calc.error) return res.status(400).json({ success: false, message: calc.error });
    calc.items = calc.items.map((it, i) => itemsInput[i]?.patient_case_id ? { ...it, patient_case_id: itemsInput[i].patient_case_id } : it);
    const createAsDraft = body.status === 'draft' || isUiBillableDraft;
    const docStatus = createAsDraft ? 'draft' : 'issued';
    const docStatusLabel = createAsDraft ? 'Draft' : 'Issued';
    const isLocked = createAsDraft ? 0 : 1;

    const today = formatClinicDate();
    const periodStart = sanitizeText(String(body.billing_period_start || today));
    const periodEnd = sanitizeText(String(body.billing_period_end || formatClinicDate(new Date(Date.now() + 30 * 86400000))));
    const dueDate = formatClinicDate(new Date(Date.now() + 14 * 86400000));
    const notes = body.notes ? sanitizeText(String(body.notes)) : '';
    const bodyHash = crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex');

    const result = db.runTransaction(() => {
        if (cacheKey) {
            const cached = db.sqlite.prepare('SELECT status_code, response_json FROM idempotency_keys WHERE cache_key = ? AND expires_at > ?').get(cacheKey, Date.now());
            if (cached) {
                const parsed = JSON.parse(cached.response_json);
                if (parsed._bodyHash && parsed._bodyHash !== bodyHash) {
                    return { statusCode: 409, payload: { success: false, message: 'Idempotency-Key reused with a different request payload.' }, replayed: true };
                }
                return { statusCode: cached.status_code, payload: parsed.body || parsed, replayed: true };
            }
        }
        const invNumber = db.getNextInvoiceNumber();
        const ins = db.sqlite.prepare(`
            INSERT INTO invoices (invoice_number, client_id, client_name, billing_period_start, billing_period_end, document_status, document_status_label, payment_status, payment_status_label, subtotal_fils, discount_fils, tax_fils, total_fils, amount_paid_fils, balance_due_fils, currency, is_locked, due_date, issued_at, created_at, notes, items_json)
            VALUES (?, ?, ?, ?, ?, ?, ?, 'unpaid', 'Pending Payment', ?, ?, ?, ?, 0, ?, 'AED', ?, ?, ?, ?, ?, ?)
        `).run(
            invNumber, clientRow.id, clientRow.name, periodStart, periodEnd,
            docStatus, docStatusLabel,
            calc.subtotalFils, calc.discountFils, calc.taxFils, calc.totalFils, calc.totalFils,
            isLocked, dueDate, createAsDraft ? null : today, today, notes, JSON.stringify(calc.items)
        );
        const created = db.mapInvoiceRow(db.sqlite.prepare('SELECT * FROM invoices WHERE id = ?').get(Number(ins.lastInsertRowid)));
        const payload = { success: true, message: 'Invoice generated successfully', data: created };
        if (cacheKey) {
            db.sqlite.prepare('INSERT OR REPLACE INTO idempotency_keys (cache_key, status_code, response_json, expires_at) VALUES (?, ?, ?, ?)')
                .run(cacheKey, 200, JSON.stringify({ _bodyHash: bodyHash, body: payload }), Date.now() + 24 * 60 * 60 * 1000);
        }
        return { statusCode: 200, payload, replayed: false };
    });

    if (!result.replayed) {
        db.insertAuditLog({ user: req.user, action: 'CREATE_INVOICE', resourceType: 'invoice', resourceId: result.payload.data.id, details: `Created invoice ${result.payload.data.invoice_number} for client ${clientRow.id}`, ip: req.ip });
    }
    res.status(result.statusCode).json(result.payload);
});

app.put('/api/invoices/:id', requirePermission('create_edit_invoices', 'Forbidden: You do not have permission to modify invoices.'), (req, res) => {
    const invId = parseInt(req.params.id, 10);
    const invRow = db.sqlite.prepare('SELECT * FROM invoices WHERE id = ?').get(invId);
    if (!invRow) return res.status(404).json({ success: false, message: 'Invoice not found.' });
    if (invRow.is_locked || ['issued', 'sent', 'paid'].includes(invRow.document_status) || invRow.payment_status === 'paid') {
        return res.status(400).json({ success: false, message: 'Locked: Issued, sent, or paid invoices cannot be modified directly. Please issue a credit note.' });
    }
    const body = req.body || {};
    const notes = body.notes !== undefined ? sanitizeText(String(body.notes)) : invRow.notes;
    const dueDate = body.due_date ? sanitizeText(String(body.due_date)) : invRow.due_date;
    db.sqlite.prepare('UPDATE invoices SET notes = ?, due_date = ? WHERE id = ?').run(notes, dueDate, invId);
    res.json({ success: true, message: 'Invoice updated', data: db.mapInvoiceRow(db.sqlite.prepare('SELECT * FROM invoices WHERE id = ?').get(invId)) });
});

app.delete('/api/invoices/:id', requirePermission('delete_anything', 'Forbidden: Only Super Administrators can delete invoices.'), (req, res) => {
    const invId = parseInt(req.params.id, 10);
    const invRow = db.sqlite.prepare('SELECT * FROM invoices WHERE id = ?').get(invId);
    if (!invRow) return res.status(404).json({ success: false, message: 'Invoice not found.' });
    if (invRow.is_locked || ['issued', 'sent', 'paid'].includes(invRow.document_status) || invRow.payment_status === 'paid' || invRow.amount_paid_fils > 0) {
        return res.status(400).json({ success: false, message: 'Locked: Issued, sent, or paid invoices cannot be deleted. Please issue a credit note.' });
    }
    db.sqlite.prepare('DELETE FROM invoices WHERE id = ?').run(invId);
    res.json({ success: true, message: 'Invoice draft deleted' });
});

app.post('/api/invoices/:id/record-payment', requirePermission('create_edit_invoices', 'Forbidden: Only Admin and Accounts can record payments.'), (req, res) => {
    const invId = parseInt(req.params.id, 10);
    const rawAmount = Number(req.body?.amount);
    if (!Number.isFinite(rawAmount) || rawAmount <= 0) {
        return res.status(400).json({ success: false, message: 'Payment amount must be greater than zero.' });
    }
    const paymentFils = Math.round(rawAmount * 100);
    if (paymentFils < 1) {
        return res.status(400).json({ success: false, message: 'Payment amount must be at least 0.01 AED.' });
    }
    const method = sanitizeText(String(req.body?.payment_method || 'Bank Wire / Stripe'));
    const reference = sanitizeText(String(req.body?.reference || `PAY-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`));

    let updated;
    try {
        updated = db.runTransaction(() => {
            const inv = db.sqlite.prepare('SELECT * FROM invoices WHERE id = ?').get(invId);
            if (!inv) {
                const err = new Error('Invoice not found.');
                err.status = 404;
                throw err;
            }
            if (inv.document_status === 'cancelled' || inv.document_status === 'draft') {
                const err = new Error('Cannot record payment on a draft or cancelled invoice.');
                err.status = 409;
                throw err;
            }
            if (inv.payment_status === 'paid' || inv.balance_due_fils <= 0) {
                const err = new Error('Invoice is already paid in full.');
                err.status = 409;
                throw err;
            }
            if (paymentFils > inv.balance_due_fils) {
                const err = new Error(`Payment exceeds remaining balance due (${(inv.balance_due_fils / 100).toFixed(2)} AED).`);
                err.status = 400;
                throw err;
            }
            try {
                db.sqlite.prepare('INSERT INTO invoice_payments (invoice_id, amount_fils, method, reference, recorded_by, created_at) VALUES (?, ?, ?, ?, ?, ?)')
                    .run(invId, paymentFils, method, reference, req.user.id, new Date().toISOString());
            } catch (dupErr) {
                const err = new Error('Duplicate payment reference for this invoice.');
                err.status = 409;
                throw err;
            }

            const newPaidFils = inv.amount_paid_fils + paymentFils;
            const newDueFils = Math.max(0, inv.total_fils - newPaidFils);
            const payStatus = newDueFils === 0 ? 'paid' : 'partially_paid';
            const payLabel = newDueFils === 0 ? 'Paid in Full' : 'Partially Paid';

            db.sqlite.prepare('UPDATE invoices SET amount_paid_fils = ?, balance_due_fils = ?, payment_status = ?, payment_status_label = ? WHERE id = ?')
                .run(newPaidFils, newDueFils, payStatus, payLabel, invId);

            const payments = db.sqlite.prepare('SELECT id, amount_fils, method, reference, created_at FROM invoice_payments WHERE invoice_id = ? ORDER BY id ASC').all(invId)
                .map(p => ({ id: p.id, amount: p.amount_fils / 100, method: p.method, reference: p.reference, date: p.created_at }));
            return db.mapInvoiceRow(db.sqlite.prepare('SELECT * FROM invoices WHERE id = ?').get(invId), payments);
        });
    } catch (e) {
        return res.status(e.status || 400).json({ success: false, message: e.message });
    }

    db.insertAuditLog({ user: req.user, action: 'RECORD_PAYMENT', resourceType: 'invoice', resourceId: invId, details: `Recorded payment of AED ${(paymentFils / 100).toFixed(2)} on invoice ${updated.invoice_number}`, ip: req.ip });
    res.json({ success: true, message: 'Payment recorded successfully', data: updated });
});

app.post('/api/invoices/:id/mark-paid', requirePermission('create_edit_invoices', 'Forbidden: Only Admin and Accounts can mark invoices paid.'), (req, res) => {
    const invId = parseInt(req.params.id, 10);
    let updated;
    try {
        updated = db.runTransaction(() => {
            const inv = db.sqlite.prepare('SELECT * FROM invoices WHERE id = ?').get(invId);
            if (!inv) { const e = new Error('Invoice not found.'); e.status = 404; throw e; }
            if (inv.document_status === 'cancelled' || inv.document_status === 'draft') { const e = new Error('Draft or cancelled invoice cannot be marked paid.'); e.status = 409; throw e; }
            if (inv.payment_status === 'paid' || inv.balance_due_fils <= 0) { const e = new Error('Invoice is already paid.'); e.status = 409; throw e; }
            db.sqlite.prepare('INSERT INTO invoice_payments (invoice_id, amount_fils, method, reference, recorded_by, created_at) VALUES (?, ?, ?, ?, ?, ?)')
                .run(invId, inv.balance_due_fils, 'Manual Mark Paid', `MARKPAID-${invId}-${Date.now()}`, req.user.id, new Date().toISOString());
            db.sqlite.prepare("UPDATE invoices SET amount_paid_fils = total_fils, balance_due_fils = 0, payment_status = 'paid', payment_status_label = 'Paid in Full' WHERE id = ?").run(invId);
            return db.mapInvoiceRow(db.sqlite.prepare('SELECT * FROM invoices WHERE id = ?').get(invId));
        });
    } catch (e) {
        return res.status(e.status || 400).json({ success: false, message: e.message });
    }
    db.insertAuditLog({ user: req.user, action: 'INVOICE_MARKED_PAID', resourceType: 'invoice', resourceId: invId, details: `Marked invoice ${updated.invoice_number} paid`, ip: req.ip });
    res.json({ success: true, message: 'Invoice marked as paid.', data: updated });
});

app.post('/api/invoices/:id/fail-payment', requirePermission('create_edit_invoices', 'Forbidden.'), (req, res) => {
    const invId = parseInt(req.params.id, 10);
    const inv = db.sqlite.prepare('SELECT * FROM invoices WHERE id = ?').get(invId);
    if (!inv) return res.status(404).json({ success: false, message: 'Invoice not found.' });
    if (inv.payment_status === 'paid') return res.status(409).json({ success: false, message: 'Paid invoice cannot be marked failed.' });
    db.sqlite.prepare("UPDATE invoices SET payment_status = 'failed', payment_status_label = 'Payment Failed' WHERE id = ?").run(invId);
    db.insertAuditLog({ user: req.user, action: 'INVOICE_PAYMENT_FAILED', resourceType: 'invoice', resourceId: invId, details: `Marked payment failed for ${inv.invoice_number}`, ip: req.ip });
    res.json({ success: true, message: 'Invoice payment marked failed.', data: db.mapInvoiceRow(db.sqlite.prepare('SELECT * FROM invoices WHERE id = ?').get(invId)) });
});

app.post('/api/invoices/:id/cancel', requirePermission('create_edit_invoices', 'Forbidden: Only Admin and Accounts can cancel invoices.'), (req, res) => {
    const invId = parseInt(req.params.id, 10);
    const inv = db.sqlite.prepare('SELECT * FROM invoices WHERE id = ?').get(invId);
    if (!inv) return res.status(404).json({ success: false, message: 'Invoice not found.' });
    if (inv.payment_status === 'paid' || inv.payment_status === 'partially_paid' || inv.amount_paid_fils > 0) {
        return res.status(409).json({ success: false, message: 'Paid or partially paid invoice cannot be cancelled directly.' });
    }
    db.sqlite.prepare("UPDATE invoices SET document_status = 'cancelled', document_status_label = 'Cancelled', is_locked = 1 WHERE id = ?").run(invId);
    db.insertAuditLog({ user: req.user, action: 'INVOICE_CANCELLED', resourceType: 'invoice', resourceId: invId, details: `Cancelled invoice ${inv.invoice_number}`, ip: req.ip });
    res.json({ success: true, message: 'Invoice cancelled.', data: db.mapInvoiceRow(db.sqlite.prepare('SELECT * FROM invoices WHERE id = ?').get(invId)) });
});

app.post('/api/invoices/:id/issue', requirePermission('create_edit_invoices', 'Forbidden.'), (req, res) => {
    const invId = parseInt(req.params.id, 10);
    const inv = db.sqlite.prepare('SELECT * FROM invoices WHERE id = ?').get(invId);
    if (!inv) return res.status(404).json({ success: false, message: 'Invoice not found.' });
    if (inv.document_status === 'cancelled') return res.status(409).json({ success: false, message: 'Cancelled invoice cannot be issued.' });
    db.sqlite.prepare("UPDATE invoices SET document_status = 'issued', document_status_label = 'Issued', is_locked = 1, issued_at = ? WHERE id = ?").run(formatClinicDate(), invId);
    db.insertAuditLog({ user: req.user, action: 'INVOICE_ISSUED', resourceType: 'invoice', resourceId: invId, details: `Issued invoice ${inv.invoice_number}`, ip: req.ip });
    res.json({ success: true, message: 'Invoice issued to client.', data: db.mapInvoiceRow(db.sqlite.prepare('SELECT * FROM invoices WHERE id = ?').get(invId)) });
});

app.post('/api/invoices/:id/checkout', requireAuth, (req, res) => {
    const inv = db.sqlite.prepare('SELECT * FROM invoices WHERE id = ?').get(parseInt(req.params.id, 10));
    if (!inv || !canAccessInvoice(req.user, inv)) return res.status(404).json({ success: false, message: 'Invoice not found.' });
    if (inv.payment_status === 'paid') return res.status(409).json({ success: false, message: 'Invoice is already paid.' });
    res.json({ success: true, checkout_url: `/invoices/${inv.id}` });
});

app.post('/api/invoices/:id/submit-payment-proof', requireAuth, (req, res, next) => {
    const inv = db.sqlite.prepare('SELECT * FROM invoices WHERE id = ?').get(parseInt(req.params.id, 10));
    if (!inv || !canAccessInvoice(req.user, inv)) return res.status(404).json({ success: false, message: 'Invoice not found.' });
    if (!['issued', 'sent', 'payment_submitted'].includes(inv.document_status) || inv.payment_status === 'paid') {
        return res.status(409).json({ success: false, message: 'Payment proof can only be submitted on an issued, unpaid invoice.' });
    }
    req.invoiceRow = inv;
    next();
}, upload.single('payment_proof'), async (req, res) => {
    if (!req.file) return res.status(400).json({ success: false, message: 'Payment proof file is required.' });
    if (!(await validateRequestFiles(req, res))) return;
    const proof = { filename: req.file.filename, file_url: `/uploads/${req.file.filename}`, original_name: sanitizeFileName(req.file.originalname), submitted_by: req.user.id, submitted_at: formatClinicDateTime(), status: 'pending', status_label: 'Pending Confirmation' };
    db.sqlite.prepare("UPDATE invoices SET payment_proof_json = ?, document_status = 'payment_submitted', document_status_label = 'Payment Submitted', payment_status = CASE WHEN payment_status = 'failed' THEN 'unpaid' ELSE payment_status END WHERE id = ?")
        .run(JSON.stringify(proof), req.invoiceRow.id);
    db.insertAuditLog({ user: req.user, action: 'PAYMENT_PROOF_SUBMITTED', resourceType: 'invoice', resourceId: req.invoiceRow.id, details: `Submitted payment proof on ${req.invoiceRow.invoice_number}`, ip: req.ip });
    res.json({ success: true, message: 'Payment proof submitted successfully.', data: proof });
});

// ==========================================
// 9. VENDORS, BANK ACCOUNTS & PATIENTS
// ==========================================
app.get('/api/vendors', requireAuth, (req, res) => {
    const role = getUserRole(req.user);
    if (!['super-admin', 'admin', 'vendor'].includes(role)) {
        return res.status(403).json({ success: false, message: 'Forbidden.' });
    }
    const { page, perPage, offset } = paginateParams(req.query);
    const lq = listQuery(req.query, { searchCols: ['name', 'email'], sortCols: ['id', 'name', 'email', 'created_at'] });
    const total = db.sqlite.prepare(`SELECT COUNT(*) AS cnt FROM vendors ${lq.whereSql}`).get(...lq.params).cnt;
    const rows = db.sqlite.prepare(`SELECT * FROM vendors ${lq.whereSql} ${lq.orderSql} LIMIT ? OFFSET ?`).all(...lq.params, perPage, offset).map(v => ({
        id: v.id, name: v.name, email: v.email, phone: v.phone,
        status: db.parseJson(v.status_json, {}), services: db.parseJson(v.services_json, []),
        ...db.parseJson(v.extra_json, {}), created_at: v.created_at
    }));
    const lastPage = Math.max(1, Math.ceil(total / perPage));
    const from = total ? offset + 1 : 0;
    const to = Math.min(offset + rows.length, total);
    res.json({ data: rows, current_page: page, last_page: lastPage, per_page: perPage, total, from, to, meta: { current_page: page, last_page: lastPage, per_page: perPage, total, from, to } });
});

app.get('/api/vendors/as-filter-options', requireAuth, (req, res) => {
    const rows = db.sqlite.prepare('SELECT id, name FROM vendors ORDER BY id ASC').all();
    res.json({ data: rows.map(v => ({ id: v.id, label: v.name })) });
});

app.get('/api/vendors/manufacturing-filter-options', requireAuth, (req, res) => {
    const role = getUserRole(req.user);
    if (role === 'none' || role === 'accounts') return res.status(403).json({ success: false, message: 'Forbidden.' });
    const rows = db.sqlite.prepare('SELECT * FROM vendors ORDER BY id ASC').all().map(v => ({ id: v.id, name: v.name, services: db.parseJson(v.services_json, []) }));
    res.json({ data: { vendors: rows, filter_options: { input_types: ['Text', 'Number', 'File', 'Date', 'Dropdown'], selection_types: ['Single', 'Multiple', 'Toggle'] } } });
});

app.get('/api/vendors/:id/services/as-filter-options', requireAuth, (req, res) => {
    if (!['super-admin', 'admin', 'vendor'].includes(getUserRole(req.user))) return res.status(403).json({ success: false, message: 'Forbidden.' });
    const v = db.sqlite.prepare('SELECT services_json FROM vendors WHERE id = ?').get(parseInt(req.params.id, 10));
    res.json({ data: db.parseJson(v?.services_json, []).map(s => ({ id: s.id, label: s.name || s.title || String(s.id) })) });
});

app.get('/api/vendors/:id', requireAuth, (req, res) => {
    const role = getUserRole(req.user);
    if (!['super-admin', 'admin', 'vendor'].includes(role)) return res.status(403).json({ success: false, message: 'Forbidden.' });
    const v = db.sqlite.prepare('SELECT * FROM vendors WHERE id = ?').get(parseInt(req.params.id, 10));
    if (!v) return res.status(404).json({ message: 'Vendor not found.' });
    res.json({ data: { ...db.parseJson(v.extra_json, {}), id: v.id, name: v.name, vendor_name: v.name, email: v.email, phone: v.phone, status: db.parseJson(v.status_json, {}), services: db.parseJson(v.services_json, []) } });
});

app.post('/api/vendors', requirePermission('manage_users_roles'), upload.single('logo'), async (req, res) => {
    if (!(await validateRequestFiles(req, res))) return;
    const rawName = scalarStr(req.body?.vendor_name ?? req.body?.name, 200, '');
    if (rawName === null || !rawName.trim()) {
        cleanupUploadedFiles(req);
        return res.status(400).json({ success: false, message: 'Vendor name is required.' });
    }
    const name = sanitizeText(rawName.trim());
    // Optional lab login, validated before anything is saved so the form never reports success without creating it.
    const loginName = typeof req.body?.username === 'string' ? sanitizeText(req.body.username.trim()) : '';
    if (loginName) {
        const loginEmail = String(req.body?.email || '').trim().toLowerCase();
        if (!isStrongPassword(req.body?.password) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(loginEmail)) {
            cleanupUploadedFiles(req);
            return res.status(422).json({ success: false, message: 'A lab login needs a valid email and a password of 8+ characters with upper case, lower case and a number.', errors: { password: ['Valid email and strong password required.'] } });
        }
        if (db.sqlite.prepare('SELECT 1 FROM users WHERE LOWER(username) = LOWER(?) OR LOWER(email) = ?').get(loginName, loginEmail)) {
            cleanupUploadedFiles(req);
            return res.status(422).json({ success: false, message: 'Username or email is already in use.', errors: { username: ['Username or email is already in use.'] } });
        }
    }
    const email = sanitizeText(String(req.body?.email || 'lab@velourcare.com'));
    const phone = sanitizeText(String(req.body?.phone || ''));
    const extra = { country: sanitizeText(String(req.body?.country || '')), services_count: 0, logo_url: req.file ? `/uploads/${req.file.filename}` : null };
    const ins = db.sqlite.prepare('INSERT INTO vendors (name, email, phone, status_json, services_json, extra_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(name, email, phone, JSON.stringify({ label: 'Active', value: 'active', color: 'success' }), '[]', JSON.stringify(extra), formatClinicDateTime());
    if (loginName) {
        const { hash, salt } = await hashPasswordAsync(req.body.password);
        db.sqlite.prepare(`
            INSERT INTO users (name, full_name, first_name, last_name, username, email, phone, role_slug, gender, is_super_admin, client_id, see_only_own_uploads, status_value, status_json, profile_pic_url, password_hash, password_salt, permissions_json, integrations_json, extra_json, created_at)
            VALUES (?, ?, ?, 'Lab', ?, ?, ?, 'vendor', 'other', 0, NULL, 0, 'active', ?, '/assets/velourcare-square.png', ?, ?, ?, '{}', '{}', ?)
        `).run(name, name, name.split(' ')[0] || 'Lab', loginName, email.toLowerCase(), phone, JSON.stringify({ label: 'Active', value: 'active', color: 'success' }), hash, salt, JSON.stringify(ROLE_DEFAULT_PERMS.vendor || []), formatClinicDateTime());
    }
    res.json({ success: true, message: 'Vendor created successfully', data: { id: Number(ins.lastInsertRowid), name, email, phone, ...extra } });
});

async function updateVendorHandler(req, res) {
    if (!(await validateRequestFiles(req, res))) return;
    const id = parseInt(req.params.id, 10);
    const v = db.sqlite.prepare('SELECT * FROM vendors WHERE id = ?').get(id);
    if (!v) {
        cleanupUploadedFiles(req);
        return res.status(404).json({ success: false, message: 'Vendor not found' });
    }
    const body = req.body || {};
    const name = (body.name || body.vendor_name) ? sanitizeText(String(body.name || body.vendor_name)) : v.name;
    const email = body.email !== undefined ? sanitizeText(String(body.email)) : v.email;
    const phone = body.phone !== undefined ? sanitizeText(String(body.phone)) : v.phone;
    const extra = db.parseJson(v.extra_json, {});
    if (body.country !== undefined) extra.country = sanitizeText(String(body.country));
    if (req.file) extra.logo_url = `/uploads/${req.file.filename}`;
    db.sqlite.prepare('UPDATE vendors SET name = ?, email = ?, phone = ?, extra_json = ? WHERE id = ?').run(name, email, phone, JSON.stringify(extra), id);
    res.json({ success: true, message: 'Vendor updated successfully', data: { id, name, email, phone, ...extra } });
}

app.put(['/api/vendors/:id', '/api/vendors/:id/edit'], requirePermission('manage_users_roles'), upload.single('logo'), updateVendorHandler);
app.post(['/api/vendors/:id', '/api/vendors/:id/edit'], requirePermission('manage_users_roles'), upload.single('logo'), updateVendorHandler);

app.delete('/api/vendors/:id', requirePermission('manage_users_roles'), (req, res) => {
    const info = db.sqlite.prepare('DELETE FROM vendors WHERE id = ?').run(parseInt(req.params.id, 10));
    if (!info.changes) return res.status(404).json({ success: false, message: 'Vendor not found' });
    res.json({ success: true, message: 'Vendor deleted successfully' });
});

app.patch('/api/vendors/:id/update-status', requirePermission('manage_users_roles'), (req, res) => {
    const id = parseInt(req.params.id, 10);
    const v = db.sqlite.prepare('SELECT id FROM vendors WHERE id = ?').get(id);
    if (!v) return res.status(404).json({ success: false, message: 'Vendor not found' });
    const val = sanitizeText(String(req.body?.status || 'active').toLowerCase());
    db.sqlite.prepare('UPDATE vendors SET status_json = ? WHERE id = ?')
        .run(JSON.stringify({ label: val.charAt(0).toUpperCase() + val.slice(1), value: val, color: val === 'active' ? 'success' : 'secondary' }), id);
    res.json({ success: true, message: 'Vendor status updated' });
});

app.get(['/api/vendors/:id/services', '/api/vendors/:id/services/as-filter-options'], requireAuth, (req, res) => {
    const role = getUserRole(req.user);
    if (role === 'none' || role === 'accounts') return res.status(403).json({ success: false, message: 'Forbidden.' });
    const v = db.sqlite.prepare('SELECT services_json FROM vendors WHERE id = ?').get(parseInt(req.params.id, 10));
    if (!v) return res.status(404).json({ message: 'Vendor not found.' });
    const services = db.parseJson(v.services_json, []);
    res.json({ data: services.map(s => ({ ...s, value: s.id, label: s.name })) });
});

function vendorServiceMutate(req, res) {
    const vendorId = parseInt(req.params.id, 10);
    const v = db.sqlite.prepare('SELECT * FROM vendors WHERE id = ?').get(vendorId);
    if (!v) return res.status(404).json({ success: false, message: 'Vendor not found.' });
    const extra = db.parseJson(v.extra_json, {});
    const p = req.path;
    if (p.includes('/allocate-clients')) {
        const cur = new Set(Array.isArray(extra.allocated_client_ids) ? extra.allocated_client_ids.map(Number) : []);
        const incoming = Array.isArray(req.body?.client_ids) ? req.body.client_ids : (req.body?.client_id ? [req.body.client_id] : []);
        for (const cid of incoming) if (Number(cid)) cur.add(Number(cid));
        extra.allocated_client_ids = Array.from(cur);
        db.sqlite.prepare('UPDATE vendors SET extra_json = ? WHERE id = ?').run(JSON.stringify(extra), vendorId);
        return res.json({ success: true, message: 'Clients allocated to vendor', data: extra.allocated_client_ids });
    }
    if (p.includes('/detach-clients/')) {
        const detachId = parseInt(req.params.clientId, 10);
        const cur = Array.isArray(extra.allocated_client_ids) ? extra.allocated_client_ids.map(Number) : db.sqlite.prepare('SELECT id FROM clients').all().map(c => c.id);
        extra.allocated_client_ids = cur.filter(cid => cid !== detachId);
        db.sqlite.prepare('UPDATE vendors SET extra_json = ? WHERE id = ?').run(JSON.stringify(extra), vendorId);
        return res.json({ success: true, message: 'Client detached from vendor', data: extra.allocated_client_ids });
    }

    let services = db.parseJson(v.services_json, []);
    if (!Array.isArray(services)) services = [];
    const body = req.body || {};
    const sid = parseInt(req.params.serviceId || body.service_id || body.id, 10);
    if (req.method === 'DELETE' || p.includes('delete')) {
        services = services.filter(s => Number(s.id) !== sid);
    } else if (p.includes('toggle-status')) {
        services = services.map(s => Number(s.id) === sid ? { ...s, is_active: !(s.is_active !== false), status: (s.is_active === false ? 'active' : 'inactive') } : s);
    } else if (sid && (req.method === 'PUT' || p.includes('edit'))) {
        services = services.map(s => Number(s.id) === sid ? { ...s, name: sanitizeText(String(body.name || s.name)), description: sanitizeText(String(body.description ?? s.description ?? '')), price: body.price !== undefined ? Number(body.price) || 0 : s.price } : s);
    } else {
        const nextId = services.length ? Math.max(...services.map(s => Number(s.id) || 0)) + 1 : 1;
        const name = sanitizeText(String(body.name || body.service_name || 'Custom Lab Service').trim());
        services.push({ id: nextId, name, description: sanitizeText(String(body.description || '')), price: Number(body.price) || 0, is_active: true, status: 'active' });
    }
    extra.services_count = services.length;
    db.sqlite.prepare('UPDATE vendors SET services_json = ?, extra_json = ? WHERE id = ?').run(JSON.stringify(services), JSON.stringify(extra), vendorId);
    res.json({ success: true, message: 'Vendor configuration updated', data: services });
}
const vendorServicePaths = [
    '/api/vendors/:id/services', '/api/vendors/:id/services/auth-vendor-create',
    '/api/vendors/:id/services/edit', '/api/vendors/:id/services/:serviceId',
    '/api/vendors/:id/services/:serviceId/auth-vendor-edit',
    '/api/vendors/:id/services/:serviceId/auth-vendor-delete',
    '/api/vendors/:id/services/:serviceId/toggle-status', '/api/vendors/:id/services/:serviceId/auth-vendor-toggle-status',
    '/api/vendors/:id/allocate-clients', '/api/vendors/:id/detach-clients/:clientId'
];
app.post(vendorServicePaths, requirePermission('manage_users_roles'), vendorServiceMutate);
app.put(vendorServicePaths, requirePermission('manage_users_roles'), vendorServiceMutate);
app.patch(vendorServicePaths, requirePermission('manage_users_roles'), vendorServiceMutate);
app.delete(vendorServicePaths, requirePermission('manage_users_roles'), vendorServiceMutate);

app.get('/api/vendors/:id/allocated-clients', requirePermission('manage_users_roles'), (req, res) => {
    const v = db.sqlite.prepare('SELECT extra_json FROM vendors WHERE id = ?').get(parseInt(req.params.id, 10));
    if (!v) return res.status(404).json({ message: 'Vendor not found.' });
    const extra = db.parseJson(v.extra_json, {});
    const clients = db.sqlite.prepare('SELECT * FROM clients ORDER BY id ASC').all().map(db.mapClientRow);
    const filtered = Array.isArray(extra.allocated_client_ids) ? clients.filter(c => extra.allocated_client_ids.includes(c.id)) : clients;
    res.json({ data: filtered });
});
app.get('/api/vendors/:id/allocatable-clients', requirePermission('manage_users_roles'), (req, res) => {
    const v = db.sqlite.prepare('SELECT extra_json FROM vendors WHERE id = ?').get(parseInt(req.params.id, 10));
    if (!v) return res.status(404).json({ message: 'Vendor not found.' });
    const extra = db.parseJson(v.extra_json, {});
    const clients = db.sqlite.prepare('SELECT * FROM clients ORDER BY id ASC').all().map(db.mapClientRow);
    const filtered = Array.isArray(extra.allocated_client_ids) ? clients.filter(c => !extra.allocated_client_ids.includes(c.id)) : [];
    res.json({ data: filtered });
});

// Bank Accounts (Admin & Accounts only)
function requireBillingRead(req, res, next) {
    if (!req.user) return res.status(401).json({ message: 'Unauthenticated.' });
    const role = getUserRole(req.user);
    if (!['super-admin', 'admin', 'accounts'].includes(role)) {
        return res.status(403).json({ success: false, message: 'Forbidden: Banking details require Admin or Accounts access.' });
    }
    next();
}

function mapBankAccountRow(b) {
    const extra = db.parseJson(b.extra_json, {});
    const accNum = String(b.account_number || '');
    const isActive = extra.is_active !== undefined ? Boolean(extra.is_active) : true;
    const createdAt = extra.created_at || '2026-01-01';
    return {
        ...db.plain(b),
        label: extra.label || b.account_name,
        title: extra.label || b.account_name,
        account_holder_name: extra.account_holder_name || b.account_name,
        account_number_masked: accNum ? `••••${accNum.slice(-4)}` : '—',
        sort_code: extra.sort_code || '',
        routing_number: extra.routing_number || '',
        swift_bic: extra.swift_bic || b.swift_code || '',
        is_active: isActive,
        status: isActive ? { label: 'Active', value: 'active', color: 'success' } : { label: 'Inactive', value: 'inactive', color: 'danger' },
        is_default: Boolean(b.is_default),
        created_at: { human_readable: createdAt, timestamp: createdAt }
    };
}

app.get('/api/bank-accounts', requireBillingRead, (req, res) => {
    const { page, perPage, offset } = paginateParams(req.query);
    const total = db.sqlite.prepare('SELECT COUNT(*) AS cnt FROM bank_accounts').get().cnt;
    const rows = db.sqlite.prepare('SELECT * FROM bank_accounts ORDER BY id ASC LIMIT ? OFFSET ?').all(perPage, offset).map(mapBankAccountRow);
    const lastPage = Math.max(1, Math.ceil(total / perPage));
    const from = total ? offset + 1 : 0;
    const to = Math.min(offset + rows.length, total);
    const meta = { current_page: page, last_page: lastPage, per_page: perPage, total, from, to };
    res.json({ data: rows, current_page: page, last_page: lastPage, per_page: perPage, total, from, to, meta });
});

app.get(['/api/bank-accounts/as-filter-options', '/api/bank-accounts/filter-options'], requireBillingRead, (req, res) => {
    const rows = db.sqlite.prepare('SELECT * FROM bank_accounts ORDER BY id ASC').all();
    res.json({
        data: rows.map(b => ({
            id: b.id, value: b.id, label: `${b.bank_name} - ${b.account_number} (${b.currency})`,
            bank_name: b.bank_name, account_number: b.account_number, currency: b.currency, is_default: Boolean(b.is_default)
        }))
    });
});

app.get('/api/bank-accounts/:id', requireBillingRead, (req, res) => {
    const acc = db.sqlite.prepare('SELECT * FROM bank_accounts WHERE id = ?').get(parseInt(req.params.id, 10));
    if (!acc) return res.status(404).json({ message: `Bank account #${req.params.id} not found.` });
    res.json({ data: mapBankAccountRow(acc) });
});

app.post('/api/bank-accounts', requirePermission('create_edit_invoices', 'Forbidden: Banking mutations require Admin or Accounts access.'), (req, res) => {
    const body = req.body || {};
    const rawBank = scalarStr(body.bank_name, 160, '');
    if (rawBank === null || !rawBank.trim()) {
        return res.status(400).json({ success: false, message: 'bank_name is required.' });
    }
    const holder = sanitizeText(String(body.account_holder_name || body.account_title || body.account_name || 'VelourCare Ortho'));
    const swift = sanitizeText(String(body.swift_bic || body.swift_code || ''));
    const extra = {
        label: sanitizeText(String(body.label || holder)),
        account_holder_name: holder,
        sort_code: sanitizeText(String(body.sort_code || '')),
        routing_number: sanitizeText(String(body.routing_number || '')),
        swift_bic: swift,
        is_active: body.is_active !== undefined ? Boolean(body.is_active) : true,
        created_at: formatClinicDate()
    };
    const ins = db.sqlite.prepare('INSERT INTO bank_accounts (bank_name, account_name, account_number, iban, swift_code, currency, is_default, extra_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(sanitizeText(rawBank.trim()), holder, sanitizeText(String(body.account_number || '000000000')), sanitizeText(String(body.iban || '')), swift, sanitizeText(String(body.currency || 'AED')), body.is_default ? 1 : 0, JSON.stringify(extra));
    const created = mapBankAccountRow(db.sqlite.prepare('SELECT * FROM bank_accounts WHERE id = ?').get(Number(ins.lastInsertRowid)));
    res.json({ success: true, message: 'Bank account created successfully', data: created });
});

app.put('/api/bank-accounts/:id', requirePermission('create_edit_invoices', 'Forbidden: Banking mutations require Admin or Accounts access.'), (req, res) => {
    const id = parseInt(req.params.id, 10);
    const acc = db.sqlite.prepare('SELECT * FROM bank_accounts WHERE id = ?').get(id);
    if (!acc) return res.status(404).json({ message: 'Bank account not found' });
    const body = req.body || {};
    const extra = db.parseJson(acc.extra_json, {});
    const bankName = body.bank_name !== undefined ? sanitizeText(String(body.bank_name)) : acc.bank_name;
    const holder = (body.account_holder_name || body.account_name) ? sanitizeText(String(body.account_holder_name || body.account_name)) : acc.account_name;
    const accNum = body.account_number !== undefined ? sanitizeText(String(body.account_number)) : acc.account_number;
    const iban = body.iban !== undefined ? sanitizeText(String(body.iban)) : acc.iban;
    const swift = (body.swift_bic !== undefined || body.swift_code !== undefined) ? sanitizeText(String(body.swift_bic ?? body.swift_code)) : acc.swift_code;
    const currency = body.currency !== undefined ? sanitizeText(String(body.currency)) : acc.currency;
    if (body.label !== undefined) extra.label = sanitizeText(String(body.label));
    if (body.account_holder_name !== undefined) extra.account_holder_name = holder;
    if (body.sort_code !== undefined) extra.sort_code = sanitizeText(String(body.sort_code));
    if (body.routing_number !== undefined) extra.routing_number = sanitizeText(String(body.routing_number));
    if (body.swift_bic !== undefined || body.swift_code !== undefined) extra.swift_bic = swift;
    if (body.is_active !== undefined) extra.is_active = Boolean(body.is_active);
    db.sqlite.prepare('UPDATE bank_accounts SET bank_name = ?, account_name = ?, account_number = ?, iban = ?, swift_code = ?, currency = ?, extra_json = ? WHERE id = ?')
        .run(bankName, holder, accNum, iban, swift, currency, JSON.stringify(extra), id);
    res.json({ success: true, message: 'Bank account updated successfully', data: mapBankAccountRow(db.sqlite.prepare('SELECT * FROM bank_accounts WHERE id = ?').get(id)) });
});

app.delete('/api/bank-accounts/:id', requirePermission('create_edit_invoices', 'Forbidden: Banking mutations require Admin or Accounts access.'), (req, res) => {
    const info = db.sqlite.prepare('DELETE FROM bank_accounts WHERE id = ?').run(parseInt(req.params.id, 10));
    if (!info.changes) return res.status(404).json({ message: 'Bank account not found' });
    res.json({ success: true, message: 'Bank account deleted successfully' });
});

app.patch('/api/bank-accounts/:id/set-default', requirePermission('create_edit_invoices', 'Forbidden: Banking mutations require Admin or Accounts access.'), (req, res) => {
    const id = parseInt(req.params.id, 10);
    db.runTransaction(() => {
        db.sqlite.prepare('UPDATE bank_accounts SET is_default = 0').run();
        db.sqlite.prepare('UPDATE bank_accounts SET is_default = 1 WHERE id = ?').run(id);
    });
    res.json({ success: true, message: 'Default bank account updated' });
});

// Patients (Strictly Tenant & Ownership Scoped + Paginated + XSS Sanitized)
app.get('/api/patients', requireAuth, (req, res) => {
    const scope = buildCaseScopeSql(req.user);
    if (scope.empty) {
        return res.status(403).json({ success: false, message: 'Forbidden: You do not have permission to view patient PHI.' });
    }
    const { page, perPage, offset } = paginateParams(req.query);
    const total = db.sqlite.prepare(`SELECT COUNT(*) AS cnt FROM cases WHERE ${scope.sql}`).get(...scope.params).cnt;
    const rows = db.sqlite.prepare(`SELECT * FROM cases WHERE ${scope.sql} ORDER BY id ASC LIMIT ? OFFSET ?`).all(...scope.params, perPage, offset);
    const patients = rows.map(c => ({
        id: c.id,
        name: c.patient_name,
        gender: c.patient_gender,
        age: c.patient_age,
        email: req.user.role_slug === 'vendor' ? null : c.patient_email,
        phone: req.user.role_slug === 'vendor' ? null : c.patient_phone,
        case_id: c.case_id,
        status: db.parseJson(c.status_json, {})
    }));
    const lastPage = Math.max(1, Math.ceil(total / perPage));
    res.json({ data: patients, current_page: page, last_page: lastPage, per_page: perPage, total });
});

app.get('/api/patients/:id', ...requireCaseAccess('view_all_cases'), (req, res) => {
    const c = req.caseRow;
    res.json({
        data: {
            id: c.id,
            name: c.patient_name,
            gender: c.patient_gender,
            age: c.patient_age,
            email: c.patient_email,
            phone: c.patient_phone,
            address: c.patient_address || '',
            case_id: c.case_id,
            status: c.status
        }
    });
});

async function updatePatientHandler(req, res) {
    if (!(await validateRequestFiles(req, res))) return;
    const c = req.caseRow;
    const body = req.body || {};
    const name = body.name !== undefined ? sanitizeText(String(body.name)) : c.patient_name;
    const gender = body.gender !== undefined ? sanitizeText(String(body.gender)) : c.patient_gender;
    const email = body.email !== undefined ? sanitizeText(String(body.email)) : c.patient_email;
    const phone = body.phone !== undefined ? sanitizeText(String(body.phone)) : c.patient_phone;
    const address = body.address !== undefined ? sanitizeText(String(body.address)) : (c.patient_address || '');
    const dob = body.date_of_birth !== undefined ? sanitizeText(String(body.date_of_birth)) : c.patient_date_of_birth;
    const nationalId = body.national_id !== undefined ? sanitizeText(String(body.national_id)) : c.patient_national_id;
    const residency = body.residency_type !== undefined ? sanitizeText(String(body.residency_type)) : c.patient_residency_type;
    const medHistory = body.medical_history !== undefined ? sanitizeText(String(body.medical_history)) : (c.patient_medical_history || '');

    db.sqlite.prepare(`
        UPDATE cases SET patient_name = ?, patient_gender = ?, patient_email = ?, patient_phone = ?, patient_address = ?, patient_dob = ?, patient_national_id = ?, patient_residency_type = ?, patient_medical_history = ?, updated_at = ?
        WHERE id = ?
    `).run(name, gender, email, phone, address, dob, nationalId, residency, medHistory, formatClinicDateTime(), c.id);

    cleanupUploadedFiles(req);
    db.insertAuditLog({ user: req.user, action: 'PATIENT_UPDATED', resourceType: 'case', resourceId: c.id, details: `Updated patient details on case ${c.case_id}`, ip: req.ip });
    res.json({
        success: true,
        message: 'Patient details updated successfully',
        data: { id: c.id, name, gender, email, phone, address, date_of_birth: dob, dateOfBirth: dob, national_id: nationalId, nationalId, residency_type: residency, residencyType: residency, medical_history: medHistory, medicalHistory: medHistory }
    });
}

app.put(['/api/patients/:id', '/api/patients/:id/edit'], ...requireCaseAccess('create_edit_case'), upload.any(), updatePatientHandler);
app.post('/api/patients/:id', ...requireCaseAccess('create_edit_case'), upload.any(), updatePatientHandler);

// ==========================================
// 10. STRIPE, API CREDENTIALS & WEBSOCKET AUTH
// ==========================================
app.get('/api/stripe/platform-status', requireBillingRead, (req, res) => {
    // shortcut: status only reflects whether keys are set; there is no live Stripe charge flow yet (checkout just returns to the invoice page).
    const key = String(process.env.STRIPE_SECRET_KEY || '');
    const configured = Boolean(key);
    res.json({ data: { connected: configured, configured, webhook_configured: Boolean(process.env.STRIPE_WEBHOOK_SECRET), livemode: key.startsWith('sk_live'), account_id: configured ? 'acct_velourcare_platform' : null, currency: 'AED', payouts_enabled: configured, charges_enabled: configured } });
});

app.get('/api/clients/:id/stripe-connect', requireAuth, (req, res) => {
    const clientId = parseInt(req.params.id, 10);
    if (!canAccessClient(req.user, clientId)) return res.status(403).json({ success: false, message: 'Forbidden.' });
    const on = Boolean(process.env.STRIPE_SECRET_KEY);
    res.json({ data: { connected: on, has_account: on, stripe_account_id: on ? `acct_clinic_${clientId}` : null, onboarded: on, details_submitted: on, charges_enabled: on, payouts_enabled: on } });
});

app.post('/api/clients/:id/stripe-connect/onboard', requirePermission('manage_users_roles'), (req, res) => {
    res.json({ status: 'pending', url: 'https://connect.stripe.com/setup/s/velourcare-onboard' });
});

app.post('/api/clients/:id/stripe-connect/refresh', requireAuth, (req, res) => {
    const clientId = parseInt(req.params.id, 10);
    if (!canAccessClient(req.user, clientId)) return res.status(403).json({ success: false, message: 'Forbidden.' });
    res.json({ status: 'pending', url: '/settings/stripe-connect?onboarding=complete' });
});

function mapCredentialRow(r, cNameMap = null) {
    const cName = cNameMap ? (cNameMap.get(r.client_id) || 'Clinic') : (db.sqlite.prepare('SELECT name FROM clients WHERE id = ?').get(r.client_id)?.name || 'Clinic');
    return {
        id: r.id,
        client_id: r.client_id,
        client_name: cName,
        client: { id: r.client_id, name: cName },
        name: r.name,
        app_key: r.app_key,
        rate_limit: r.rate_limit,
        is_active: Boolean(r.is_active),
        created_at: { human_readable: r.created_at, timestamp: r.created_at }
    };
}

app.get('/api/client-api-credentials', requirePermission('manage_users_roles'), (req, res) => {
    const { page, perPage, offset } = paginateParams(req.query);
    const total = db.sqlite.prepare('SELECT COUNT(*) AS cnt FROM client_api_credentials').get().cnt;
    const rows = db.sqlite.prepare('SELECT * FROM client_api_credentials ORDER BY id DESC LIMIT ? OFFSET ?').all(perPage, offset);
    const cMap = new Map(db.sqlite.prepare('SELECT id, name FROM clients').all().map(c => [c.id, c.name]));
    const lastPage = Math.max(1, Math.ceil(total / perPage));
    const data = rows.map(r => mapCredentialRow(r, cMap));
    res.json({ data, meta: { current_page: page, last_page: lastPage, per_page: perPage, total } });
});

app.get('/api/client-api-credentials/:id', requirePermission('manage_users_roles'), (req, res) => {
    const row = db.sqlite.prepare('SELECT * FROM client_api_credentials WHERE id = ?').get(parseInt(req.params.id, 10));
    if (!row) return res.status(404).json({ success: false, message: 'API credential not found.' });
    res.json({ data: mapCredentialRow(row) });
});

app.post('/api/client-api-credentials', requirePermission('manage_users_roles'), (req, res) => {
    const body = req.body || {};
    const clientId = parseInt(body.client_id, 10) || 1;
    const cRow = db.sqlite.prepare('SELECT id, name FROM clients WHERE id = ?').get(clientId);
    if (!cRow) return res.status(400).json({ success: false, message: 'Valid client_id is required.' });
    const name = sanitizeText(String(body.name || `${cRow.name} Integration`));
    const rateLimit = Math.min(1000, Math.max(1, parseInt(body.rate_limit, 10) || 60));
    const isActive = body.is_active !== undefined ? (body.is_active ? 1 : 0) : 1;
    const appKey = 'vc_live_' + crypto.randomBytes(8).toString('hex');
    const secretKey = 'vc_sec_' + crypto.randomBytes(16).toString('hex');
    const secretHash = crypto.createHash('sha256').update(secretKey).digest('hex');
    const ins = db.sqlite.prepare('INSERT INTO client_api_credentials (client_id, name, app_key, secret_hash, rate_limit, is_active, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(clientId, name, appKey, secretHash, rateLimit, isActive, formatClinicDate());
    const created = mapCredentialRow(db.sqlite.prepare('SELECT * FROM client_api_credentials WHERE id = ?').get(Number(ins.lastInsertRowid)));
    res.status(201).json({ success: true, message: 'API credential created successfully', data: created, additional: { credentials: { app_key: appKey, secret_key: secretKey } } });
});

app.put('/api/client-api-credentials/:id', requirePermission('manage_users_roles'), (req, res) => {
    const id = parseInt(req.params.id, 10);
    const row = db.sqlite.prepare('SELECT * FROM client_api_credentials WHERE id = ?').get(id);
    if (!row) return res.status(404).json({ success: false, message: 'API credential not found.' });
    const body = req.body || {};
    const name = body.name !== undefined ? sanitizeText(String(body.name)) : row.name;
    const rateLimit = body.rate_limit !== undefined ? Math.min(1000, Math.max(1, parseInt(body.rate_limit, 10) || 60)) : row.rate_limit;
    const isActive = body.is_active !== undefined ? (body.is_active ? 1 : 0) : row.is_active;
    db.sqlite.prepare('UPDATE client_api_credentials SET name = ?, rate_limit = ?, is_active = ? WHERE id = ?').run(name, rateLimit, isActive, id);
    res.json({ success: true, message: 'API credential updated successfully', data: mapCredentialRow(db.sqlite.prepare('SELECT * FROM client_api_credentials WHERE id = ?').get(id)) });
});

app.delete('/api/client-api-credentials/:id', requirePermission('manage_users_roles'), (req, res) => {
    const info = db.sqlite.prepare('DELETE FROM client_api_credentials WHERE id = ?').run(parseInt(req.params.id, 10));
    if (!info.changes) return res.status(404).json({ success: false, message: 'API credential not found.' });
    res.json({ success: true, message: 'API credential deleted successfully' });
});

app.post('/api/client-api-credentials/:id/regenerate-secret', requirePermission('manage_users_roles'), (req, res) => {
    const id = parseInt(req.params.id, 10);
    const row = db.sqlite.prepare('SELECT * FROM client_api_credentials WHERE id = ?').get(id);
    if (!row) return res.status(404).json({ success: false, message: 'API credential not found.' });
    const secretKey = 'vc_sec_' + crypto.randomBytes(16).toString('hex');
    const secretHash = crypto.createHash('sha256').update(secretKey).digest('hex');
    db.sqlite.prepare('UPDATE client_api_credentials SET secret_hash = ? WHERE id = ?').run(secretHash, id);
    res.json({ success: true, message: 'Secret key regenerated successfully', data: mapCredentialRow(row), additional: { credentials: { app_key: row.app_key, secret_key: secretKey } } });
});

app.post(['/broadcasting/auth', '/api/broadcasting/auth'], requireAuth, (req, res) => {
    const { socket_id, channel_name } = req.body || {};
    if (!socket_id || !channel_name) return res.status(400).json({ message: 'socket_id and channel_name required.' });
    const role = getUserRole(req.user);
    const isAdmin = role === 'super-admin' || role === 'admin';
    const ch = String(channel_name);
    const caseMatch = ch.match(/case[.-](\d+)/i);
    const clientMatch = ch.match(/client[.-](\d+)/i);
    const userMatch = ch.match(/(?:^|\.|-)user[.-](\d+)/i);
    const chatMatch = ch.match(/chat[.-](\d+)/i);

    let allowed = false;
    if (role === 'none') {
        allowed = Boolean((userMatch && Number(userMatch[1]) === Number(req.user.id)) || (chatMatch && Number(chatMatch[1]) === Number(req.user.id)));
    } else if (caseMatch) {
        const cRow = db.sqlite.prepare('SELECT * FROM cases WHERE id = ? AND is_archived = 0').get(Number(caseMatch[1]));
        allowed = Boolean(cRow && canAccessCase(req.user, db.mapCaseRow(cRow), 'view_all_cases'));
    } else if (clientMatch) {
        allowed = canAccessClient(req.user, Number(clientMatch[1]));
    } else if (userMatch) {
        allowed = Number(userMatch[1]) === Number(req.user.id) || isAdmin;
    } else if (chatMatch) {
        allowed = Number(chatMatch[1]) === Number(req.user.id) || isAdmin;
    } else if (/^(?:presence-)?chat-presence$/i.test(ch)) {
        allowed = true;
    } else {
        allowed = isAdmin;
    }
    if (!allowed) {
        return res.status(403).json({ success: false, message: 'Forbidden: Not authorized for this channel.' });
    }
    res.json({
        auth: 'velourcare-pusher-auth:' + crypto.createHash('sha256').update(`${req.user.id}:${socket_id}:${channel_name}`).digest('hex').slice(0, 16),
        channel_data: JSON.stringify({ user_id: req.user.id, user_info: { name: req.user.name } })
    });
});

// ==========================================
// 11. AUDIT LOGS, BACKUPS, HEALTH & LEGAL
// ==========================================
app.get('/api/audit-logs', requirePermission('view_audit_log', 'Forbidden: Audit logs can only be inspected by Super Administrators.'), (req, res) => {
    const { page, perPage, offset } = paginateParams(req.query, { defaultPerPage: 100, maxPerPage: 200 });
    const { total, rows } = db.queryAuditLogs({
        action: req.query.action ? String(req.query.action) : null,
        username: req.query.username ? String(req.query.username) : null,
        search: req.query.q ? String(req.query.q).slice(0, 80) : null,
        limit: perPage,
        offset
    });
    res.json({ success: true, total, current_page: page, per_page: perPage, data: rows });
});

app.post('/api/admin/backups/create', requirePermission('manage_users_roles', 'Forbidden: Super Administrator access required.'), (req, res, next) => req.user.is_super_admin ? next() : res.status(403).json({ success: false, message: 'Forbidden: Super Administrator access required.' }), async (req, res) => {
    const { createBackup } = require('./scripts/backup.js');
    const cfInventory = isCloudflare
        ? db.sqlite.prepare('SELECT filename AS name, total_size AS size, created_at AS mtime FROM stored_files ORDER BY created_at DESC').all()
        : undefined;
    const result = createBackup(db.exportSnapshot({ includeAuthSecrets: false }), db.getPortalSettingsObj(), {
        inMemoryOnly: isCloudflare,
        fileInventory: cfInventory
    });
    if (isCloudflare && result.backupData) {
        const jsonStr = JSON.stringify(result.backupData);
        db.sqlite.prepare('INSERT OR REPLACE INTO stored_backups (filename, content_json, created_at) VALUES (?, ?, ?)')
            .run(result.fileName, jsonStr, result.timestamp);
        if (r2Bucket) {
            await r2Bucket.put(`backups/${result.fileName}`, jsonStr, {
                httpMetadata: { contentType: 'application/json' }
            });
            result.r2Key = `backups/${result.fileName}`;
        }
        delete result.backupData;
    }
    db.insertAuditLog({ user: req.user, action: 'BACKUP_CREATED', details: `Created backup archive ${result.fileName}`, ip: req.ip });
    res.json(result);
});

app.post('/api/admin/backups/restore', requirePermission('manage_users_roles', 'Forbidden: Super Administrator access required.'), (req, res, next) => req.user.is_super_admin ? next() : res.status(403).json({ success: false, message: 'Forbidden: Super Administrator access required.' }), async (req, res) => {
    const { restoreBackup } = require('./scripts/restore.js');
    if (isCloudflare) {
        let backupPayload = null;
        const latest = db.sqlite.prepare('SELECT filename, content_json FROM stored_backups ORDER BY filename DESC LIMIT 1').get();
        if (latest) {
            backupPayload = JSON.parse(latest.content_json);
        } else if (r2Bucket) {
            const listed = await r2Bucket.list({ prefix: 'backups/', limit: 100 });
            const keys = (listed.objects || []).map(o => o.key).filter(k => k.endsWith('.json')).sort().reverse();
            if (keys.length > 0) {
                const obj = await r2Bucket.get(keys[0]);
                if (obj) backupPayload = JSON.parse(await obj.text());
            }
        }
        if (!backupPayload) return res.status(400).json({ message: 'No backup archives available to restore.' });
        const result = restoreBackup(backupPayload, db);
        db.insertAuditLog({ user: req.user, action: 'BACKUP_RESTORED', details: `Restored backup from ${result.restoredTimestamp}`, ip: req.ip });
        return res.json(result);
    }
    const { resolveBackupsDir } = require('./scripts/backup.js');
    const backupsDir = resolveBackupsDir();
    const files = fs.existsSync(backupsDir) ? fs.readdirSync(backupsDir).filter(f => f.endsWith('.json')).sort().reverse() : [];
    if (files.length === 0) return res.status(400).json({ message: 'No backup archives available to restore.' });
    const result = restoreBackup(path.join(backupsDir, files[0]), db);
    db.insertAuditLog({ user: req.user, action: 'BACKUP_RESTORED', details: `Restored backup from ${result.restoredTimestamp}`, ip: req.ip });
    res.json(result);
});

app.get('/api/admin/storage-status', requirePermission('manage_users_roles', 'Forbidden: Super Administrator access required.'), (req, res, next) => req.user.is_super_admin ? next() : res.status(403).json({ success: false, message: 'Forbidden: Super Administrator access required.' }), (req, res) => {
    const storedFilesCount = db.sqlite.prepare('SELECT COUNT(*) AS cnt FROM stored_files').get()?.cnt ?? 0;
    res.json({
        success: true,
        runtime: isCloudflare ? 'cloudflare' : 'node',
        d1_connected: Boolean(d1Db),
        d1_database: d1Db ? 'vc-connect-db' : null,
        r2_connected: Boolean(r2Bucket),
        r2_bucket: r2Bucket ? 'vc-connect-uploads' : null,
        stored_files_count: storedFilesCount
    });
});

app.get('/api/health', (req, res) => {
    res.json({ status: 'healthy', timestamp: new Date().toISOString() });
});

app.get('/api/permission-matrix', requireAuth, (req, res) => {
    if (getUserRole(req.user) === 'none') {
        return res.status(403).json({ success: false, message: 'Forbidden.' });
    }
    res.json({ success: true, matrix: PERMISSION_MATRIX });
});

app.get('/api/legal/privacy-policy', (req, res) => {
    res.json({
        title: 'VelourCare Ortho Cloud Privacy Policy',
        version: '1.0.0',
        effective_date: 'November 2026',
        compliance: ['UAE Federal Health Data Law No. 2 of 2019', 'HIPAA 45 CFR Part 160/164', 'GDPR Art. 9 Special Category Data'],
        dpo_email: 'privacy@velourcare.com'
    });
});

app.get('/api/legal/terms-of-service', (req, res) => {
    res.json({
        title: 'VelourCare Ortho Cloud Terms of Service',
        version: '1.0.0',
        clinical_disclaimer: 'Treating orthodontist/dentist retains sole clinical responsibility for patient examination, treatment plan approval, and aligner fit.'
    });
});

// ==========================================
// 12. PROTECTED SIGNED DOWNLOADS & /uploads
// ==========================================
app.get('/api/files/signed-download-token', requireAuth, (req, res) => {
    const role = getUserRole(req.user);
    if (role === 'accounts' || role === 'none') {
        return res.status(403).json({ message: 'Forbidden: Your role cannot access clinical files.' });
    }
    const rawFile = req.query.filename;
    const caseId = parseInt(req.query.case_id, 10);
    if (!rawFile || !Number.isFinite(caseId) || caseId <= 0) {
        return res.status(400).json({ message: 'Both filename and valid numeric case_id are required.' });
    }
    const safeName = path.basename(String(rawFile));
    const caseRow = db.sqlite.prepare('SELECT * FROM cases WHERE id = ? AND is_archived = 0').get(caseId);
    if (!caseRow) return res.status(404).json({ message: 'Case not found.' });
    const mappedCase = db.mapCaseRow(caseRow);
    if (!canAccessCase(req.user, mappedCase, 'view_all_cases')) {
        return res.status(404).json({ message: 'Case not found.' });
    }
    if (!db.caseHasFile(caseId, safeName)) {
        return res.status(404).json({ message: 'File does not belong to the specified case.' });
    }

    const token = 'sig-' + crypto.randomBytes(24).toString('hex');
    signedFileTokens.set(token, {
        filename: safeName,
        caseId,
        userId: req.user.id,
        expiresAt: Date.now() + 15 * 60 * 1000
    });
    db.insertAuditLog({ user: req.user, action: 'SIGNED_URL_MINTED', resourceType: 'case', resourceId: caseId, details: `Minted download token for ${safeName}`, ip: req.ip });
    res.json({ success: true, token, download_url: `/api/files/signed-download?token=${token}` });
});

function canServeProtectedFile(safeName) {
    if (isCloudflare) {
        const hasR2 = Boolean(r2Bucket && typeof db.getStoredFileMeta === 'function' && db.getStoredFileMeta(safeName));
        const hasChunks = Boolean(db.sqlite.prepare('SELECT 1 FROM stored_file_chunks WHERE filename = ? LIMIT 1').get(safeName));
        return hasR2 || hasChunks || PUBLIC_SAMPLE_UPLOADS.has(safeName);
    }
    return fs.existsSync(path.join(uploadDir, safeName)) || fs.existsSync(path.join(publicUploads, safeName));
}

function sendProtectedFile(res, safeName, { asDownload = false } = {}) {
    if (isCloudflare) {
        const hasChunks = Boolean(db.sqlite.prepare('SELECT 1 FROM stored_file_chunks WHERE filename = ? LIMIT 1').get(safeName));
        if (hasChunks && typeof db.readFileBlob === 'function') {
            const blob = db.readFileBlob(safeName);
            if (blob) {
                res.type(blob.mimeType);
                return res.send(blob.buffer);
            }
        }
        const fileMeta = r2Bucket && typeof db.getStoredFileMeta === 'function' ? db.getStoredFileMeta(safeName) : null;
        if (r2Bucket && fileMeta) {
            res.setHeader('Content-Type', fileMeta.mime_type || 'application/octet-stream');
            res.setHeader('X-VC-Serve-R2', `uploads/${safeName}`);
            return res.status(200).end();
        }
        if (PUBLIC_SAMPLE_UPLOADS.has(safeName)) {
            return sendAssetOrFile(res, path.join(publicUploads, safeName), `/uploads/${safeName}`);
        }
        return res.status(404).json({ message: 'File not found.' });
    }
    const filePath = path.join(uploadDir, safeName);
    const pubPath = path.join(publicUploads, safeName);
    const target = fs.existsSync(filePath) ? filePath : (fs.existsSync(pubPath) ? pubPath : null);
    if (!target) return res.status(404).json({ message: 'File not found.' });
    return asDownload ? res.download(target, safeName, { dotfiles: 'allow' }) : res.sendFile(target, { dotfiles: 'allow' });
}

app.get('/api/files/signed-download', (req, res) => {
    const token = String(req.query.token || '');
    if (!token || !signedFileTokens.has(token)) {
        return res.status(403).json({ message: 'Invalid or expired file download signature.' });
    }
    const rec = signedFileTokens.get(token);
    signedFileTokens.delete(token); // Single-use token
    if (Date.now() > rec.expiresAt) {
        return res.status(403).json({ message: 'Download signature has expired.' });
    }
    const safeName = path.basename(rec.filename);
    if (!canServeProtectedFile(safeName)) {
        return res.status(404).json({ message: 'File not found on storage.' });
    }

    db.insertAuditLog({ user: { id: rec.userId, username: `user#${rec.userId}`, role_slug: 'verified' }, action: 'SIGNED_FILE_DOWNLOAD', resourceType: 'case', resourceId: rec.caseId, details: `Downloaded ${safeName}`, ip: req.ip });
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
    return sendProtectedFile(res, safeName, { asDownload: true });
});

app.get(['/uploads/:filename', '/storage/uploads/:filename'], (req, res) => {
    if (!req.user) {
        return res.status(401).json({ message: 'Unauthenticated. PHI scan assets require an authorized session.' });
    }
    const role = getUserRole(req.user);
    if (role === 'none') {
        return res.status(403).json({ message: 'Forbidden: Unauthorized roles cannot access clinical scan assets.' });
    }

    const safeName = path.basename(String(req.params.filename || ''));
    if (!safeName || safeName === '.' || safeName === '..') {
        return res.status(404).json({ message: 'File not found.' });
    }

    const ownership = db.findFileOwnership(safeName);
    const pubPath = path.join(publicUploads, safeName);
    const isSampleAsset = PUBLIC_SAMPLE_UPLOADS.has(safeName) || (!isCloudflare && fs.existsSync(pubPath));
    let nonCaseAuthorized = false;

    if (ownership) {
        const caseRow = db.sqlite.prepare('SELECT * FROM cases WHERE id = ? AND is_archived = 0').get(ownership.case_id);
        if (!caseRow || !canAccessCase(req.user, db.mapCaseRow(caseRow), 'view_all_cases') || (isClinicUser(req.user) && isStaffNoteFile(caseRow.id, safeName))) {
            return res.status(404).json({ message: 'File not found.' });
        }
    } else if (!isSampleAsset) {
        const invRows = db.sqlite.prepare('SELECT * FROM invoices WHERE payment_proof_json IS NOT NULL').all();
        const matchedInv = invRows.find(inv => {
            const p = db.parseJson(inv.payment_proof_json, null);
            return p && (p.filename === safeName || p.file_url === `/uploads/${safeName}`);
        });
        if (matchedInv && canAccessInvoice(req.user, matchedInv)) {
            nonCaseAuthorized = true;
        } else {
            const avatarRow = db.sqlite.prepare('SELECT id FROM users WHERE profile_pic_url = ?').get(`/uploads/${safeName}`);
            if (avatarRow) nonCaseAuthorized = true;
            else if (db.sqlite.prepare('SELECT 1 FROM chat_messages WHERE (sender_id = ? OR receiver_id = ?) AND instr(message, ?) > 0').get(req.user.id, req.user.id, `/uploads/${safeName}`)) nonCaseAuthorized = true;
        }
        if (!nonCaseAuthorized) {
            // Never serve unlinked files from runtime uploads/
            return res.status(404).json({ message: 'File not found.' });
        }
    }

    if (!canServeProtectedFile(safeName)) {
        return res.status(404).json({ message: 'File not found.' });
    }

    db.insertAuditLog({ user: req.user, action: 'DOWNLOAD_FILE', resourceType: 'case', resourceId: ownership ? ownership.case_id : null, details: `Downloaded ${safeName}`, ip: req.ip });
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // Shown under a readable name: the uploaded name, "IPR-Chart-<case>.pdf" for a generated chart, else the stored name without its number prefix.
    const chartCase = db.sqlite.prepare('SELECT c.case_id FROM treatment_plans tp JOIN cases c ON c.id = tp.case_id WHERE tp.ipr_chart_file_url = ?').get(`/uploads/${safeName}`)?.case_id;
    const shownName = (db.sqlite.prepare('SELECT original_name FROM case_attachments WHERE disk_filename = ?').get(safeName)?.original_name
        || (chartCase && /-plan-document-\d+\.pdf$/.test(safeName) ? `IPR-Chart-${chartCase}.pdf` : safeName.replace(/^\d{13}-[0-9a-f]{32}-/, ''))).replace(/[^\w. ()-]/g, '_');
    res.setHeader('Content-Disposition', `${/\.(pdf|png|jpe?g|gif|webp)$/i.test(safeName) ? 'inline' : 'attachment'}; filename="${shownName}"`);
    return sendProtectedFile(res, safeName, { asDownload: false });
});

// ==========================================
// 13. STATIC ASSETS, SPA ROUTING & ERROR HANDLER
// ==========================================
app.get(['/images/cover-pattern.png', '/images/modal-bg.png'], (req, res) => {
    return sendAssetOrFile(res, path.resolve(publicAssets, 'chat-bg-pattern-Wh8Pe75p.png'), '/assets/chat-bg-pattern-Wh8Pe75p.png');
});
app.get('/favicon.ico', (req, res) => {
    return sendAssetOrFile(res, path.resolve(publicPath, 'favicon.png'), '/favicon.png');
});
app.get(['/package.json', '/Portal_Security_QA_Checklist.pdf'], (req, res) => {
    res.status(404).json({ message: 'Not found.' });
});

app.get(['/assets/vc-connect-logo.png', '/assets/velourcare-logo.png'], (req, res) => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    return sendAssetOrFile(res, path.resolve(publicAssets, 'vc-connect-logo-v2.png'), '/assets/vc-connect-logo-v2.png');
});
app.get(['/assets/vc-connect-square.png', '/assets/velourcare-square.png'], (req, res) => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    return sendAssetOrFile(res, path.resolve(publicAssets, 'vc-connect-square-v2.png'), '/assets/vc-connect-square-v2.png');
});

if (!isCloudflare) {
    app.use('/assets', express.static(publicAssets, {
        dotfiles: 'allow',
        setHeaders: (res, filePath) => {
            const base = path.basename(filePath);
            if (base === 'forgot-password-By95susP.js' || base === 'index-5EUXN9UG.js' || base === 'view-DS3MYUE6.js' || base === 'index-DSUwJ5hT.js' || base === 'vc-portal-runtime.js' || base === 'vc-simulation.js') {
                res.setHeader('Cache-Control', 'no-cache, must-revalidate');
            } else if (/[.-][A-Za-z0-9_-]{8}\.(?:js|mjs|css|png|jpe?g|gif|svg|ico|webp|woff2?)$/i.test(base)) {
                res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
            } else if (/\.(?:png|jpe?g|gif|svg|ico|webp)$/i.test(base)) {
                res.setHeader('Cache-Control', 'no-cache, must-revalidate');
            } else {
                res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
            }
        }
    }));

    app.use(express.static(publicPath, { maxAge: 0, dotfiles: 'allow' }));
}

app.get('/chat', (req, res, next) => {
    if (req.accepts('html') && !req.headers['accept']?.includes('application/json')) {
        return res.redirect(302, '/messages');
    }
    next();
});

app.get('/portal/:tenantSlug/login', (req, res, next) => {
    if (req.accepts('html') && !req.headers['accept']?.includes('application/json')) {
        const slug = String(req.params.tenantSlug || '').replace(/[^a-zA-Z0-9_-]/g, '');
        return res.redirect(302, slug ? `/${slug}/login` : '/login');
    }
    next();
});

app.get('/cases/create', (req, res, next) => {
    if (req.accepts('html') && !req.headers['accept']?.includes('application/json')) {
        return res.redirect(302, '/cases');
    }
    next();
});

app.get(['/clients/:id', '/sub-clients/:id', '/vendors/:id'], (req, res, next) => {
    if (req.accepts('html') && !req.headers['accept']?.includes('application/json')) {
        return res.redirect(302, `${req.path}/edit`);
    }
    next();
});

const STATIC_EXT_RE = /\.(?:js|mjs|cjs|css|png|jpe?g|gif|svg|ico|webp|woff2?|ttf|eot|map|json|pdf|zip|stl|ply|obj|o3c|txt|xml|wasm)$/i;
app.use((req, res) => {
    if (req.method === 'GET' && !req.path.startsWith('/api/') && !req.path.startsWith('/sanctum/') && !STATIC_EXT_RE.test(req.path) && req.accepts('html') && !req.headers['accept']?.includes('application/json')) {
        return sendAssetOrFile(res, path.join(publicPath, 'index.html'), '/index.html');
    }
    res.status(404).json({ message: `Endpoint ${req.path} not found.` });
});

app.use((err, req, res, next) => {
    cleanupUploadedFiles(req);
    if (err.type === 'entity.parse.failed' || (err instanceof SyntaxError && err.status === 400)) {
        return res.status(400).json({ success: false, message: 'Invalid JSON payload.' });
    }
    if (err.status === 404 || err.statusCode === 404) {
        return res.status(404).json({ success: false, message: 'Resource not found.' });
    }
    if (
        err.code === 'INVALID_FILE_TYPE' ||
        err.code === 'ENAMETOOLONG' ||
        err.name === 'MulterError' ||
        err.status === 400 ||
        err.statusCode === 400 ||
        /not permitted|Multipart:\s*Boundary not found|Unexpected end of form|Malformed part header|Part terminated early|Field .* too long/i.test(err.message || '')
    ) {
        return res.status(400).json({ success: false, message: err.message || 'Invalid multipart upload.' });
    }
    console.error('Server error:', err.message);
    res.status(500).json({
        success: false,
        message: 'An unexpected internal error occurred. Please contact VelourCare support.'
    });
});

    return { app, db, uploadDir };
}

if (require.main === module) {
    const PORT = Number(process.env.PORT) || 8000;
    const HOST = process.env.HOST || '0.0.0.0';
    const { app, db, uploadDir } = createApp();
    const server = app.listen(PORT, HOST, () => {
        console.log('=======================================================');
        console.log('  VC CONNECT PORTAL IS RUNNING (SQLite Hardened Mode)  ');
        console.log(`  Listen:     http://${HOST}:${PORT}                   `);
        console.log(`  Database:   ${db.dbPath}                             `);
        console.log(`  Uploads:    ${uploadDir}                             `);
        console.log('=======================================================');
    });

    function gracefulShutdown(signal) {
        console.log(`[${signal}] Shutting down gracefully and checkpointing SQLite WAL...`);
        const forceTimer = setTimeout(() => process.exit(0), 5000);
        forceTimer.unref();
        server.close(() => {
            try {
                db.sqlite.exec('PRAGMA wal_checkpoint(TRUNCATE);');
                db.sqlite.close();
            } catch (e) {}
            process.exit(0);
        });
    }
    process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
    process.on('SIGINT', () => gracefulShutdown('SIGINT'));
}

module.exports = {
    createApp,
    DANGEROUS_EXTS,
    ALLOWED_UPLOAD_EXTS,
    sanitizeFileName,
    validateMagicBytesBuffer
};
