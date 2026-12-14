const assert = require('assert');
const http = require('http');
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

        console.log('ALL USER CREATION AND CASE ASSIGNMENT REGRESSION TESTS PASSED');
    } finally {
        server.close();
    }
})();
