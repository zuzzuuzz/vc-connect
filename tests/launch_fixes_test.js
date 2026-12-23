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
        assert.strictEqual((await api('GET', '/api/cases/1', lab)).json.data.shipment_batches.at(-1).status.value, 'ready-to-ship', "the lab's timeline (newest batch) follows the case's production step");
        assert.strictEqual((await api('GET', '/api/vendors/1/services/as-filter-options', lab)).status, 200, "the lab's case page gets its services list");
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

        // Workflow: doctor's case -> front office assigns a planner -> planner hands to QC -> QC prepares the plan and sends it to the doctor
        // -> doctor approves (or asks for changes, back to the planner) -> post-processing uploads step files and runs manufacturing.
        for (const [u, role] of [['qc_t', 'qa'], ['pp_t', 'post-processing'], ['admin_t', 'admin']]) {
            assert.strictEqual((await api('POST', '/api/users', admin, { username: u, email: u + '@example.com', first_name: 'T', last_name: 'T', password: PASS, password_confirmation: PASS, role })).status, 201, 'create ' + role);
        }
        const plannerT = await login('planner'), qcT = await login('qc_t'), ppT = await login('pp_t'), coordT = await login('coord_t'), adminT = await login('admin_t');
        const plannerId = (await api('GET', '/api/auth/user', plannerT)).json.id;
        const caseIds = async tok => (await api('GET', '/api/cases?per_page=50', tok)).json.data.map(c => c.id);
        const opens = async (t, id = 3) => (await api('GET', '/api/cases/' + id, t)).status;
        const setStatus = async (t, status) => (await api('PATCH', '/api/cases/3/status', t, { status })).status;
        const told = async (t, re) => (await api('GET', '/api/notifications?per_page=100', t)).json.data.filter(n => n.action_destination === '/cases/3/view' && re.test(n.title)).length;
        // Until a case is assigned, the planner neither lists nor opens it; the front office always does.
        await api('PATCH', '/api/cases/3/status', admin, { status: 'newly-created' });
        // Only a planner can be given a case, so 'unassigned from this planner' means given to another planner.
        const otherPlanner = (await api('POST', '/api/users', admin, { username: 'other_planner', first_name: 'Other', last_name: 'Planner', password: PASS, role: 'planner' })).json.data.id;
        assert.strictEqual((await api('PATCH', '/api/cases/3/assign-planner', admin, { planner_id: 1 })).status, 400, 'an admin cannot be picked as the planner');
        assert.strictEqual((await api('PATCH', '/api/cases/3/assign-planner', coordT, { planner_id: (await api('GET', '/api/auth/user', coordT)).json.id })).status, 400, 'nor can a coordinator');
        const unassign = id => api('PATCH', `/api/cases/${id}/assign-planner`, admin, { planner_id: otherPlanner });
        for (const id of await caseIds(admin)) await unassign(id);
        assert.deepStrictEqual(await caseIds(plannerT), [], 'planner lists nothing while no case is assigned to them');
        assert.strictEqual(await opens(plannerT), 403, 'planner cannot open an unassigned case');
        assert((await caseIds(coordT)).includes(3) && (await caseIds(admin)).includes(3), 'front office sees the unassigned case');
        await api('PATCH', '/api/cases/3/status', admin, { status: 'newly-created' });
        assert.strictEqual((await api('PATCH', '/api/cases/3/assign-planner', coordT, { planner_id: plannerId })).status, 200, 'coordinator assigns the planner');
        assert.strictEqual((await api('GET', '/api/cases/3', admin)).json.data.status.value, 'in-planning', 'a new case starts planning when it gets a planner');
        assert.strictEqual(await told(plannerT, /assigned to you for planning/), 1, 'the planner is told about the assignment');
        assert.deepStrictEqual(await caseIds(plannerT), [3], 'planner lists only the assigned case');
        assert.strictEqual(await setStatus(plannerT, 'plan-qa-cleared'), 403, 'planner cannot clear QC');
        assert.strictEqual(await setStatus(coordT, 'in-planning'), 403, 'coordinator cannot change status');
        assert.strictEqual(await opens(qcT), 403, 'QC cannot open a case that is not ready for QC');
        assert.strictEqual(await setStatus(plannerT, 'check-plan-quality'), 200, 'planner sends case to QC');
        assert.strictEqual(await opens(plannerT), 403, 'the case leaves the planner once it is with QC');
        // QC: only cases waiting for QC. QC sends back, clears, prepares the plan and sends it to the doctor.
        assert.deepStrictEqual(await caseIds(qcT), [3], 'a lone QC lists exactly the cases waiting for QC');
        assert.strictEqual(await told(qcT, /Plan Ready For QC/), 1, 'QC is told when a case arrives');
        assert.strictEqual(await told(ppT, /./), 0, 'post-processing hears nothing about a case it cannot open yet');
        assert.strictEqual(await setStatus(qcT, 'start-manufacturing'), 403, 'QC cannot send a case to manufacturing');
        const qcPerms = (await api('GET', '/api/auth/user', qcT)).json.permissions;
        assert(qcPerms.includes('create_treatment_plans') && !qcPerms.some(p => /activit|step_files|manufacturing|comment|poke/.test(p)), 'QC holds plan rights but no activity, step-file, manufacturing or discussion rights');
        for (const part of ['comments', 'activities', 'step-files']) assert.strictEqual((await api('GET', '/api/cases/3/' + part, qcT)).status, 403, 'QC cannot read case ' + part);
        assert.strictEqual((await api('DELETE', '/api/cases/3', coordT)).status, 403, 'coordinator cannot delete a case');
        assert.strictEqual(await setStatus(qcT, 'plan-needs-correction'), 200, 'QC sends the case back to the planner');
        assert.strictEqual(await opens(qcT), 403, 'and it leaves QC');
        assert.strictEqual((await api('POST', '/api/cases/3/treatment-plans', plannerT, { title: 'no' })).status, 403, 'planner cannot upload a plan');
        assert.strictEqual(await setStatus(plannerT, 'check-plan-quality'), 200, 'planner hands the corrected case back to QC');
        assert.strictEqual(await setStatus(qcT, 'plan-qa-cleared'), 200, 'QC clears the plan');
        await api('PATCH', '/api/cases/2/status', admin, { status: 'check-plan-quality' });
        assert.strictEqual((await api('PATCH', '/api/cases/2/status', qcT, { status: 'review-treatment-plan' })).status, 409, 'QC cannot send a case to the doctor without a plan');
        await api('PATCH', '/api/cases/2/status', admin, { status: 'in-planning' });
        const readyBefore = await told(doc, /ready for review/);
        const simUrl = 'https://viewer.example.com/?mlink=https://cases.example.com/a/b.iiwgl&p=SECRET';
        const qcPlan = await api('POST', '/api/cases/3/treatment-plans', qcT, { title: 'QC plan', simulation_link: simUrl });
        assert.strictEqual(qcPlan.status, 201, 'QC creates the treatment plan');
        // A simulation link keeps every parameter (the viewer's password is the second one); a script link is refused.
        assert.strictEqual(qcPlan.json.data.simulation_link, simUrl, 'simulation link is stored unchanged');
        assert.strictEqual((await api('GET', '/api/cases/3', admin)).json.data.status.value, 'treatment-plan-uploaded', 'adding the plan marks the case Treatment Plan Uploaded');
        assert.strictEqual(await told(doc, /ready for review|Plan Ready For QC|QC Cleared|Needs Correction|plan added/i), readyBefore, 'the doctor hears nothing of the hand-overs inside the team');
        assert.strictEqual(await opens(qcT), 200, 'QC keeps the case while preparing the plan');
        const early = await api('PATCH', '/api/cases/3/status', qcT, { status: 'review-treatment-plan' });
        assert.ok(early.status === 409 && /IPR chart PDF/.test(early.json.message) && !/simulation/.test(early.json.message), 'QC cannot send a plan that has no IPR chart PDF');
        const chartForm = new FormData();
        chartForm.append('ipr_chart_file', new Blob([Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n')], { type: 'application/pdf' }), 'ipr.pdf');
        const chartRes = await fetch(`${BASE}/api/cases/3/treatment-plans/${qcPlan.json.data.id}`, { method: 'POST', headers: { Authorization: `Bearer ${qcT}` }, body: chartForm });
        assert.strictEqual(chartRes.status, 200, 'QC uploads the IPR chart PDF');
        assert.strictEqual(await setStatus(qcT, 'review-treatment-plan'), 200, 'QC sends the plan to the doctor');
        assert.strictEqual(await told(doc, /ready for review/), readyBefore + 1, 'now the doctor is told');
        assert.strictEqual(await opens(qcT), 403, 'the case leaves QC once the plan is with the doctor');
        // Doctor asks for changes: back to the planner, same road again. Every doctor action is announced.
        const planUrl = '/api/cases/3/treatment-plans/' + qcPlan.json.data.id;
        assert.strictEqual((await api('POST', planUrl + '/reject', doc, { notes: 'more space please' })).status, 200, 'doctor asks for changes');
        assert.strictEqual(await opens(plannerT), 200, 'the case is back with the planner');
        assert.strictEqual(await told(plannerT, /Modification 1 requested/), 1, 'planner is told of the change request');
        assert.strictEqual(await told(admin, /Modification 1 requested/), 1, 'so is the front office');
        assert.strictEqual(await setStatus(plannerT, 'check-plan-quality'), 200);
        // The plan that was sent stays as a record; the answer is a new plan, titled as modification 1 of this case.
        const resend = await api('PATCH', '/api/cases/3/status', qcT, { status: 'review-treatment-plan' });
        assert.ok(resend.status === 409 && /new treatment plan for Modification 1/.test(resend.json.message), 'QC cannot re-send the plan the doctor sent back');
        assert.strictEqual((await api('PUT', planUrl, qcT, { title: 'changed' })).status, 409, 'nor change it');
        const modForm = new FormData();
        modForm.append('title', 'QC plan'); modForm.append('simulation_link', simUrl);
        modForm.append('ipr_chart_file', new Blob([Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n')], { type: 'application/pdf' }), 'ipr2.pdf');
        const modPlan = await (await fetch(`${BASE}/api/cases/3/treatment-plans`, { method: 'POST', headers: { Authorization: `Bearer ${qcT}`, Accept: 'application/json' }, body: modForm })).json();
        assert.strictEqual(modPlan.data.title, 'Modification 1 - QC plan', 'the new plan is titled as the modification');
        const history = (await api('GET', '/api/cases/3/treatment-plans', admin)).json.data;
        const sentBack = history.find(p => p.id === qcPlan.json.data.id);
        assert(history.length >= 2 && sentBack.modifications.length === 1 && sentBack.modifications[0].index === 1 && sentBack.ipr_chart_file_url, 'super admin still has the plan that was sent, with its modification request');
        assert.strictEqual(await setStatus(qcT, 'review-treatment-plan'), 200, 'QC sends the modified plan');
        assert.strictEqual((await api('POST', planUrl + '/reject', doc, { notes: 'again' })).status, 409, 'a plan can be sent back only once');
        assert.strictEqual(await opens(ppT), 403, 'post-processing cannot open a case before the doctor approves');
        assert.strictEqual((await api('POST', '/api/cases/3/treatment-plans/' + modPlan.data.id + '/approve', doc)).status, 200, 'doctor approves');
        assert.strictEqual(await told(ppT, /Treatment plan approved/), 1, 'post-processing is told of the approval');
        assert.strictEqual(await told(admin, /Treatment plan approved/), 1, 'so is the front office');
        assert(await opens(plannerT) === 403 && await opens(qcT) === 403, 'an approved case is with neither planner nor QC');
        // Post-processing: step files, then manufacturing through to delivery.
        assert.strictEqual(await opens(ppT), 200, 'post-processing gets the case on approval');
        const noFiles = await api('PATCH', '/api/cases/3/status', ppT, { status: 'plan-step-files-ready' });
        assert.ok(noFiles.status === 409 && /Upload the step files/.test(noFiles.json.message), 'post-processing cannot mark Step Files Ready before uploading step files');
        assert.strictEqual(await setStatus(ppT, 'in-manufacturing'), 409, 'nor jump ahead into production without them');
        const rarForm = new FormData();
        rarForm.append('zip_file', new Blob([Buffer.concat([Buffer.from('526172211a0700', 'hex'), Buffer.alloc(32)])]), 'steps.rar');
        assert.strictEqual((await fetch(`${BASE}/api/cases/3/step-files`, { method: 'POST', headers: { Authorization: `Bearer ${ppT}` }, body: rarForm })).status, 200, '.rar step file accepted');
        assert.strictEqual(await setStatus(ppT, 'treatment-plan-uploaded'), 403, 'post-processing cannot move a case backwards');
        assert.strictEqual(await setStatus(ppT, 'plan-step-files-ready'), 200, 'post-processing marks step files ready');
        // Doctors do not see activities; only the super admin sees how many clinics exist.
        assert.strictEqual((await api('GET', '/api/cases/1/activities', doc)).status, 403, 'doctor cannot read activities');
        assert.strictEqual((await api('GET', '/api/dashboard/statistics', adminT)).json.data.clients, undefined, 'plain admin gets no clinic count');
        assert((await api('GET', '/api/dashboard/statistics', admin)).json.data.clients.total > 0, 'super admin gets the clinic count');
        // A new case counts down from its chosen delivery time.
        const timed = await api('POST', '/api/cases/store-in-pipeline', doc, { patient_name: 'Timer Patient', case_category: 'aligners', planning_delivery_time: '24 hrs' });
        const timedCase = (await api('GET', '/api/cases/' + (timed.json.data?.id || timed.json.case?.id), doc)).json.data;
        const hoursLeft = (Date.parse(timedCase.planningDuration.deadline.iso_date) - Date.now()) / 3600e3;
        assert(hoursLeft > 23.9 && hoursLeft <= 48.1, 'deadline is 24 working hours after creation (a Sunday adds up to 24h), got ' + hoursLeft);
        assert(!(await caseIds(plannerT)).includes(timedCase.id), 'a doctor\'s new case does not reach the planner by itself');

        // Post-processing only adds; deleting is the super admin's unless granted; hand-set permissions can also take a right away.
        const ppPlan = (await api('POST', '/api/cases/3/treatment-plans', ppT, { title: 'To delete' })).json.data.id;
        assert.strictEqual((await api('POST', '/api/cases/store-in-pipeline', ppT, { client_id: 1, patient_name: 'No Case' })).status, 403, 'post-processing cannot create a case');
        assert.strictEqual((await api('DELETE', '/api/cases/3/treatment-plans/' + ppPlan, ppT)).status, 403, 'post-processing cannot delete');
        assert.strictEqual((await api('DELETE', '/api/cases/3/treatment-plans/' + ppPlan, adminT)).status, 403, 'plain admin cannot delete');
        const ppUser = (await api('GET', '/api/auth/user', ppT)).json;
        assert.strictEqual((await api('POST', '/api/permissions/' + ppUser.id + '/user', adminT, { permissions: ['delete_treatment_plans'] })).status, 403, 'plain admin cannot hand out permissions');
        // The permission page sends only the extra boxes ticked for that user; the role's rights must survive that save.
        await api('POST', '/api/permissions/' + ppUser.id + '/user', admin, { permissions: ['delete_treatment_plans'] });
        assert.strictEqual((await api('DELETE', '/api/cases/3/treatment-plans/' + ppPlan, ppT)).status, 200, 'granted delete right works');
        assert((await api('GET', '/api/auth/user', ppT)).json.permissions.includes('view_cases'), 'saving extras keeps the rights from the role');
        assert((await api('GET', '/api/cases/3/activities', ppT)).text.includes('Uploaded step file steps.rar'), 'upload history names the file');
        // Post-processing sees a case from the doctor's approval until delivery, and nothing earlier.
        const ppStages = ['plan-approved', 'plan-step-files-needed', 'plan-step-files-ready', 'steps-revision-requested', 'start-manufacturing', 'in-manufacturing', 'ready-to-ship', 'ready-for-shipment', 'package-in-transit'];
        const ppCases = (await api('GET', '/api/cases?per_page=50', ppT)).json.data;
        assert(ppCases.length > 0 && ppCases.every(c => ppStages.includes(c.status.value)), 'post-processing lists only approved and production-stage cases');
        const notReady = (await api('GET', '/api/cases?per_page=50', admin)).json.data.find(c => !ppStages.includes(c.status.value));
        assert.strictEqual((await api('GET', '/api/cases/' + notReady.id, ppT)).status, 403, 'post-processing cannot open an earlier case');
        assert.strictEqual(await setStatus(ppT, 'in-manufacturing'), 200, 'post-processing starts production');
        assert.strictEqual(await opens(ppT), 200, 'and keeps the case while it is in production');
        assert.strictEqual((await api('POST', '/api/cases/3/shipment-batches/notify-next', admin)).status, 200);
        assert.strictEqual(await told(doc, /next aligner batch/), 1, 'Notify Next Batch really tells the doctor');
        assert.strictEqual(await setStatus(ppT, 'ready-to-ship'), 200, 'post-processing runs the later production steps too');
        const acts = (await api('GET', '/api/cases/3/activities', ppT)).json.data;
        assert(acts.some(x => x.description === 'Changed status to Ready to Ship') && acts.every(x => /^\d{4}-\d\d-\d\d \d\d:\d\d$/.test(x.created_at.human_readable)), 'activities show status names and plain times');
        assert.strictEqual(await setStatus(ppT, 'package-delivered'), 200, 'post-processing marks the package delivered');
        assert.strictEqual(await opens(ppT), 403, 'a delivered case leaves post-processing');
        await api('PATCH', '/api/cases/3/status', admin, { status: 'start-manufacturing' });
        const badPlan = await api('POST', '/api/cases/3/treatment-plans', admin, { title: 'Bad', simulation_link: 'javascript:alert(1)' });
        assert(!String(badPlan.json.data.simulation_link).includes('javascript'), 'a script link is not stored');
        // With two QC users, each sees only the cases assigned to them.
        await api('PATCH', '/api/cases/1/status', admin, { status: 'check-plan-quality' });
        const qc2 = (await api('POST', '/api/users', admin, { username: 'qc2_t', email: 'qc2_t@example.com', first_name: 'T', last_name: 'T', password: PASS, password_confirmation: PASS, role: 'qa' })).json.data.id;
        assert.strictEqual((await api('PATCH', '/api/cases/1/assign-qa', coordT, { qa_id: qc2 })).status, 200, 'coordinator assigns a case to QC');
        assert.deepStrictEqual(await caseIds(await login('qc2_t')), [1], 'QC sees only its assigned case');
        assert.strictEqual((await api('GET', '/api/cases/1', qcT)).status, 403, 'another QC cannot open it');
        // The dashboard counts only what the role can open.
        assert.strictEqual((await api('GET', '/api/dashboard/statistics', await login('qc2_t'))).json.data.cases.total_cases, 1, 'QC dashboard counts only its waiting cases');
        await api('PATCH', '/api/cases/2/assign-planner', admin, { planner_id: plannerId });
        assert.strictEqual((await api('GET', '/api/dashboard/statistics', plannerT)).json.data.cases.total_cases, (await caseIds(plannerT)).length, 'planner dashboard counts only its own cases');
        for (const p of ['/api/sub-clients', '/api/vendors', '/api/vendors/1']) assert.strictEqual((await api('GET', p, plannerT)).status, 403, 'planner cannot read ' + p);

        // Planner: view and send to QC only. Shipment addresses: super admin only. Chat: clinics reach the front office, and new messages can be polled.
        assert.strictEqual((await api('PUT', '/api/cases/2', plannerT, { chief_complaint: 'x' })).status, 403, 'planner cannot edit a case');
        assert.strictEqual((await api('PATCH', '/api/cases/2/assign-planner', plannerT, { planner_id: 3 })).status, 403, 'planner cannot assign');
        const newAddr = { title: 'T', address_line_1: '1 Road', city: 'Dubai', country: 'UAE' };
        assert.strictEqual((await api('POST', '/api/clients/1/shipment-addresses', doc, newAddr)).status, 403, 'doctor cannot add a shipment address');
        assert.strictEqual((await api('PATCH', '/api/cases/1/shipment-address', doc, newAddr)).status, 403, 'doctor cannot change a case shipment address');
        assert.strictEqual((await api('POST', '/api/clients/1/shipment-addresses', adminT, newAddr)).status, 403, 'plain admin cannot either');
        assert.strictEqual((await api('POST', '/api/clients/1/shipment-addresses', admin, newAddr)).status, 200, 'super admin can');
        const coordId = (await api('GET', '/api/auth/user', coordT)).json.id;
        const cursor = (await api('GET', '/api/chat/poll?after=-1', coordT)).json.last_id;
        assert.strictEqual((await api('POST', '/api/chat', doc, { receiver_id: coordId, message: 'poll me' })).status, 200, 'doctor can message a coordinator');
        assert.strictEqual((await api('POST', '/api/chat', doc, { receiver_id: ppUser.id, message: 'no' })).status, 403, 'doctor cannot message back-office staff');
        const polled = (await api('GET', '/api/chat/poll?after=' + cursor, coordT)).json.data;
        assert(polled.length === 1 && polled[0].message === 'poll me', 'new chat message is delivered by the poll');
        assert.strictEqual((await api('GET', '/api/chat/poll?after=' + cursor, doc)).json.data.length, 0, 'poll returns only messages sent to me');
        // Doctors: no clinic list right; they manage docSub clients of their own clinic only.
        const docPerms = (await api('GET', '/api/auth/user', doc)).json.permissions;
        assert(!docPerms.includes('view_clients') && docPerms.includes('create_sub_clients'), 'doctor has sub-client rights but not the clinic list');
        const docSub = await api('POST', '/api/sub-clients', doc, { client_name: 'Doc Sub', parent_id: 2 });
        assert.strictEqual(docSub.status, 200, 'doctor creates a docSub client');
        assert.strictEqual(docSub.json.data.parent_client_id, 1, 'it always lands in the doctor\'s own clinic');
        assert.strictEqual((await api('PUT', '/api/sub-clients/' + docSub.json.data.id, doc, { name: 'Doc Sub 2' })).status, 200, 'doctor edits it');
        const docB = await login('doctor_b');
        assert.strictEqual((await api('PUT', '/api/sub-clients/' + docSub.json.data.id, docB, { name: 'x' })).status, 403, 'a doctor of another clinic cannot touch it');
        assert(!(await api('GET', '/api/sub-clients', docB)).json.data.some(x => x.id === docSub.json.data.id), 'nor see it');
        // The page's own form: a prefix check first, then a multipart post that also carries the sub client's login.
        assert.strictEqual((await api('GET', '/api/clients/verify-case-id-prefix?case_id_prefix=ZZT', doc)).status, 200, 'doctor can check a prefix');
        assert.strictEqual((await api('GET', '/api/clients/verify-case-id-prefix?case_id_prefix=ZZT', plannerT)).status, 403, 'back-office roles cannot');
        const subForm = new FormData();
        for (const [k, v] of Object.entries({ client_name: 'Form Sub', case_id_prefix: 'ZZT', username: 'sub_form', password: PASS, password_confirmation: PASS })) subForm.append(k, v);
        assert.strictEqual((await fetch(`${BASE}/api/sub-clients`, { method: 'POST', headers: { Authorization: `Bearer ${doc}` }, body: subForm })).status, 200, 'the form creates a sub client');
        const subT = await login('sub_form');
        const subMe = (await api('GET', '/api/auth/user', subT)).json;
        assert(subMe.role_slug === 'sub-client' && Number(subMe.client_id) === 1, 'its login works and sits inside the doctor\'s clinic');
        assert.deepStrictEqual(await caseIds(subT), [], 'a new sub client sees none of the clinic\'s other cases');
        const dupForm = new FormData();
        for (const [k, v] of Object.entries({ client_name: 'Dup', username: 'sub_form', password: PASS })) dupForm.append(k, v);
        assert.strictEqual((await fetch(`${BASE}/api/sub-clients`, { method: 'POST', headers: { Authorization: `Bearer ${doc}` }, body: dupForm })).status, 409, 'a taken username is refused');
        assert(!(await api('GET', '/api/sub-clients', doc)).json.data.some(x => x.name === 'Dup'), 'and no half-made sub client is left behind');
        // Chat permissions: planners have no chat, only the super admin edits who may chat with whom, and a typed file link unlocks nothing.
        assert.strictEqual((await api('GET', '/api/chat', plannerT)).status, 403, 'planner has no chat');
        assert.strictEqual((await api('POST', '/api/chat', admin, { receiver_id: 3, message: 'x' })).status, 403, 'nobody can message a planner');
        const plannerPerms = (await api('GET', '/api/auth/user', plannerT)).json.permissions;
        assert.deepStrictEqual(plannerPerms.slice().sort(), ['change_case_status', 'view_cases'], 'planner holds only view and change-status');
        for (const part of ['comments', 'activities', 'treatment-plans', 'step-files']) {
            assert.strictEqual((await api('GET', '/api/cases/2/' + part, plannerT)).status, 403, 'planner cannot read case ' + part);
        }
        assert.strictEqual((await api('POST', '/api/cases/2/comments', plannerT, { content: 'x' })).status, 403, 'planner cannot post in the case discussion');
        assert.strictEqual((await api('GET', '/api/cases/2', plannerT)).status, 200, 'planner can still open the case');
        // Back-office roles have no chat unless the super admin ticks it on.
        assert.strictEqual((await api('GET', '/api/chat', ppT)).status, 403, 'post-processing has no chat by default');
        assert.strictEqual((await api('POST', '/api/chat', admin, { receiver_id: ppUser.id, message: 'x' })).status, 403, 'front office cannot message back-office roles by default');
        assert.strictEqual((await api('PUT', '/api/chat/rules', adminT, { rules: {} })).status, 403, 'plain admin cannot edit chat permissions');
        const chatRules = (await api('GET', '/api/chat/rules', admin)).json.data.rules;
        assert.strictEqual((await api('PUT', '/api/chat/rules', admin, { rules: { client: [...chatRules.client, 'post-processing'] } })).status, 200);
        assert.strictEqual((await api('POST', '/api/chat', doc, { receiver_id: ppUser.id, message: 'now allowed' })).status, 200, 'super admin can allow a new pairing');
        assert.strictEqual((await api('PUT', '/api/chat/rules', admin, { rules: { client: [] } })).status, 200);
        assert.strictEqual((await api('POST', '/api/chat', doc, { receiver_id: coordId, message: 'x' })).status, 403, 'a role with no ticks has no chat');
        assert.strictEqual((await api('PUT', '/api/chat/rules', admin, { rules: chatRules })).status, 200);
        const sneaky = await api('POST', '/api/chat', doc, { receiver_id: coordId, message: 'see /uploads/sample-treatment-models.zip' });
        assert(!sneaky.json.data.message.includes('/uploads/'), 'a typed file link is stripped');

        // Pen test: guards read the path the way the router does (any letter case), and side routes enforce the same rules as the main ones.
        assert.strictEqual((await api('PUT', '/api/users/' + plainId, plain, { role: 'admin', role_slug: 'super-admin' })).status, 403, 'a second role field cannot smuggle in super-admin');
        assert.strictEqual((await api('GET', '/api/chat/rules', plain)).status, 403, 'plain admin is still not a super admin');
        for (const p of ['/api/Cases/2/comments', '/API/CASES/2/ACTIVITIES', '/api/cases/2/Step-Files']) {
            assert.strictEqual((await api('GET', p, plannerT)).status, 403, 'closed section stays closed in any letter case: ' + p);
        }
        assert.strictEqual((await api('PATCH', '/api/Cases/1/step-files/1/status', plannerT, { status: 'revision-requested' })).status, 403, 'planner cannot move a case through the step-file route');
        const doomed = (await api('POST', '/api/users', admin, { username: 'doomed', email: 'doomed@example.com', first_name: 'D', last_name: 'U', password: PASS, password_confirmation: PASS, role: 'planner' })).json.data.id;
        assert.strictEqual((await api('DELETE', '/api/Users/' + doomed, plain)).status, 403, 'delete rule holds in any letter case');
        assert.strictEqual((await api('DELETE', `/api/users/${doomed}/`, plain)).status, 403, 'delete rule holds with a trailing slash');
        const clinicBefore = (await api('GET', '/api/clients/1', admin)).json.data;
        const moved = await api('PUT', '/api/clients/1', doc, { addresses: [{ id: 1, title: 'X', address_line_1: 'Elsewhere', is_default: true }] });
        assert(moved.status === 403 && /super admin/.test(moved.json.message), 'a clinic changing its address is told why it cannot');
        const renamed = await api('PUT', '/api/clients/1', doc, { case_id_prefix: 'STOLEN', login_uri: 'stolen' });
        assert(renamed.status === 403 && /VelourCare/.test(renamed.json.message), 'a clinic changing its prefix is told why it cannot');
        assert.strictEqual((await api('PUT', '/api/clients/1', doc, { phone: clinicBefore.phone, addresses: clinicBefore.addresses, case_id_prefix: clinicBefore.case_id_prefix })).status, 200, 'a form that re-sends unchanged locked fields still saves');
        // Back-office roles work from the case: no clinic record, and no addresses in the case filters.
        for (const t of [plannerT, qcT, ppT, await login('lab'), await login('accounts')]) {
            assert.strictEqual((await api('GET', '/api/clients/1', t)).status, 404, 'back-office role cannot fetch a clinic record');
        }
        const plannerClinics = (await api('GET', '/api/cases/filter-options', plannerT)).text;
        assert(plannerClinics.includes(clinicBefore.name) && !plannerClinics.includes(clinicBefore.addresses[0].address_line_1), 'planner filter lists clinic names without addresses');
        assert.strictEqual((await api('GET', '/api/clients/1/billable-preview', await login('accounts'))).status, 200, 'accounts keeps the billing preview');
        assert.strictEqual((await api('GET', '/api/clients/1', coordT)).status, 200, 'coordinator still opens a clinic to create cases');
        await api('PUT', '/api/clients/1/update-account-details', doc, { balance: 0 });
        const clinicAfter = (await api('GET', '/api/clients/1', admin)).json.data;
        for (const k of ['addresses', 'case_id_prefix', 'login_uri', 'balance']) {
            assert.deepStrictEqual(clinicAfter[k], clinicBefore[k], 'a clinic cannot change its own ' + k);
        }
        const noteForm = new FormData();
        noteForm.append('content', 'staff only');
        noteForm.append('is_internal', 'true');
        noteForm.append('attachments[]', new Blob([Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n')], { type: 'application/pdf' }), 'staff-note.pdf');
        assert.strictEqual((await fetch(`${BASE}/api/cases/2/comments`, { method: 'POST', headers: { Authorization: `Bearer ${admin}` }, body: noteForm })).status, 201, 'staff note with a file');
        const staffFile = (await api('GET', '/api/cases/2', admin)).text.match(/\/uploads\/[^"]*staff-note\.pdf/)[0];
        assert(!(await api('GET', '/api/cases/2', doc)).text.includes('staff-note.pdf'), 'clinic does not see a staff-note file listed');
        assert.strictEqual((await api('GET', staffFile, doc)).status, 404, 'clinic cannot download a staff-note file');
        assert.strictEqual((await api('GET', staffFile, admin)).status, 200, 'staff still can');
        const pdfHead = (await fetch(BASE + staffFile, { headers: { Authorization: `Bearer ${admin}` } })).headers.get('content-disposition');
        assert(/^inline; filename="staff-note\.pdf"$/.test(pdfHead), 'a PDF opens in the browser under its own name: ' + pdfHead);

        // History for the super admin: who did what and when, searchable, with the person's name.
        const hist = await api('GET', '/api/audit-logs?per_page=100&q=status%20changed', admin);
        assert.ok(hist.status === 200 && hist.json.data.length > 0 && hist.json.data.every(a => a.action === 'CASE_STATUS_CHANGED' && a.timestamp), 'history search finds status changes');
        assert.ok(hist.json.data.some(a => a.user_name), 'history rows carry the person\'s name');
        assert.strictEqual((await api('GET', '/api/audit-logs?q=no-such-thing-xyz', admin)).json.total, 0, 'history search narrows to nothing for an unknown word');

        // Plan document: a new one can take pictures, its pictures can be read back, and the chart PDF has a readable name.
        const picPlan = (await api('POST', '/api/cases/2/treatment-plans', admin, { title: 'Pictures', simulation_link: 'https://viewer.example.com/?a=1' })).json.data;
        const freshDoc = (await api('GET', `/api/cases/2/treatment-plans/${picPlan.id}/document`, admin)).json.data.plan_document_data;
        assert.ok(freshDoc.images && typeof freshDoc.images === 'object' && freshDoc.pdf_pages.include_smile_summary === true, 'a new plan document has a place for pictures and its picture pages switched on');
        const picForm = new FormData();
        picForm.append('plan_document_data', JSON.stringify({ images: {}, pdf_pages: { include_smile_summary: false } }));
        picForm.append('initial_bite', new Blob([Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')], { type: 'image/png' }), 'bite.png');
        picForm.append('ipr_chart_pdf', new Blob([Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n')], { type: 'application/pdf' }), 'plan-document-9.pdf');
        const picSave = await (await fetch(`${BASE}/api/cases/2/treatment-plans/${picPlan.id}/document`, { method: 'POST', headers: { Authorization: `Bearer ${admin}` }, body: picForm })).json();
        const picUrl = picSave.data.plan_document_data.images.initial_bite;
        assert.strictEqual((await fetch(`${BASE}/storage${picUrl}`, { headers: { Authorization: `Bearer ${admin}` } })).status, 200, 'a picture saved in the plan document can be opened again');
        const chartHead = (await fetch(`${BASE}${picSave.data.ipr_chart_file_url}`, { headers: { Authorization: `Bearer ${admin}` } })).headers.get('content-disposition');
        assert.ok(/^inline; filename="IPR-Chart-[\w-]+\.pdf"$/.test(chartHead), 'the generated chart has a readable name: ' + chartHead);
        assert.strictEqual((await api('GET', `/api/cases/2/treatment-plans/${picPlan.id}/document`, admin)).json.data.plan_document_data.pdf_pages.include_smile_summary, false, 'a saved page choice is kept');

        // A case the office creates for a clinic still reaches that clinic's doctor.
        const officeForm = new FormData();
        for (const [k, v] of Object.entries({ patient_first_name: 'Office', patient_last_name: 'Made', patient_name: 'Office Made', patient_gender: 'Male', case_category: 'New Case', case_category_type: 'Aligners', client_id: '1', is_draft_case: 'No' })) officeForm.append(k, v);
        const officeCase = await (await fetch(`${BASE}/api/cases/store-in-pipeline`, { method: 'POST', headers: { Authorization: `Bearer ${admin}` }, body: officeForm })).json();
        const docNotes = (await api('GET', '/api/notifications?per_page=100', doc)).json.data.filter(n => n.action_destination === `/cases/${officeCase.data.id}/view`);
        assert.strictEqual(docNotes.length, 1, 'the clinic doctor is told about a case the office created for the clinic');

        // A plan document holds one image per slot, so its save takes more than the usual 10 files.
        const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
        const docForm = new FormData();
        docForm.append('plan_document_data', '{}');
        for (let i = 0; i < 25; i++) docForm.append('slot_' + i, new Blob([png], { type: 'image/png' }), `slot-${i}.png`);
        const docSave = await fetch(`${BASE}/api/cases/1/treatment-plans/1/document`, { method: 'POST', headers: { Authorization: `Bearer ${admin}` }, body: docForm });
        assert.strictEqual(docSave.status, 200, 'plan document saves with 25 images');
        assert.strictEqual(Object.keys((await docSave.json()).data.plan_document_data.images).length, 25, 'every image slot is kept');

        // Live notifications: the page polls for what is newer than the last id it saw; a doctor's comment, new case and chat message all arrive.
        const pollNew = async (t, after) => (await api('GET', '/api/notifications/poll?after=' + after, t)).json;
        const adminSeen = (await pollNew(admin, -1)).last_id, plannerSeen = (await pollNew(plannerT, -1)).last_id;
        assert.deepStrictEqual((await pollNew(admin, -1)).data, [], 'a first poll replays nothing');
        assert.strictEqual((await api('POST', '/api/cases/2/comments', doc, { content: 'question from the clinic' })).status, 201);
        const caseForm = new FormData();
        for (const [k, v] of Object.entries({ patient_first_name: 'Nina', patient_last_name: 'Newcase', patient_name: 'Nina Newcase', patient_gender: 'Female', case_category: 'New Case', case_category_type: 'Aligners', client_id: '1', is_draft_case: 'No' })) caseForm.append(k, v);
        assert.strictEqual((await fetch(`${BASE}/api/cases/store-in-pipeline`, { method: 'POST', headers: { Authorization: `Bearer ${doc}` }, body: caseForm })).status, 200, 'doctor creates a case');
        assert.strictEqual((await api('POST', '/api/chat', doc, { receiver_id: 1, message: 'hello office' })).status, 200);
        const adminNews = await pollNew(admin, adminSeen);
        const titles = adminNews.data.map(n => n.title).join(' | ');
        assert(/New comment from/.test(titles) && /New case from/.test(titles) && /New message from/.test(titles), 'super admin hears of the comment, the case and the message: ' + titles);
        assert(adminNews.chat_unread >= 1, 'unread chat is counted for the chat icon');
        assert(!(await pollNew(plannerT, plannerSeen)).data.some(n => n.category === 'case_discussion'), 'planner is not told about a discussion it cannot open');
        assert.strictEqual((await api('GET', '/api/chat/2', admin)).status, 200);
        const afterRead = await pollNew(admin, adminSeen);
        assert(afterRead.chat_unread === 0 && !afterRead.data.some(n => n.category === 'chat'), 'opening the thread clears the chat count and its bell entry');

        // The bell's number comes with the signed-in user, so it shows on the first page load and stays until read.
        const bell = (await api('GET', '/api/auth/verify', coordT)).json.data.user;
        assert(bell.unread_notifications_count > 0 && bell.unread_notifications_count === (await api('GET', '/api/notifications/unread-counts', coordT)).json.data.total, 'unread count is sent with the user');
        await api('POST', '/api/notifications/mark-all-read', coordT);
        assert.strictEqual((await api('GET', '/api/auth/verify', coordT)).json.data.user.unread_notifications_count, 0, 'and clears once read');

        // Background polling has its own allowance: more polls than the normal per-minute limit are still answered.
        const polls = await Promise.all(Array.from({ length: 320 }, () => api('GET', '/api/notifications/poll?after=-1', admin)));
        assert(polls.every(r => r.status === 200), 'polling is not cut off at the normal request limit');
        assert.strictEqual((await api('GET', '/api/notifications/unread-counts', admin)).status, 200, 'and it leaves the normal allowance alone');

        // QC has a real dashboard (the planner's), and the patched dashboard file is never served from a stale cache.
        const dashFile = await fetch(`${BASE}/assets/index-DSUwJ5hT.js?v=2`);
        assert(/no-cache/.test(dashFile.headers.get('cache-control') || ''), 'dashboard file is revalidated');
        assert((await dashFile.text()).includes('i==="planner"||i==="qa"?wl'), 'QC is given the working dashboard');

        // A doctor login made without a clinic gets a private account, works at once, and takes its cases along to a real clinic.
        const solo = (await api('POST', '/api/users', admin, { username: 'solo_doc', first_name: 'Sara', last_name: 'Khan', password: PASS, role: 'client' })).json.data;
        const clinicOf = async id => (await api('GET', '/api/clients?per_page=500', admin)).json.data.find(c => c.id === id);
        const own = await clinicOf(solo.client_id);
        assert(own && own.name === 'Dr. Sara Khan' && own.case_id_prefix === 'SK', 'doctor without a clinic gets a private account: ' + JSON.stringify(own && [own.name, own.case_id_prefix]));
        const soloT = await login('solo_doc');
        const soloForm = new FormData();
        for (const [k, v] of Object.entries({ patient_first_name: 'Omar', patient_last_name: 'Solo', patient_name: 'Omar Solo', patient_gender: 'Male', case_category: 'New Case', case_category_type: 'Aligners', is_draft_case: 'No' })) soloForm.append(k, v);
        assert.strictEqual((await fetch(`${BASE}/api/cases/store-in-pipeline`, { method: 'POST', headers: { Authorization: `Bearer ${soloT}` }, body: soloForm })).status, 200, 'that doctor can create a case');
        const soloCases = async () => (await api('GET', '/api/cases', soloT)).json.data;
        assert(/^SK-/.test((await soloCases())[0].case_id), 'numbered with the private prefix');
        assert.strictEqual((await api('PUT', `/api/users/${solo.id}`, admin, { client_id: 999999 })).status, 400, 'an unknown clinic is refused');
        assert.strictEqual((await api('PUT', `/api/users/${solo.id}`, admin, { first_name: 'Sarah', client_id: 1 })).json.data.client_id, 1, 'the doctor is moved to a real clinic');
        const movedCase = (await soloCases()).find(c => /^SK-/.test(c.case_id)); // the doctor now also sees the clinic's other cases
        assert(movedCase && movedCase.client_id === 1, 'the case moved with the doctor and kept its number');
        assert.strictEqual((await clinicOf(own.id)).status.value, 'inactive', 'the emptied private account is switched off');

        // A step file entry needs a file or a download link; a link alone is enough, nothing at all is refused.
        assert.strictEqual((await api('POST', '/api/cases/1/step-files', admin, { description: 'none' })).status, 400, 'an empty step file entry is refused');
        const linkOnly = await api('POST', '/api/cases/1/step-files', admin, { v_tratransfer_link: 'https://we.tl/t-example' });
        assert(linkOnly.status === 200 && linkOnly.json.data.zip_file_url === null, 'a download link alone is saved as a step file');

        // The super admin switches a clinic's manufacturing on and off; nobody else can.
        const mfg = async t => api('PATCH', '/api/clients/1/toggle-manufacturing', t);
        const first = (await mfg(admin)).json.is_manufacturing_active, second = (await mfg(admin)).json.is_manufacturing_active;
        assert(['YES', 'NO'].includes(first) && second !== first, 'manufacturing flips each time: ' + first + ' then ' + second);
        assert.strictEqual((await mfg(coordT)).status, 403, 'a coordinator cannot change it');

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
