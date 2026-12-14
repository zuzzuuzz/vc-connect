const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { createDatabase, NO_EMAIL_PREFIX } = require('../db');
const { createApp } = require('../server');

const PASS = process.env.SEED_DEFAULT_PASSWORD || 'VelourSecure2026!#';

async function api(base, method, urlPath, token = null, body = undefined) {
    const headers = { Accept: 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    const opts = { method, headers };
    if (body !== undefined) {
        headers['Content-Type'] = 'application/json';
        opts.body = JSON.stringify(body);
    }
    const res = await fetch(`${base}${urlPath}`, opts);
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, json, text };
}

(async () => {
    const db = createDatabase(':memory:');
    const { app } = createApp({ db });
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;

    try {
        const loginAdmin = await api(base, 'POST', '/api/auth/login', null, { username: 'admin', password: PASS });
        assert.strictEqual(loginAdmin.status, 200, 'Admin login succeeds');
        const adminToken = loginAdmin.json.data.token;

        // 1. Optional email: create multiple users with email: "" (like Create New User modal)
        const createAhmad = await api(base, 'POST', '/api/users', adminToken, {
            role: 'planner',
            gender: 'male',
            first_name: 'Ahmad',
            last_name: 'Khan',
            username: 'ahmad',
            email: '',
            password: 'Password123@',
            password_confirmation: 'Password123@'
        });
        assert.strictEqual(createAhmad.status, 201, `Creating user without email succeeds (got ${createAhmad.status}: ${createAhmad.text})`);
        assert.strictEqual(createAhmad.json.data.email, '', 'Created user email serializes as empty string');
        const ahmadId = createAhmad.json.data.id;

        const createBilal = await api(base, 'POST', '/api/users', adminToken, {
            role: 'planner',
            gender: 'male',
            first_name: 'Bilal',
            last_name: 'Ali',
            username: 'bilal',
            email: '',
            password: 'Password123@',
            password_confirmation: 'Password123@'
        });
        assert.strictEqual(createBilal.status, 201, 'Second user without email does not hit UNIQUE email collision');
        assert.strictEqual(createBilal.json.data.email, '', 'Second user email serializes as empty string');

        // Verify GET /api/users hides internal sentinel
        const listUsers = await api(base, 'GET', '/api/users?per_page=50', adminToken);
        assert.strictEqual(listUsers.status, 200);
        const ahmadListed = listUsers.json.data.find(u => u.id === ahmadId);
        assert(ahmadListed && ahmadListed.email === '', 'GET /api/users returns empty string for blank email');

        // Login works with username, rejects internal sentinel
        const ahmadLogin = await api(base, 'POST', '/api/auth/login', null, { username: 'ahmad', password: 'Password123@' });
        assert.strictEqual(ahmadLogin.status, 200, 'User created without email can log in by username');
        const sentinelLogin = await api(base, 'POST', '/api/auth/login', null, { username: `${NO_EMAIL_PREFIX}ahmad`, password: 'Password123@' });
        assert.strictEqual(sentinelLogin.status, 401, 'Internal no-email sentinel cannot be used to log in');

        // Password reset request for user without email returns clean 422 + errors object
        const resetNoEmail = await api(base, 'POST', `/api/users/${ahmadId}/send-reset-password-request`, adminToken);
        assert.strictEqual(resetNoEmail.status, 422);
        assert.strictEqual(resetNoEmail.json.message, 'Email does not exist.');
        assert.strictEqual(Object.values(resetNoEmail.json.errors)[0][0], resetNoEmail.json.message);

        // Updating permissions & changing password for a user without email succeeds (no "Email does not exist." error)
        const bilalId = createBilal.json.data.id;
        const grantPerm = await api(base, 'POST', `/api/permissions/${bilalId}/user`, adminToken, { permissions: ['view_users'] });
        assert.strictEqual(grantPerm.status, 200, `POST /api/permissions/:id/user for no-email user succeeds (got ${grantPerm.status}: ${grantPerm.text})`);

        const getBilalAfterGrant = await api(base, 'GET', `/api/users/${bilalId}`, adminToken);
        assert.strictEqual(getBilalAfterGrant.status, 200);
        const bilalPermNames = getBilalAfterGrant.json.data.permissions.map(p => p.name);
        const bilalRolePermNames = getBilalAfterGrant.json.data.role.permissions.map(p => p.name);
        assert(bilalPermNames.includes('view_users'), 'Custom permission view_users appears in user permissions');
        assert(!bilalRolePermNames.includes('view_users'), 'Custom permission view_users is NOT locked in role.permissions');

        const revokePerm = await api(base, 'POST', `/api/permissions/${bilalId}/user`, adminToken, { permissions: [] });
        assert.strictEqual(revokePerm.status, 200);
        const getBilalAfterRevoke = await api(base, 'GET', `/api/users/${bilalId}`, adminToken);
        assert.strictEqual(getBilalAfterRevoke.status, 200);
        assert(!getBilalAfterRevoke.json.data.permissions.some(p => p.name === 'view_users'), 'Custom permission view_users removed cleanly');

        const changePassNoEmail = await api(base, 'PATCH', `/api/users/${bilalId}/change-password`, adminToken, { password: 'NewPassword456@' });
        assert.strictEqual(changePassNoEmail.status, 200, `PATCH /api/users/:id/change-password for no-email user succeeds (got ${changePassNoEmail.status}: ${changePassNoEmail.text})`);
        const bilalNewLogin = await api(base, 'POST', '/api/auth/login', null, { username: 'bilal', password: 'NewPassword456@' });
        assert.strictEqual(bilalNewLogin.status, 200, 'No-email user can log in after admin password change');

        // 2. All UI roles in USER_FILTER_OPTIONS work on POST /api/users
        const createCoord = await api(base, 'POST', '/api/users', adminToken, {
            role: 'case-coordinator',
            gender: 'female',
            first_name: 'Nadia',
            last_name: 'Tariq',
            username: 'nadia_coord',
            email: 'nadia@velourcare.com',
            password: 'Password123@',
            password_confirmation: 'Password123@'
        });
        assert.strictEqual(createCoord.status, 201, `case-coordinator creation succeeds (got ${createCoord.status}: ${createCoord.text})`);
        assert(createCoord.json.data.permissions.includes('change_case_planner'), 'case-coordinator receives default permissions');
        assert(!createCoord.json.data.permissions.includes('view_invoices'), 'case-coordinator does not receive view_invoices');

        const coordLogin = await api(base, 'POST', '/api/auth/login', null, { username: 'nadia_coord', password: 'Password123@' });
        assert.strictEqual(coordLogin.status, 200);
        const coordToken = coordLogin.json.data.token;
        const coordPermsRes = await api(base, 'GET', '/api/permissions/current-user', coordToken);
        assert.strictEqual(coordPermsRes.status, 200);
        const flatCoordPerms = Object.values(coordPermsRes.json.data || {}).flat().map(p => p.name);
        assert(!flatCoordPerms.includes('view_invoices'), 'case-coordinator /api/permissions/current-user omits view_invoices');
        const coordInvoicesRes = await api(base, 'GET', '/api/invoices', coordToken);
        assert.strictEqual(coordInvoicesRes.status, 403, 'case-coordinator blocked from GET /api/invoices (403)');

        const createSubClient = await api(base, 'POST', '/api/users', adminToken, {
            role: 'sub-client',
            gender: 'male',
            first_name: 'Sub',
            last_name: 'Doctor',
            username: 'sub_doc',
            email: 'subdoc@velourcare.com',
            password: 'Password123@',
            password_confirmation: 'Password123@'
        });
        assert.strictEqual(createSubClient.status, 201, `sub-client creation succeeds (got ${createSubClient.status}: ${createSubClient.text})`);

        // sub-client without client_id is strictly isolated (0 cases)
        const subLogin = await api(base, 'POST', '/api/auth/login', null, { username: 'sub_doc', password: 'Password123@' });
        assert.strictEqual(subLogin.status, 200);
        const subCases = await api(base, 'GET', '/api/cases', subLogin.json.data.token);
        assert.strictEqual(subCases.status, 200);
        assert.strictEqual(subCases.json.total, 0, 'Unattached sub-client sees 0 cases');
        const subCase1 = await api(base, 'GET', '/api/cases/1', subLogin.json.data.token);
        assert(subCase1.status === 403 || subCase1.status === 404, `Unattached sub-client blocked from case 1 (got ${subCase1.status})`);

        // 3. 4xx errors include `errors` so Axios interceptor displays real message
        const dupUser = await api(base, 'POST', '/api/users', adminToken, {
            role: 'planner',
            gender: 'male',
            first_name: 'Ahmad',
            last_name: 'Dup',
            username: 'ahmad',
            email: '',
            password: 'Password123@',
            password_confirmation: 'Password123@'
        });
        assert.strictEqual(dupUser.status, 409);
        assert.strictEqual(Object.values(dupUser.json.errors)[0][0], dupUser.json.message);

        const badRole = await api(base, 'POST', '/api/users', adminToken, {
            role: 'nonexistent-role',
            gender: 'male',
            first_name: 'Bad',
            last_name: 'Role',
            username: 'bad_role_u',
            email: '',
            password: 'Password123@',
            password_confirmation: 'Password123@'
        });
        assert.strictEqual(badRole.status, 400);
        assert.strictEqual(Object.values(badRole.json.errors)[0][0], badRole.json.message);

        // 4. Delete demo planner #3, verify GET /api/cases/1 refreshes planners & PATCH assign-planner persists
        const del3 = await api(base, 'DELETE', '/api/users/3', adminToken);
        assert.strictEqual(del3.status, 200);

        const case1Initial = await api(base, 'GET', '/api/cases/1', adminToken);
        assert.strictEqual(case1Initial.status, 200);
        const plannersMap = case1Initial.json?.additional?.filter_options?.planners;
        assert(plannersMap && typeof plannersMap === 'object', 'GET /api/cases/1 includes additional.filter_options.planners');
        assert.strictEqual(plannersMap['3'], undefined, 'Deleted planner #3 is excluded from planners dropdown');
        assert.strictEqual(plannersMap[String(ahmadId)], 'Ahmad Khan', 'Newly created planner appears in planners dropdown');

        const assignDeleted = await api(base, 'PATCH', '/api/cases/1/assign-planner', adminToken, { planner_id: 3 });
        assert.strictEqual(assignDeleted.status, 400);
        assert.strictEqual(Object.values(assignDeleted.json.errors)[0][0], assignDeleted.json.message);

        const assignAhmad = await api(base, 'PATCH', '/api/cases/1/assign-planner', adminToken, { planner_id: ahmadId });
        assert.strictEqual(assignAhmad.status, 200, `Assigning newly created planner succeeds (got ${assignAhmad.status}: ${assignAhmad.text})`);
        assert.strictEqual(assignAhmad.json.data.planner.id, ahmadId);
        assert.strictEqual(assignAhmad.json.data.planner.fullName, 'Ahmad Khan');

        const case1AfterAssign = await api(base, 'GET', '/api/cases/1', adminToken);
        assert.strictEqual(case1AfterAssign.status, 200);
        assert.strictEqual(case1AfterAssign.json.data.planner_id, ahmadId, 'planner_id persists on GET /api/cases/1');
        assert.strictEqual(case1AfterAssign.json.data.planner?.id, ahmadId, 'planner object persists on GET /api/cases/1');
        assert.strictEqual(case1AfterAssign.json.data.planner?.fullName, 'Ahmad Khan');

        // Deleting assigned planner clears resolved planner back to null instead of returning stale JSON
        const delAhmad = await api(base, 'DELETE', `/api/users/${ahmadId}`, adminToken);
        assert.strictEqual(delAhmad.status, 200);
        const case1AfterDelete = await api(base, 'GET', '/api/cases/1', adminToken);
        assert.strictEqual(case1AfterDelete.status, 200);
        assert.strictEqual(case1AfterDelete.json.data.planner, null, 'Deleted planner resolves to null on GET /api/cases/1');

        // 5. .webp & .stl attachment uploads succeed; HTML disguised as .webp is rejected
        const webpBytes = Buffer.concat([Buffer.from('RIFF\x18\x00\x00\x00WEBPVP8 ', 'binary'), Buffer.alloc(16, 0)]);
        const fdWebp = new FormData();
        fdWebp.append('file_type', 'case-images');
        fdWebp.append('files[]', new Blob([webpBytes], { type: 'image/webp' }), 'aligner.webp');
        const upWebp = await fetch(`${base}/api/cases/1/attachments`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${coordToken}` },
            body: fdWebp
        });
        const upWebpJson = await upWebp.json();
        assert.strictEqual(upWebp.status, 200, `Valid .webp upload succeeds (got ${upWebp.status}: ${JSON.stringify(upWebpJson)})`);
        await api(base, 'DELETE', `/api/cases/1/attachments/${upWebpJson.data.id}`, adminToken);

        const fdStl = new FormData();
        fdStl.append('file_type', 'stl-upper-jaw');
        fdStl.append('files[]', new Blob([Buffer.from('solid jaw\nendsolid jaw\n')], { type: 'model/stl' }), 'cz.stl');
        const upStl = await fetch(`${base}/api/cases/1/attachments`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${coordToken}` },
            body: fdStl
        });
        const upStlJson = await upStl.json();
        assert.strictEqual(upStl.status, 200, `Valid .stl upload succeeds (got ${upStl.status}: ${JSON.stringify(upStlJson)})`);
        await api(base, 'DELETE', `/api/cases/1/attachments/${upStlJson.data.id}`, adminToken);

        const fdEvilWebp = new FormData();
        fdEvilWebp.append('file_type', 'case-images');
        fdEvilWebp.append('files[]', new Blob([Buffer.from('<html><script>alert(1)</script></html>')], { type: 'image/webp' }), 'evil.webp');
        const upEvil = await fetch(`${base}/api/cases/1/attachments`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${coordToken}` },
            body: fdEvilWebp
        });
        assert.strictEqual(upEvil.status, 400, 'HTML disguised as .webp is rejected with 400');

        // 6. Zero legacy CCO branding across public/ .js and .html files
        const scanDir = dir => {
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                const full = path.join(dir, entry.name);
                if (entry.isDirectory()) scanDir(full);
                else if (/\.(js|html)$/i.test(entry.name)) {
                    const txt = fs.readFileSync(full, 'utf8');
                    assert(!/\bCCO\b/.test(txt), `Unexpected legacy CCO string in ${full}`);
                }
            }
        };
        scanDir(path.join(__dirname, '..', 'public'));

        // 7. Super Admin uses nomair.dt@gmail.com; login works with username, nomair.dt@gmail.com, and legacy alias admin@velourcare.com
        const adminProfile = await api(base, 'GET', '/api/auth/user', adminToken);
        assert.strictEqual(adminProfile.status, 200);
        assert.strictEqual(adminProfile.json.email, 'nomair.dt@gmail.com', 'Super Admin email defaults to nomair.dt@gmail.com');

        const loginByNewEmail = await api(base, 'POST', '/api/auth/login', null, { username: 'nomair.dt@gmail.com', password: PASS });
        assert.strictEqual(loginByNewEmail.status, 200, 'Super Admin can log in using nomair.dt@gmail.com');

        const loginByLegacyAlias = await api(base, 'POST', '/api/auth/login', null, { username: 'admin@velourcare.com', password: PASS });
        assert.strictEqual(loginByLegacyAlias.status, 200, 'Legacy alias admin@velourcare.com still logs into Super Admin');

        // 8. Forgot-password -> persistent hashed token -> reset-password -> login round trip with emailSender
        const sentEmails = [];
        const dbMail = createDatabase(':memory:');
        const { app: mailApp } = createApp({
            db: dbMail,
            emailSender: async payload => {
                sentEmails.push(payload);
                return { sent: true, simulated: false, transport: 'mock' };
            }
        });
        const mailServer = http.createServer(mailApp);
        await new Promise(resolve => mailServer.listen(0, '127.0.0.1', resolve));
        const mailBase = `http://127.0.0.1:${mailServer.address().port}`;
        try {
            const unknownForgot = await api(mailBase, 'POST', '/api/auth/forgot-password', null, { email: 'random_unregistered@gmail.com' });
            assert.strictEqual(unknownForgot.status, 200);
            assert(unknownForgot.json.message.includes('If that email address'), 'Unknown email keeps anti-enumeration message');
            assert.strictEqual(sentEmails.length, 0, 'Unregistered email does not trigger outbound emailSender');

            const realForgot = await api(mailBase, 'POST', '/api/auth/forgot-password', null, { email: 'nomair.dt@gmail.com' });
            assert.strictEqual(realForgot.status, 200);
            assert(realForgot.json.message.includes('If that email address'), 'Registered email returns consistent anti-enumeration message');
            assert.strictEqual(sentEmails.length, 1, 'Registered email triggers outbound emailSender once');
            assert.strictEqual(sentEmails[0].to, 'nomair.dt@gmail.com');
            assert.strictEqual(sentEmails[0].from.email, 'noreply@velourcareortho.online');

            const tokenMatch = sentEmails[0].text.match(/\/reset-password\/nomair\.dt%40gmail\.com\/([0-9a-f]{64})\//i);
            assert(tokenMatch, `Expected reset URL with encoded email and 64-hex token in email body: ${sentEmails[0].text}`);
            const capturedToken = tokenMatch[1];

            // Raw token must NOT be stored plaintext in SQLite password_reset_tokens
            const tokenRows = dbMail.sqlite.prepare('SELECT token_hash FROM password_reset_tokens').all();
            assert.strictEqual(tokenRows.length, 1);
            assert.notStrictEqual(tokenRows[0].token_hash, capturedToken, 'Reset token is stored hashed, not plaintext');

            const completeReset = await api(mailBase, 'POST', '/api/auth/reset-password', null, {
                email: 'nomair.dt@gmail.com',
                token: capturedToken,
                password: 'ResetPassword789@',
                password_confirmation: 'ResetPassword789@'
            });
            assert.strictEqual(completeReset.status, 200, `Reset password with captured email token succeeds (got ${completeReset.status}: ${completeReset.text})`);

            const reuseReset = await api(mailBase, 'POST', '/api/auth/reset-password', null, {
                email: 'nomair.dt@gmail.com',
                token: capturedToken,
                password: 'ResetPassword999@',
                password_confirmation: 'ResetPassword999@'
            });
            assert.strictEqual(reuseReset.status, 400, 'Consumed password reset token cannot be reused');

            const loginReset = await api(mailBase, 'POST', '/api/auth/login', null, { username: 'nomair.dt@gmail.com', password: 'ResetPassword789@' });
            assert.strictEqual(loginReset.status, 200, 'Login with newly reset password succeeds');

            // Restore password back to PASS cleanly
            const restoreForgot = await api(mailBase, 'POST', '/api/auth/forgot-password', null, { email: 'nomair.dt@gmail.com' });
            assert.strictEqual(restoreForgot.status, 200);
            const restoreMatch = sentEmails[1].text.match(/\/reset-password\/nomair\.dt%40gmail\.com\/([0-9a-f]{64})\//i);
            assert(restoreMatch);
            const restoreRes = await api(mailBase, 'POST', '/api/auth/reset-password', null, {
                email: 'nomair.dt@gmail.com',
                token: restoreMatch[1],
                password: PASS,
                password_confirmation: PASS
            });
            assert.strictEqual(restoreRes.status, 200, 'Restore password back to default PASS succeeds');
        } finally {
            mailServer.close();
        }

        console.log('ALL USER CREATION AND CASE ASSIGNMENT REGRESSION TESTS PASSED');
    } finally {
        server.close();
    }
})();
