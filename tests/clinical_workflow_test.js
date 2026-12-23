const http = require('http');
const TEST_PORT = Number(process.env.TEST_PORT) || 8000;

let authToken = null;

function apiRequest(path, method = 'GET', body = null) {
    return new Promise((resolve) => {
        const payload = body ? JSON.stringify(body) : null;
        const req = http.request({
            hostname: 'localhost',
            port: TEST_PORT,
            path: path,
            method: method,
            headers: {
                'Content-Type': 'application/json',
                ...(authToken ? { 'Authorization': `Bearer ${authToken}` } : {}),
                ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {})
            }
        }, res => {
            let resBody = '';
            res.on('data', c => resBody += c);
            res.on('end', () => {
                let data = null;
                try { data = JSON.parse(resBody); } catch(e) {}
                resolve({ status: res.statusCode, data });
            });
        });

        req.on('error', err => resolve({ status: 'ERR', error: err.message }));
        if (payload) req.write(payload);
        req.end();
    });
}

async function run() {
    console.log('--- TEST: CLINICAL WORKFLOW STATE MUTATIONS & INVOICING ---');
    let failed = 0;

    const loginRes = await apiRequest('/api/auth/login', 'POST', {
        username: 'admin',
        password: process.env.SEED_DEFAULT_PASSWORD || 'VelourSecure2026!#'
    });
    authToken = loginRes.data?.data?.token || null;
    if (!authToken) {
        console.error('❌ Failed to authenticate admin for clinical workflow test');
        process.exit(1);
    }

    // 0. Get initial invoice count and case status
    const initialInvoicesRes = await apiRequest('/api/invoices');
    const initialInvoiceCount = (initialInvoicesRes.data && initialInvoicesRes.data.data) ? initialInvoicesRes.data.data.length : 0;
    console.log(`Initial invoice count: ${initialInvoiceCount}`);

    // 1. Reject / Request Revision on Pending Treatment Plan
    const rejectRes = await apiRequest('/api/cases/1/treatment-plans/1/reject', 'POST', {
        notes: "Lower anterior crowding needs additional 0.3mm IPR on tooth 31."
    });
    console.log(`1. POST /api/cases/1/treatment-plans/1/reject: Status ${rejectRes.status}`);
    const caseAfterReject = await apiRequest('/api/cases/1');
    const caseStatusAfterReject = caseAfterReject.data && caseAfterReject.data.data && caseAfterReject.data.data.status && caseAfterReject.data.data.status.value;
    console.log(`   Case 1 status after reject: ${caseStatusAfterReject}`);
    if (rejectRes.status !== 200 || caseStatusAfterReject !== 'in-modification') {
        console.error(`   ❌ Expected status 200 and case status 'in-modification', got: ${rejectRes.status} / '${caseStatusAfterReject}'`);
        failed++;
    } else {
        console.log('   ✅ PASS (Case status transitioned to in-modification)');
    }

    // 2. Approve Revised Treatment Plan
    const approveRes = await apiRequest('/api/cases/1/treatment-plans/1/approve', 'POST', {});
    console.log(`2. POST /api/cases/1/treatment-plans/1/approve: Status ${approveRes.status}`);
    
    // Check Case Status after approval
    const caseAfterApprove = await apiRequest('/api/cases/1');
    const caseStatusVal = caseAfterApprove.data && caseAfterApprove.data.data && caseAfterApprove.data.data.status && caseAfterApprove.data.data.status.value;
    console.log(`   Case 1 status after approve: ${caseStatusVal}`);
    if (caseStatusVal !== 'plan-approved') {
        console.error(`   ❌ Expected case status 'plan-approved', got: '${caseStatusVal}'`);
        failed++;
    } else {
        console.log('   ✅ PASS (Case status transitioned to plan-approved)');
    }

    // Check Invoices count after approval
    const invoicesAfterApprove = await apiRequest('/api/invoices');
    const newInvoiceCount = (invoicesAfterApprove.data && invoicesAfterApprove.data.data) ? invoicesAfterApprove.data.data.length : 0;
    console.log(`   Invoice count after approval: ${newInvoiceCount}`);
    if (newInvoiceCount !== initialInvoiceCount + 1) {
        console.error(`   ❌ Expected invoice count to increment to ${initialInvoiceCount + 1}, got ${newInvoiceCount}`);
        failed++;
    } else {
        console.log('   ✅ PASS (Itemized invoice generated upon plan approval)');
    }

    // 2b. Verify post-approval reject is blocked (409)
    const postApproveReject = await apiRequest('/api/cases/1/treatment-plans/1/reject', 'POST', {
        notes: "Attempt to revert approved plan"
    });
    const caseAfterBlockedReject = await apiRequest('/api/cases/1');
    const statusAfterBlockedReject = caseAfterBlockedReject.data?.data?.status?.value;
    console.log(`2b. Post-approval reject blocked: Status ${postApproveReject.status}, Case status ${statusAfterBlockedReject}`);
    if (postApproveReject.status !== 409 || statusAfterBlockedReject !== 'plan-approved') {
        console.error(`   ❌ Expected 409 and 'plan-approved', got: ${postApproveReject.status} / '${statusAfterBlockedReject}'`);
        failed++;
    } else {
        console.log('   ✅ PASS (Approved plan protected against post-invoice rejection)');
    }

    // 3. Dispatch Next Shipment Batch
    const dispatchRes = await apiRequest('/api/cases/1/shipment-batches/start-next', 'POST', {
        courier: "DHL Express Medical",
        tracking_number: "DHL-MED-99482103"
    });
    console.log(`3. POST /api/cases/1/shipment-batches/start-next: Status ${dispatchRes.status}`);
    const caseAfterDispatch = await apiRequest('/api/cases/1');
    const caseData = caseAfterDispatch.data && caseAfterDispatch.data.data;
    const hasTracking = caseData && caseData.latest_tracking && caseData.latest_tracking.tracking_number === "DHL-MED-99482103";
    console.log(`   Case tracking saved: ${hasTracking}`);
    if (!hasTracking) {
        console.error('   ❌ Expected latest_tracking.tracking_number to be DHL-MED-99482103');
        failed++;
    } else {
        console.log('   ✅ PASS (Tracking number and batch metadata saved on case)');
    }

    console.log(`\nResult: ${failed === 0 ? 'ALL PASSED' : failed + ' TESTS FAILED'}`);
    process.exit(failed === 0 ? 0 : 1);
}

run().catch(e => {
    console.error(e);
    process.exit(1);
});
