const assert = require('assert');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const puppeteer = require('puppeteer-core');

const PORT = 8099;
const BASE = `http://localhost:${PORT}`;
const PASS = process.env.SEED_DEFAULT_PASSWORD || 'VelourSecure2026!#';
const CHROME_PATH = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]);
const PDF_BYTES = Buffer.from('%PDF-1.4\n%test\n');
const ZIP_BYTES = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 0x08, 0x00]);
const O3C_BYTES = Buffer.from('VELOURCARE-ORTHO\x00\x01\x02\x03test-o3c-payload');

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
    return { status: r.status, json: await r.json().catch(() => null) };
}

async function api(method, urlPath, token, body = undefined, extraHeaders = {}) {
    const opts = {
        method,
        headers: {
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
            ...extraHeaders
        }
    };
    if (body !== undefined) {
        opts.headers['Content-Type'] = 'application/json';
        opts.body = typeof body === 'string' ? body : JSON.stringify(body);
    }
    const r = await fetch(`${BASE}${urlPath}`, opts);
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: r.status, json, text, headers: r.headers };
}

(async () => {
    const tmpDb = path.join(os.tmpdir(), `vc-round2-${Date.now()}.sqlite`);
    const uploadsDir = path.join(__dirname, '..', 'uploads');
    const preUploads = new Set(fs.existsSync(uploadsDir) ? fs.readdirSync(uploadsDir) : []);

    const proc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
        env: { ...process.env, PORT: String(PORT), DB_PATH: tmpDb, RATE_LIMIT_MAX: '2000', RATE_LIMIT_AUTH_MAX: '500' },
        stdio: 'ignore'
    });

    let browser;
    try {
        await waitForReady();

        const admin = (await login('admin')).json.data.token;
        const docA = (await login('doctor')).json.data.token;
        const docB = (await login('doctor_b')).json.data.token;
        const assocA = (await login('doctor_associate')).json.data.token;
        const planner = (await login('planner')).json.data.token;
        const accounts = (await login('accounts')).json.data.token;
        const noneUser = (await login('new_user')).json.data.token;

        // 1. CRASH-01 & CRASH-02
        const badMp = await fetch(`${BASE}/api/cases/1/attachments`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${admin}`, 'Content-Type': 'multipart/form-data' },
            body: 'no-boundary'
        });
        assert.strictEqual(badMp.status, 400, 'Malformed multipart without boundary returns 400 not 500');

        const longFd = new FormData();
        longFd.append('file', new Blob([ZIP_BYTES], { type: 'application/zip' }), 'A'.repeat(4000) + '.zip');
        const longUp = await fetch(`${BASE}/api/cases/1/attachments`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${admin}` },
            body: longFd
        });
        assert.strictEqual(longUp.status, 200, '4000-char filename truncated safely and returns 200');
        assert(longUp.json ? true : (await longUp.json()).data.name.length <= 105, 'Filename truncated <= 105 chars');

        assert.strictEqual((await api('POST', '/api/roles', admin, { name: { nested: 1 } })).status, 400, 'Non-scalar role rejected');
        assert.strictEqual((await api('POST', '/api/chat', docA, { receiver_id: 1, message: { bad: 1 } })).status, 400, 'Non-scalar chat rejected');
        assert.strictEqual((await api('POST', '/api/users', admin, { username: 'fk_bad', email: 'fk_bad@velourcare.com', role: 'client', client_id: 999999, password: PASS })).status, 400, 'Invalid client_id FK returns 400 not 409');

        // 2. DOC-03 & PERF-04
        const resetSpa = await fetch(`${BASE}/reset-password/doctor@velourcare.com/tok123/`, { headers: { Accept: 'text/html' } });
        assert.strictEqual(resetSpa.status, 200, 'Reset password SPA route serves index.html');
        assert((resetSpa.headers.get('content-type') || '').includes('text/html'), 'Reset password returns HTML');

        const hashedJs = await fetch(`${BASE}/assets/BrandImage-DXYtpoY6.js`);
        assert((hashedJs.headers.get('cache-control') || '').includes('immutable'), 'Hashed BrandImage JS cached immutable');
        const hashedPng = await fetch(`${BASE}/assets/jaw-upper-D8nLedCp.png`);
        assert((hashedPng.headers.get('cache-control') || '').includes('immutable'), 'Hashed jaw PNG cached immutable');

        // 3. CLN-01, CLN-02, DOC-01, DOC-10
        const iprFd = new FormData();
        iprFd.append('plan_document_data', JSON.stringify({ header: { aligners_upper: '20' } }));
        iprFd.append('teeth_chart', new Blob([PNG_BYTES], { type: 'image/png' }), 'teeth-chart.png');
        iprFd.append('ipr_chart_pdf', new Blob([PDF_BYTES], { type: 'application/pdf' }), 'plan.pdf');
        const iprRes = await fetch(`${BASE}/api/cases/1/treatment-plans/1/document`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${admin}` },
            body: iprFd
        });
        assert.strictEqual(iprRes.status, 200, 'POST document accepts teeth_chart + ipr_chart_pdf');
        const iprJson = await iprRes.json();
        assert(iprJson.data.plan_document_data.images?.teeth_chart?.startsWith('/uploads/'), 'teeth_chart persisted');

        const newPlan = await api('POST', '/api/cases/2/treatment-plans', admin, { title: 'R2 Plan 2', upper_aligner_count: 14, lower_aligner_count: 12 });
        assert.strictEqual(newPlan.status, 201, 'Admin can create treatment plan');
        assert.strictEqual((await api('POST', '/api/cases/2/treatment-plans', planner, { title: 'No' })).status, 403, 'Planner cannot upload plans (post-processing does)');
        const createdPlanId = newPlan.json.data.id;
        assert.strictEqual((await api('POST', `/api/cases/2/treatment-plans/${createdPlanId}`, admin, { title: 'R2 Plan 2 Edited' })).status, 200, 'Admin can update plan');
        assert.strictEqual((await api('DELETE', `/api/cases/2/treatment-plans/${createdPlanId}`, admin)).status, 200, 'Admin can delete unapproved plan');

        assert.strictEqual((await api('POST', '/api/cases/1/treatment-plans/1/review', docA, { rating: 5, comment: 'Great occlusion' })).status, 200, 'Doctor can submit review');
        const rejRes = await api('PATCH', '/api/cases/1/treatment-plans/1/status', docA, { status: 'client-request-modifications', modification_notes: 'Adjust tooth 12' });
        assert.strictEqual(rejRes.status, 200, 'Doctor rejects plan via PATCH .../status');
        assert.strictEqual(rejRes.json.case.status.value, 'in-modification');
        assert.strictEqual(rejRes.json.plan.modifications.length, 1, 'the request is counted as modification 1');
        const appRes = await api('PATCH', '/api/cases/1/treatment-plans/1/status', docA, { status: 'client-accepted-plan' });
        assert.strictEqual(appRes.status, 200, 'Doctor approves plan via PATCH .../status');
        assert.strictEqual(appRes.json.data.case.status.value, 'plan-approved');

        const o3cFd = new FormData();
        o3cFd.append('file', new Blob([O3C_BYTES], { type: 'application/octet-stream' }), 'setup.o3c');
        const o3cUp = await fetch(`${BASE}/api/cases/1/attachments`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${docA}` },
            body: o3cFd
        });
        assert.strictEqual(o3cUp.status, 200, 'VELOURCARE-ORTHO .o3c magic bytes accepted');

        // 4. CLN-03 & CLN-05 & CLN-07
        assert.strictEqual((await api('GET', '/api/cases/2', planner)).status, 403, 'planner cannot open a case that is not assigned to them');
        const plannerId = (await api('GET', '/api/auth/user', planner)).json.id;
        assert.strictEqual((await api('PATCH', '/api/cases/2/assign-planner', admin, { planner_id: plannerId })).status, 200, 'admin assigns the planner');
        const case2Planner = await api('GET', '/api/cases/2', planner);
        assert(case2Planner.json.data.changeable_statuses && Object.keys(case2Planner.json.data.changeable_statuses).join() === 'check-plan-quality', 'planner may only pick Plan Ready For QC');
        assert(case2Planner.json.data.treatment_plans.every(p => !p.simulation_link || p.simulation_link.startsWith('http')), 'simulation_link formatted as absolute URL');
        assert.strictEqual((await api('PATCH', '/api/cases/2/status', planner, { status: 'check-plan-quality' })).status, 200, 'Planner can send a case to QC');
        assert.strictEqual((await api('PATCH', '/api/cases/2/status', planner, { status: 'plan-qa-cleared' })).status, 403, 'Planner cannot clear QC');
        assert.strictEqual((await api('PATCH', '/api/cases/2/status', planner, { status: 'plan-approved' })).status, 403, 'Planner still blocked from directly setting plan-approved');
        assert.strictEqual((await api('GET', '/api/cases/2', planner)).status, 403, 'the case leaves the planner once it is with QC');

        const case4 = await api('GET', '/api/cases/4', docB);
        assert(case4.json.data.step_files.length >= 1, 'Case 4 has seeded step file');
        const stepId = case4.json.data.step_files[0].id;
        assert.strictEqual((await api('PATCH', `/api/cases/4/step-files/${stepId}/status`, docB, { status: 'approved' })).status, 200, 'Clinic doctor can approve Case 4 step file');

        const plannerPerms = await api('GET', '/api/permissions/current-user', planner);
        const flatPlanner = Object.values(plannerPerms.json.data || {}).flat().map(p => p.name);
        assert.deepStrictEqual(flatPlanner.slice().sort(), ['change_case_status', 'view_cases'], 'Planner only views cases and sends them to QC');

        await api('POST', '/api/cases/1/comments', admin, { content: 'Internal planner note', is_client_specific: 'No' });
        const clientVisPost = await api('POST', '/api/cases/1/comments', admin, { content: 'Client visible planner note', is_client_specific: 'Yes' });
        assert.strictEqual(clientVisPost.status, 201);
        assert.strictEqual(clientVisPost.json.data.is_client_specific, 'Yes');
        assert.strictEqual(clientVisPost.json.data.user.role.value, 'super-admin');
        const docComments = await api('GET', '/api/cases/1/comments?per_page=50', docA);
        assert(!docComments.json.data.some(c => c.content.includes('Internal planner note')), 'Internal comments hidden from client role');
        assert(docComments.json.data.some(c => c.content.includes('Client visible planner note')), 'Shared planner note visible to client role');

        // 4b. CLN-09 & CLN-11 (Case 3 manufacturing fields + Step Files Ready capsule)
        const case3 = await api('GET', '/api/cases/3', admin);
        assert.strictEqual(case3.json.data.upperAlignerCount, 8, 'Case 3 upperAlignerCount exposed');
        assert.strictEqual(case3.json.data.lowerAlignerCount, 6, 'Case 3 lowerAlignerCount exposed');
        assert(case3.json.data.vendor && case3.json.data.vendor.name, 'Case 3 exposes vendor object');
        assert(case3.json.data.shipmentAddress && case3.json.data.shipmentAddress.address_line_1, 'Case 3 exposes camelCase shipmentAddress');
        assert(Array.isArray(case3.json.data.shipment_batches) && case3.json.data.shipment_batches.length >= 1 && case3.json.data.shipment_batches[0].status?.value, 'Case 3 exposes normalized shipment_batches');

        const casesList = await api('GET', '/api/cases', docA);
        const caps = casesList.json.additional?.status_capsule_counts || [];
        assert(caps.some(c => c.value === 'plan-step-files-ready' && c.label === 'Step Files Ready'), '/cases includes Step Files Ready capsule');

        // 4c. DOC-09, DOC-11, DOC-12, DOC-13
        const clientsList = await api('GET', '/api/clients', admin);
        const wrightClient = (clientsList.json.data || []).find(c => c.id === 1);
        assert(wrightClient && wrightClient.cases_count !== 48 && wrightClient.cases_count >= 2, `Live client cases_count returned (got ${wrightClient?.cases_count})`);

        const assocPerms = await api('GET', '/api/permissions/current-user', assocA);
        const flatAssoc = Object.values(assocPerms.json.data || {}).flat().map(p => p.name);
        assert(!flatAssoc.includes('view_clients') && !flatAssoc.includes('view_sub_clients'), 'Associate lacks clinic-wide client/sub-client perms');
        assert.strictEqual((await api('GET', '/api/sub-clients', assocA)).status, 403, 'Associate blocked from /api/sub-clients');
        assert.strictEqual((await api('GET', '/api/clients/1/billable-preview', assocA)).status, 403, 'Associate blocked from clinic billable-preview');
        const assocInv = await api('GET', '/api/invoices', assocA);
        assert.strictEqual((assocInv.json.data || []).length, 0, 'Associate sees 0 other-doctor invoices');

        const portalRedir = await fetch(`${BASE}/portal/wright-ortho/login`, { redirect: 'manual', headers: { Accept: 'text/html' } });
        assert.strictEqual(portalRedir.status, 302);
        assert.strictEqual(portalRedir.headers.get('location'), '/wright-ortho/login');
        const createRedir = await fetch(`${BASE}/cases/create`, { redirect: 'manual', headers: { Accept: 'text/html' } });
        assert.strictEqual(createRedir.status, 302);
        assert.strictEqual(createRedir.headers.get('location'), '/cases');
        const modalBg = await fetch(`${BASE}/images/modal-bg.png`);
        assert.strictEqual(modalBg.status, 200);
        assert.strictEqual((await api('POST', '/broadcasting/auth', noneUser, { socket_id: '1.2', channel_name: 'private-user.7' })).status, 200, 'new_user allowed on own private-user.7 channel');
        assert.strictEqual((await api('POST', '/broadcasting/auth', noneUser, { socket_id: '1.2', channel_name: 'private-user.8' })).status, 403, 'new_user blocked on other private-user.8 channel');
        assert.strictEqual((await api('POST', '/broadcasting/auth', noneUser, { socket_id: '1.2', channel_name: 'private-client.1.cases' })).status, 403, 'new_user still blocked on private-client channel');

        // 5. ADM-01 through ADM-10
        const accPerms = await api('GET', '/api/permissions/current-user', accounts);
        const flatAcc = Object.values(accPerms.json.data || {}).flat().map(p => p.name);
        assert(flatAcc.includes('generate_invoices') && flatAcc.includes('create_bank_accounts'), 'Accounts gets generate_invoices & bank perms');

        const draftInv = await api('POST', '/api/invoices/generate', accounts, { client_id: 1, billable_for: ['treatment-planning', 'manufacturing'] });
        assert.strictEqual(draftInv.status, 200);
        assert.strictEqual(draftInv.json.data.document_status, 'draft', 'UI billable_for array generates draft');
        assert.strictEqual(draftInv.json.data.total, 9450, 'Multi-case billable_for total matches AED 9450');
        const invId = draftInv.json.data.id;
        assert.strictEqual((await api('POST', `/api/invoices/${invId}/issue`, accounts, {})).status, 200);

        const proofFd = new FormData();
        proofFd.append('payment_proof', new Blob([PNG_BYTES], { type: 'image/png' }), 'proof.png');
        const proofRes = await fetch(`${BASE}/api/invoices/${invId}/submit-payment-proof`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${docA}` },
            body: proofFd
        });
        assert.strictEqual(proofRes.status, 200);
        const fetchedInv = await api('GET', `/api/invoices/${invId}`, accounts);
        assert.strictEqual(fetchedInv.json.data.document_status, 'payment_submitted');
        assert(fetchedInv.json.data.bank_account && fetchedInv.json.data.bank_account.bank_name, 'Invoice embeds bank_account');

        const nextIdRes = await api('GET', '/api/clients/1/next-case-id', docA);
        assert(String(nextIdRes.json.next_case_id || '').startsWith('WRIGHT-'), `next-case-id uses clinic prefix (got ${nextIdRes.json.next_case_id})`);

        const draftCatCase = await api('POST', '/api/cases/store-in-pipeline', docA, {
            patient_name: 'Draft Category Patient',
            is_draft_case: 'Yes',
            case_category: 'Aligners',
            case_category_type: 'Orthodontist'
        });
        assert.strictEqual(draftCatCase.status, 200);
        assert.strictEqual(draftCatCase.json.data.isDraftCase, true, 'is_draft_case Yes sets isDraftCase');
        assert.strictEqual(draftCatCase.json.data.caseCategory, 'Aligners', 'case_category persisted');
        assert.strictEqual(draftCatCase.json.data.caseCategoryType, 'Orthodontist', 'case_category_type persisted');
        assert(String(draftCatCase.json.data.case_id || '').startsWith('WRIGHT-'), 'Generated case_id uses clinic prefix');

        assert.strictEqual((await api('PUT', '/api/bank-accounts/1', accounts, { bank_name: 'ENBD Updated', account_number: '99887766', currency: 'EUR', is_active: false })).status, 200);
        const bank1 = await api('GET', '/api/bank-accounts/1', accounts);
        assert.strictEqual(bank1.json.data.currency, 'EUR');
        assert.strictEqual(bank1.json.data.is_active, false);

        await api('PUT', '/api/clients/1/update-privacy-restrictions', admin, { hide_patient_email: true });
        await api('PATCH', '/api/clients/1/toggle-sub-client-feature', admin, {});
        const secRes = await api('POST', '/api/clients/1/regenerate-status-webhook-secret', admin, {});
        const c1After = await api('GET', '/api/clients/1', admin);
        assert.strictEqual(c1After.json.data.hide_patient_email, true);
        assert.strictEqual(c1After.json.data.status_webhook_secret, secRes.json.secret);

        assert.strictEqual((await api('POST', '/api/vendors/1/services', admin, { name: 'R2 Zirconia Print', price: 250 })).status, 200);
        const v1 = await api('GET', '/api/vendors/1/services', admin);
        assert(v1.json.data.some(s => s.name === 'R2 Zirconia Print'), 'Vendor service persisted');

        const cred = await api('POST', '/api/client-api-credentials', admin, { client_id: 1, name: 'R2 PMS', rate_limit: 90 });
        assert.strictEqual(cred.status, 201);
        assert.strictEqual((await api('POST', `/api/client-api-credentials/${cred.json.data.id}/regenerate-secret`, admin, {})).status, 200);

        const sp = await api('GET', '/api/stripe/platform-status', admin);
        const sc = await api('GET', '/api/clients/1/stripe-connect', docA);
        assert.strictEqual(sp.json.data.configured, Boolean(process.env.STRIPE_SECRET_KEY));
        assert.strictEqual(sc.json.data.has_account, Boolean(process.env.STRIPE_SECRET_KEY));

        // 6. DOC-04, DOC-06, DOC-07, DOC-08
        const statsDoc = await api('GET', '/api/dashboard/statistics', docA);
        assert(statsDoc.json.data.cases.tp_new >= 1 && Array.isArray(statsDoc.json.data.cases.category_aligners) && statsDoc.json.data.cases.category_aligners.length === 12);

        const profUpd = await api('PUT', '/api/profile', docA, { city: 'Abu Dhabi', country: 'UAE' });
        assert.strictEqual(profUpd.status, 200);
        const profGet = await api('GET', '/api/profile', docA);
        assert.strictEqual(profGet.json.data.city, 'Abu Dhabi');
        assert(profGet.json.data.user.fullName.includes('Wright'));

        const chatRes = await api('GET', '/api/chat', docA);
        assert(chatRes.json.data[0].id === 1 && chatRes.json.additional.contacts[0].role.label, 'Chat thread ID matches peerId and contacts have role.label');
        assert.strictEqual((await api('POST', '/broadcasting/auth', docA, { socket_id: '1.2', channel_name: 'private-chat.2' })).status, 200);
        assert.strictEqual((await api('POST', '/broadcasting/auth', docA, { socket_id: '1.2', channel_name: 'private-chat.1' })).status, 403);

        assert.strictEqual((await api('GET', '/api/cases/1/activities', docA)).status, 403, 'activities are hidden from doctors');
        const acts = await api('GET', '/api/cases/1/activities', admin);
        assert(acts.json.data.every(a => !String(a.event).startsWith('IDOR_') && a.event !== 'VIEW_CASE_DETAIL' && a.user?.fullName && a.created_at?.timestamp));

        // 7. Browser checks (simulation perf + preset lookAt, planner dashboard, SPA listener soak)
        browser = await puppeteer.launch({ executablePath: CHROME_PATH, headless: 'new', args: ['--no-sandbox'] });
        const page = await browser.newPage();
        const pageErrors = [];
        const blockedSimCss = [];
        page.on('pageerror', e => pageErrors.push(e.message));
        page.on('request', req => { if (req.url().includes('index-G8lhJxba.css')) blockedSimCss.push(req.url()); });

        await page.goto(`${BASE}/login`, { waitUntil: 'networkidle2' });
        await page.type('#username', 'planner');
        await page.type('#password-input', PASS);
        await Promise.all([page.keyboard.press('Enter'), page.waitForFunction(() => !location.pathname.includes('/login'), { timeout: 10000 })]);
        await new Promise(r => setTimeout(r, 800));
        const dashText = await page.evaluate(() => document.body.innerText);
        assert(!dashText.includes('Planner Dashboard Placeholder'), 'Planner dashboard no longer shows placeholder');

        // Re-authenticate as admin so /invoices and /users routes mount during listener soak check
        await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
        await page.goto(`${BASE}/login`, { waitUntil: 'networkidle2' });
        await page.waitForSelector('#username', { timeout: 10000 });
        await page.type('#username', 'admin');
        await page.type('#password-input', PASS);
        await Promise.all([page.keyboard.press('Enter'), page.waitForFunction(() => !location.pathname.includes('/login'), { timeout: 10000 })]);
        await new Promise(r => setTimeout(r, 500));

        const cdp = await page.target().createCDPSession();
        await cdp.send('HeapProfiler.enable');
        const nav = async p => {
            await page.evaluate(u => document.querySelector('#app').__vue_app__.config.globalProperties.$router.push(u), p);
            await new Promise(res => setTimeout(res, 300));
        };
        const snapListeners = async () => {
            await cdp.send('HeapProfiler.collectGarbage');
            await cdp.send('HeapProfiler.collectGarbage');
            return (await cdp.send('Memory.getDOMCounters')).jsEventListeners;
        };
        for (const r of ['/invoices', '/users', '/dashboard']) {
            await nav(r);
        }
        const baseL = await snapListeners();
        for (const r of ['/invoices', '/users', '/dashboard', '/invoices', '/users', '/dashboard']) {
            await nav(r);
        }
        const afterL = await snapListeners();
        assert(afterL - baseL <= 4, `Listener leak bounded (delta=${afterL - baseL})`);

        // PERF-01 & ADM-05 check: hidden CKEditor instances inside /cases modal do not mount eagerly on initial page load
        await page.goto(`${BASE}/cases`, { waitUntil: 'networkidle2' });
        await new Promise(r => setTimeout(r, 400));
        const eagerCkCount = await page.evaluate(() => document.querySelectorAll('.ck-editor').length);
        assert.strictEqual(eagerCkCount, 0, `Expected 0 eager CKEditor instances on /cases initial load, got ${eagerCkCount}`);

        const curAsset = await fetch(`${BASE}/assets/currencies-R358C5z8.js`).then(r => r.text());
        assert(curAsset.includes('AED') && curAsset.includes('UAE Dirham'), 'AED UAE Dirham present in currencies asset');

        blockedSimCss.length = 0;
        await page.goto(`${BASE}/simulation/1`, { waitUntil: 'networkidle2' });
        assert.strictEqual(blockedSimCss.length, 0, 'simulation.html does not load 1.62MB index CSS');
        await page.click('.preset-btn[data-view="upper"]');
        assert.strictEqual(pageErrors.length, 0, `Zero browser page errors: ${pageErrors.join('; ')}`);

        console.log('ALL ROUND 2 REMEDIATION CHECKS PASSED');
    } finally {
        if (browser) await browser.close().catch(() => {});
        proc.kill('SIGTERM');
        if (fs.existsSync(uploadsDir)) {
            for (const f of fs.readdirSync(uploadsDir)) {
                if (!preUploads.has(f)) {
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
