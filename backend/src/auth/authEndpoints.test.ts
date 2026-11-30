import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { app } from '../app.js';
import { DEFAULT_ADMIN_EMAIL, DEFAULT_ADMIN_PASSWORD } from './scryptPassword.js';

describe('Strict Authentication & Session Endpoints', () => {
  let server: http.Server;
  let baseUrl = '';

  before(async () => {
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (addr && typeof addr === 'object') {
          baseUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });
  });

  after(async () => {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  });

  it('rejects unauthenticated GET /api/me with 401', async () => {
    const res = await fetch(`${baseUrl}/api/me`);
    const body = (await res.json()) as { success: boolean; error: { code: string } };
    assert.strictEqual(res.status, 401);
    assert.strictEqual(body.success, false);
    assert.strictEqual(body.error.code, 'UNAUTHORIZED');
  });

  it('rejects invalid Bearer token on GET /api/me with 401', async () => {
    const res = await fetch(`${baseUrl}/api/me`, {
      headers: { Authorization: 'Bearer invalid.jwt.token' },
    });
    const body = (await res.json()) as { success: boolean };
    assert.strictEqual(res.status, 401);
    assert.strictEqual(body.success, false);
  });

  it('rejects unauthenticated GET /api/overview with 401', async () => {
    const res = await fetch(`${baseUrl}/api/overview`);
    assert.strictEqual(res.status, 401);
  });

  it('rejects POST /api/auth/login with wrong password with 401 INVALID_CREDENTIALS', async () => {
    const res = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: DEFAULT_ADMIN_EMAIL,
        password: 'WrongPassword999!',
      }),
    });
    const body = (await res.json()) as { success: boolean; error: { code: string } };
    assert.strictEqual(res.status, 401);
    assert.strictEqual(body.success, false);
    assert.strictEqual(body.error.code, 'INVALID_CREDENTIALS');
  });

  it('authenticates default operator account and restores session via GET /api/me', async () => {
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: DEFAULT_ADMIN_EMAIL,
        password: DEFAULT_ADMIN_PASSWORD,
      }),
    });
    const loginBody = (await loginRes.json()) as {
      success: boolean;
      data: { token: string; user: { email: string } };
    };
    assert.strictEqual(loginRes.status, 200);
    assert.strictEqual(loginBody.success, true);
    assert.ok(loginBody.data.token);
    assert.strictEqual(loginBody.data.user.email, DEFAULT_ADMIN_EMAIL);

    const meRes = await fetch(`${baseUrl}/api/me`, {
      headers: { Authorization: `Bearer ${loginBody.data.token}` },
    });
    const meBody = (await meRes.json()) as {
      success: boolean;
      data: { user: { email: string } };
    };
    assert.strictEqual(meRes.status, 200);
    assert.strictEqual(meBody.success, true);
    assert.strictEqual(meBody.data.user.email, DEFAULT_ADMIN_EMAIL);
  });

  it('registers a new account via POST /api/auth/register and verifies subsequent login', async () => {
    const uniqueEmail = `operator-${Date.now()}@updatepilot.test`;
    const regRes = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Test Operator',
        email: uniqueEmail,
        password: 'SecurePassword123!',
      }),
    });
    const regBody = (await regRes.json()) as {
      success: boolean;
      data: { token: string; user: { email: string } };
    };
    assert.strictEqual(regRes.status, 201);
    assert.strictEqual(regBody.success, true);
    assert.ok(regBody.data.token);

    // Duplicate registration should return 409
    const dupRes = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Test Operator',
        email: uniqueEmail,
        password: 'SecurePassword123!',
      }),
    });
    assert.strictEqual(dupRes.status, 409);

    // Wrong password should fail
    const badLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: uniqueEmail,
        password: 'BadPassword123!',
      }),
    });
    assert.strictEqual(badLogin.status, 401);

    // Correct password should succeed
    const goodLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: uniqueEmail,
        password: 'SecurePassword123!',
      }),
    });
    const goodBody = (await goodLogin.json()) as {
      success: boolean;
      data: { token: string; user: { email: string } };
    };
    assert.strictEqual(goodLogin.status, 200);
    assert.strictEqual(goodBody.data.user.email, uniqueEmail);

    // Newly registered operator must NOT see another user's devices or updates
    const userBOverviewRes = await fetch(`${baseUrl}/api/overview`, {
      headers: { Authorization: `Bearer ${goodBody.data.token}` },
    });
    const userBOverview = (await userBOverviewRes.json()) as {
      success: boolean;
      data: { totalApps: number; updatesAvailableCount: number; device: unknown };
    };
    assert.strictEqual(userBOverviewRes.status, 200);
    assert.strictEqual(userBOverview.data.totalApps, 0);
    assert.strictEqual(userBOverview.data.updatesAvailableCount, 0);
    assert.strictEqual(userBOverview.data.device, null);

    // Unpaired user MUST NOT be allowed to trigger scans or update checks (403 AGENT_NOT_PAIRED)
    const unpairedScanRes = await fetch(`${baseUrl}/api/scans`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${goodBody.data.token}` },
    });
    const unpairedScanBody = (await unpairedScanRes.json()) as {
      success: boolean;
      error: { code: string };
    };
    assert.strictEqual(unpairedScanRes.status, 403);
    assert.strictEqual(unpairedScanBody.success, false);
    assert.strictEqual(unpairedScanBody.error.code, 'AGENT_NOT_PAIRED');

    const unpairedCheckRes = await fetch(`${baseUrl}/api/update-checks`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${goodBody.data.token}` },
    });
    assert.strictEqual(unpairedCheckRes.status, 403);
  });

  it('serves the Windows PowerShell installer at GET /install.ps1 and downloadable agent ZIP at GET /api/agent/UpdatePilot-Agent-win-x64.zip', async () => {
    const installerRes = await fetch(`${baseUrl}/install.ps1`);
    const scriptText = await installerRes.text();
    assert.strictEqual(installerRes.status, 200);
    assert.ok(scriptText.includes('Expand-Archive'));
    assert.ok(scriptText.includes('UpdatePilot.Agent.exe'));

    const zipRes = await fetch(`${baseUrl}/api/agent/UpdatePilot-Agent-win-x64.zip`);
    assert.strictEqual(zipRes.status, 200);
    assert.strictEqual(zipRes.headers.get('content-type'), 'application/zip');
    const zipBytes = Buffer.from(await zipRes.arrayBuffer());
    // Standard PKZIP local header magic signature PK\x03\x04
    assert.strictEqual(zipBytes.readUInt32LE(0), 0x04034b50);
    assert.ok(zipBytes.length > 500);
  });
});
