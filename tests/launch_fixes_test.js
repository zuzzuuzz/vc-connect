// Regression checks for the pre-launch audit fixes. Self-contained: boots server.js in memory on its own port.
const assert = require('assert');
const { spawn } = require('child_process');
const path = require('path');

const PORT = 8097;
const BASE = `http://localhost:${PORT}`;
const PASS = process.env.SEED_DEFAULT_PASSWORD || 'VelourSecure2026!#';

async function api(method, urlPath, token, body) {
    const opts = { method, headers: token ? { Authorization: `Bearer ${token}` } : {} };
    if (body !== undefined) {
        opts.headers['Content-Type'] = 'application/json';
        opts.body = JSON.stringify(body);
    }
    const r = await fetch(`${BASE}${urlPath}`, opts);
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: r.status, json, text };
}
const login = async u => (await api('POST', '/api/auth/login', null, { username: u, password: PASS })).json.data.token;

(async () => {
    const env = { ...process.env, PORT: String(PORT), PERSIST_STATE: 'false', NODE_ENV: 'development', SEED_DEFAULT_PASSWORD: PASS, RATE_LIMIT_AUTH_MAX: '200' };
    const proc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env, stdio: 'ignore' });
    try {
        for (let i = 0; ; i++) {
            try { if ((await fetch(`${BASE}/api/health`)).ok) break; } catch {}
            if (i > 40) throw new Error('Server did not become ready');
            await new Promise(r => setTimeout(r, 200));
        }
        const admin = await login('admin');
        const lab = await login('lab');

        // Presence must not be swallowed by the :commentId route.
        assert.strictEqual((await api('POST', '/api/cases/1/comments/presence', admin, {})).status, 200, 'presence join');

        // Lab can move a manufacturing case forward and still sees it afterwards.
        assert.strictEqual((await api('PATCH', '/api/cases/1/status', admin, { status: 'in-manufacturing' })).status, 200);
        const ship = await api('PATCH', '/api/cases/1/status', lab, { status: 'ready-to-ship' });
        assert.strictEqual(ship.status, 200, `lab ready-to-ship: ${ship.text}`);
        assert.strictEqual((await api('GET', '/api/cases/1', lab)).status, 200, 'lab keeps the case after ready-to-ship');
        // ...but cannot push a case that never reached approval into shipping.
        assert.strictEqual((await api('PATCH', '/api/cases/2/status', admin, { status: 'in-planning' })).status, 200);
        assert.notStrictEqual((await api('PATCH', '/api/cases/2/status', lab, { status: 'ready-to-ship' })).status, 200, 'lab blocked before approval');

        // Sub-client users: no invoices, own clinic only.
        const mk = await api('POST', '/api/users', admin, { username: 'branchuser', email: 'branchuser@example.com', first_name: 'Branch', last_name: 'User', password: PASS, password_confirmation: PASS, role: 'sub-client', client_id: 2 });
        assert(mk.status < 300, `create sub-client user: ${mk.text}`);
        const sub = await login('branchuser');
        assert.strictEqual((await api('GET', '/api/invoices', sub)).status, 403, 'sub-client blocked from invoices');
        const subClients = (await api('GET', '/api/clients', sub)).json.data;
        assert(subClients.length === 1 && subClients[0].id === 2, 'sub-client sees only its own clinic');

        // List search / filter / sort.
        const found = (await api('GET', '/api/users?search%5Ball%5D=planner', admin)).json.data;
        assert(found.length >= 1 && found.every(u => /planner/i.test(`${u.name} ${u.username} ${u.email}`)), 'user search');
        const vendors = (await api('GET', '/api/users?filters%5Brole%5D=vendor', admin)).json.data;
        assert(vendors.length >= 1 && vendors.every(u => u.role_slug === 'vendor'), 'user role filter');
        const desc = (await api('GET', '/api/users?sort%5Bfield%5D=id&sort%5Bdirection%5D=desc', admin)).json.data;
        assert(desc[0].id > desc[desc.length - 1].id, 'user sort desc');
        const subs = (await api('GET', '/api/sub-clients?filters%5Bclient%5D=1', admin)).json.data;
        assert(subs.length >= 1 && subs.every(s => Number(s.parent_client_id) === 1), 'sub-clients filtered by clinic');

        // Webhook secret is only visible to admins on the clinic edit route.
        const regen = await api('POST', '/api/clients/1/regenerate-status-webhook-secret', admin, {});
        assert(regen.json.secret, 'secret returned once');
        assert(!(await api('GET', '/api/cases/1', lab)).text.includes(regen.json.secret), 'secret not leaked through case payloads');
        assert(!(await api('GET', '/api/clients/1', await login('planner'))).text.includes(regen.json.secret), 'secret hidden from non-admins');

        // Money: no payments on a cancelled invoice.
        const inv = (await api('GET', '/api/invoices', admin)).json.data.find(i => i.payment_status !== 'paid');
        if (inv) {
            await api('POST', `/api/invoices/${inv.id}/cancel`, admin, {});
            assert.strictEqual((await api('POST', `/api/invoices/${inv.id}/mark-paid`, admin, {})).status, 409, 'cancelled invoice cannot be paid');
        }

        // A plain admin can never touch or become a super admin; the last super admin stays.
        const mkAdmin = await api('POST', '/api/users', admin, { username: 'plain_admin', email: 'plain_admin@example.com', first_name: 'Plain', last_name: 'Admin', password: PASS, password_confirmation: PASS, role: 'admin' });
        const plainId = mkAdmin.json.data.id;
        const plain = await login('plain_admin');
        for (const [m, p, b] of [
            ['POST', '/api/users/2/update-role', { role: 'super-admin' }],
            ['PUT', '/api/users/' + plainId, { role_slug: 'super-admin' }],
            ['POST', '/api/users/1/update-role', { role: 'planner' }],
            ['PATCH', '/api/users/1/update-status', { status: 'inactive' }],
            ['PATCH', '/api/users/1/change-password', { password: PASS + 'x' }],
            ['DELETE', '/api/users/1', undefined],
            ['POST', '/api/admin/backups/create', {}]
        ]) assert.strictEqual((await api(m, p, plain, b)).status, 403, 'plain admin blocked: ' + m + ' ' + p);
        assert.strictEqual((await api('PUT', '/api/users/3', plain, { first_name: 'Plan' })).status, 200, 'plain admin still manages normal users');
        assert.strictEqual((await api('POST', '/api/users/1/update-role', admin, { role: 'planner' })).status, 409, 'last super admin cannot be demoted');

        // Labs get the patient name but no contact or ID details.
        const labCase = (await api('GET', '/api/cases', lab)).json.data[0];
        assert(labCase && labCase.patient_name && labCase.patient_email === null && labCase.patient.phone === null, 'lab sees no patient contact');

        // Clinic side: saving the default address keeps the list; drafts finalise; clinical fields persist; events notify.
        const doc = await login('doctor');
        const addrCount = async () => (await api('GET', '/api/clients/1', doc)).json.data.shipment_addresses.length;
        const addrBefore = await addrCount();
        await api('PUT', '/api/clients/1/edit-shipment-addresses', doc, { default_shipment_address_id: 1 });
        assert(addrBefore > 0 && await addrCount() === addrBefore, 'default-address save keeps all addresses');
        const draft = (await api('POST', '/api/cases/store-in-pipeline', doc, { patient_name: 'Draft P', patient_gender: 'male', patient_residency_type: 'local', is_draft_case: 'Yes', case_category: 'Aligners', case_category_type: 'Dentist', planning_delivery_time: '24 hrs', treatment_plan: '<p>T</p><script>x</script>' })).json.data;
        await api('POST', '/api/cases/' + draft.id + '/update-draft-pipeline', doc, { patient_name: 'Draft P', is_draft_case: 'No' });
        await api('PUT', '/api/cases/' + draft.id, doc, { needs_ipr: 'Yes' });
        const saved = (await api('GET', '/api/cases/' + draft.id, doc)).json.data;
        assert(saved.isDraftCase === false && saved.needsIpr === 'Yes' && saved.treatmentPlan === '<p>T</p>' && saved.planningDuration.deliveryTime === '24 hrs' && saved.patient.id === draft.id, 'draft finalised and clinical fields kept');
        assert(!Array.isArray(saved.attachments), 'attachments are grouped by slot');
        await api('PATCH', '/api/cases/1/status', admin, { status: 'in-manufacturing' });
        assert((await api('GET', '/api/notifications?tab=case_lifecycle', doc)).json.data.some(n => n.action_destination === '/cases/1/view'), 'status change notifies the doctor');

        // Staff side: coordinators cannot approve plans, internal status notes stay internal, tracking IDs are kept, clinics with cases stay, banned clinics are locked out.
        await api('POST', '/api/users', admin, { username: 'coord_t', email: 'coord_t@example.com', first_name: 'Co', last_name: 'Ord', password: PASS, password_confirmation: PASS, role: 'case-coordinator' });
        assert.strictEqual((await api('PATCH', '/api/cases/2/status', await login('coord_t'), { status: 'plan-approved' })).status, 403, 'coordinator cannot approve a plan');
        await api('PATCH', '/api/cases/2/status', admin, { status: 'in-planning', comment: 'STAFF-ONLY-NOTE', is_client_specific: 'No' });
        assert(!(await api('GET', '/api/cases/2/comments', doc)).text.includes('STAFF-ONLY-NOTE'), 'internal status note hidden from the doctor');
        await api('PATCH', '/api/cases/1/status', lab, { status: 'package-in-transit', package_tracking_id: 'TRK-1' });
        assert.strictEqual((await api('GET', '/api/cases/1', doc)).json.data.package_tracking_id, 'TRK-1', 'tracking ID is stored');
        assert.strictEqual((await api('DELETE', '/api/clients/2', admin)).status, 409, 'clinic with cases cannot be deleted');
        await api('PATCH', '/api/clients/2/update-status', admin, { status: 'banned' });
        assert.strictEqual((await api('POST', '/api/auth/login', null, { username: 'doctor_b', password: PASS })).status, 403, 'banned clinic cannot log in');
        await api('PATCH', '/api/clients/2/update-status', admin, { status: 'active' });

        // Restore keeps users linked to their clinics.
        process.env.NODE_ENV = 'development';
        const db = require('../db').createDatabase(':memory:');
        const linked = () => db.sqlite.prepare('SELECT COUNT(*) c FROM users WHERE client_id IS NOT NULL').get().c;
        const before = linked();
        db.restoreSnapshot(JSON.parse(JSON.stringify(db.exportSnapshot())));
        assert(before > 0 && linked() === before, 'restore keeps user clinic links');

        console.log('ALL LAUNCH FIX CHECKS PASSED');
    } finally {
        proc.kill();
    }
})().catch(e => {
    console.error(e);
    process.exit(1);
});
