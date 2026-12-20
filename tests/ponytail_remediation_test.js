const assert = require('assert');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = 8098;
const BASE = `http://localhost:${PORT}`;
const PASS = process.env.SEED_DEFAULT_PASSWORD || 'VelourSecure2026!#';

async function waitForReady() {
    for (let i = 0; i < 40; i++) {
        try {
            const r = await fetch(`${BASE}/api/health`);
            if (r.ok) return;
        } catch {}
        await new Promise(r => setTimeout(r, 200));
    }
    throw new Error('Server did not become ready');
}

async function login(username, password = PASS) {
    const r = await fetch(`${BASE}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password })
    });
    return { status: r.status, json: await r.json().catch(() => null), headers: r.headers };
}

async function api(method, urlPath, token, body = undefined) {
    const opts = { method, headers: token ? { Authorization: `Bearer ${token}` } : {} };
    if (body !== undefined) {
        opts.headers['Content-Type'] = 'application/json';
        opts.body = JSON.stringify(body);
    }
    const r = await fetch(`${BASE}${urlPath}`, opts);
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: r.status, json, text, headers: r.headers };
}

(async () => {
    const tmpDb = path.join(os.tmpdir(), `vc-ponytail-${Date.now()}.sqlite`);
    const createdBackups = [];
    const createdUploads = new Set();
    const uploadsDir = path.join(__dirname, '..', 'uploads');
    const preUploads = new Set(fs.existsSync(uploadsDir) ? fs.readdirSync(uploadsDir) : []);

    const proc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
        env: { ...process.env, PORT: String(PORT), DB_PATH: tmpDb, RATE_LIMIT_AUTH_MAX: '200' },
        stdio: 'ignore'
    });

    try {
        await waitForReady();

        const admin = (await login('admin')).json.data.token;
        const docA = (await login('doctor')).json.data.token;
        const docB = (await login('doctor_b')).json.data.token;
        const docAssoc = (await login('doctor_associate')).json.data.token;
        const planner = (await login('planner')).json.data.token;
        const lab = (await login('lab')).json.data.token;
        const noneUser = (await login('new_user')).json.data.token;

        // DEV-01, DEV-12, UX-02, UX-15, SEC-04 headers & static assets
        const health = await api('GET', '/api/health');
        assert.strictEqual(health.headers.get('x-powered-by'), null, 'X-Powered-By must be disabled');
        const csp = health.headers.get('content-security-policy') || '';
        assert(csp.includes("form-action 'self'"), 'CSP must include form-action self');
        assert(csp.includes('blob:'), 'CSP connect-src must include blob:');
        for (const p of ['/assets/upper8-B5Yj-OMZ.png', '/assets/lower6-CM-WYnnG.png', '/images/cover-pattern.png', '/favicon.ico']) {
            const r = await fetch(`${BASE}${p}`);
            assert.strictEqual(r.status, 200, `${p} must return 200`);
        }
        assert.strictEqual((await fetch(`${BASE}/package.json`)).status, 404, '/package.json must be 404');
        const badJson = await fetch(`${BASE}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{bad' });
        assert.strictEqual(badJson.status, 400, 'Malformed JSON must return 400');

        // DEV-03, DEV-04 prototype & scalar guards
        assert.strictEqual((await api('POST', '/api/invoices/generate', admin, { client_id: 1, items: [{ service_code: 'toString', quantity: 1 }] })).status, 400, 'toString service_code rejected');
        assert.strictEqual((await api('POST', '/api/users', admin, { username: 'p_role', email: 'p_role@velourcare.com', role: 'toString', password: PASS })).status, 400, 'toString role rejected');
        assert.strictEqual((await api('POST', '/api/clients', admin, { name: 'Bad Flag Clinic', is_manufacturing_active: { bad: 1 } })).status, 400, 'non-scalar client flag rejected');

        // SEC-01 vendor blocked from unassigned non-manufacturing case
        assert.strictEqual((await api('PATCH', '/api/cases/1/status', lab, { status: 'in-manufacturing' })).status, 403, 'lab blocked from Case 1 status override');

        // SEC-03 unscoped broadcasting auth
        assert.strictEqual((await api('POST', '/broadcasting/auth', docB, { socket_id: '1.2', channel_name: 'presence-case.1.comments' })).status, 403, 'docB blocked from case 1 channel');
        assert.strictEqual((await api('POST', '/broadcasting/auth', noneUser, { socket_id: '1.2', channel_name: 'private-client.1.cases' })).status, 403, 'noneUser blocked from client 1 channel');

        // SEC-04 sanitized vto_intro_html
        const putDoc = await api('PUT', '/api/cases/1/treatment-plans/1/document', admin, {
            plan_document_data: { pdf_pages: { vto_intro_html: '<p>Safe</p><img src=x onerror=alert(1)><form action="https://evil.test"></form>' } }
        });
        assert.strictEqual(putDoc.status, 200);
        assert.strictEqual(putDoc.json.data.plan_document_data.pdf_pages.vto_intro_html, '<p>Safe</p>', 'Disallowed HTML tags stripped');

        // SEC-02 planner cannot approve; doctor approves; post-approval reject blocked
        assert.strictEqual((await api('POST', '/api/cases/1/treatment-plans/1/approve', planner, {})).status, 403, 'planner blocked from approving plan');
        assert.strictEqual((await api('POST', '/api/cases/1/treatment-plans/1/approve', docA, {})).status, 200, 'doctor approves pending plan');
        assert.strictEqual((await api('POST', '/api/cases/1/treatment-plans/1/reject', docA, { reason: 'late' })).status, 409, 'approved plan cannot be rejected');

        // SEC-08, SEC-09, SEC-10, SEC-11
        const fdLab = new FormData();
        fdLab.append('content', 'bypass');
        fdLab.append('attachments[]', new Blob(['%PDF-1.4\n%x\n'], { type: 'application/pdf' }), 'x.pdf');
        const labAtt = await fetch(`${BASE}/api/cases/3/comments`, { method: 'POST', headers: { Authorization: `Bearer ${lab}` }, body: fdLab });
        assert.strictEqual(labAtt.status, 403, 'lab cannot upload comment attachments');

        assert.strictEqual((await api('PUT', '/api/clients/1', docAssoc, { addresses: 'bad' })).status, 403, 'associate cannot edit client');
        assert.strictEqual((await api('GET', '/api/auth/user/locale?locale=ar', docA)).status, 404, 'GET locale mutation disabled');
        assert.strictEqual((await api('POST', '/api/invoices/1/record-payment', admin, { amount: 0.001 })).status, 400, 'sub-fils payment rejected');
        assert.strictEqual((await api('POST', '/api/cases/store-in-pipeline', docB, { case_id: 'REF-9999', patient_name: 'Ref Test', category: 'New Case', category_type: 'Aligners' })).status, 422, 'REF prefix rejected on New Case');
        assert.strictEqual((await api('GET', '/api/public/client-branding/1')).status, 404, 'numeric client branding rejected');
        assert.strictEqual((await api('GET', '/api/public/client-branding/wright-ortho')).status, 200, 'slug client branding works');

        // UX-03, UX-04, UX-05, UX-08, UX-10
        const case3 = await api('GET', '/api/cases/3', admin);
        assert.strictEqual(case3.json.data.client.is_manufacturing_active, 'YES', 'GET /api/cases/3 includes is_manufacturing_active');
        const fdAtt = new FormData();
        fdAtt.append('file', new Blob(['%PDF-1.4\n%ok\n'], { type: 'application/pdf' }), 'ok.pdf');
        const attRes = await fetch(`${BASE}/api/cases/1/attachments`, { method: 'POST', headers: { Authorization: `Bearer ${admin}` }, body: fdAtt });
        assert.strictEqual(attRes.status, 200, 'attachments accepts field "file"');

        const authDoc = await api('GET', '/api/auth/user', docA);
        assert.strictEqual(authDoc.json.data.firstName, 'Alexander', '/api/auth/user exposes data.firstName');
        assert.strictEqual(authDoc.json.assigned_role_modal.id, 1, 'doctor assigned_role_modal.id matches client_id 1');
        assert(authDoc.json.permissions.includes('evaluate_treatment_plans'), 'doctor has evaluate_treatment_plans');
        const authPlanner = await api('GET', '/api/auth/user', planner);
        assert.deepStrictEqual(authPlanner.json.permissions.slice().sort(), ['change_case_status', 'view_cases'], 'planner only views cases and sends them to QC');

        // DEV-02 real backup/restore verification
        const bak = await api('POST', '/api/admin/backups/create', admin, {});
        assert.strictEqual(bak.status, 200);
        if (bak.json?.filePath) createdBackups.push(bak.json.filePath);
        const postBak = await api('POST', '/api/cases/store-in-pipeline', docB, { case_id: 'ESMILE-POSTBAK', patient_name: 'Post Bak' });
        assert.strictEqual(postBak.status, 200);
        const postId = postBak.json.data.id;
        const rst = await api('POST', '/api/admin/backups/restore', admin, {});
        assert.strictEqual(rst.status, 200);
        assert.strictEqual((await api('GET', `/api/cases/${postId}`, admin)).status, 404, 'restore removes post-backup case');

        // SEC-05 canonical lockout across aliases
        await login('doctor', 'Wrong1!');
        await login('doctor', 'Wrong2!');
        await login('doctor.wright@velourcare.com', 'Wrong3!');
        await login('doctor@velourcare.com', 'Wrong4!');
        await login('doctor@velourcare.com', 'Wrong5!');
        const locked = await login('doctor', PASS);
        assert.strictEqual(locked.status, 429, 'canonical lockout spans aliases');

        console.log('ALL PONYTAIL REMEDIATION CHECKS PASSED');
    } finally {
        proc.kill('SIGTERM');
        for (const f of createdBackups) {
            try { fs.unlinkSync(f); } catch {}
        }
        if (fs.existsSync(uploadsDir)) {
            for (const f of fs.readdirSync(uploadsDir)) {
                if (!preUploads.has(f)) {
                    createdUploads.add(f);
                    try { fs.unlinkSync(path.join(uploadsDir, f)); } catch {}
                }
            }
        }
        for (const ext of ['', '-wal', '-shm']) {
            try { fs.unlinkSync(tmpDb + ext); } catch {}
        }
    }
})().catch(e => {
    console.error(e);
    process.exit(1);
});
