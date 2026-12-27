delete process.env.ROOTLY_TOKEN;

import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import { syncBuiltinESMExports } from 'node:module';
import keytar from 'keytar';
import { getAuthSummary, getStoredToken, startOAuthLogin } from '../src/auth.js';
import { loadApiClient } from '../src/runtime.js';
import { runOneShotSetupAction } from '../src/actions/oneshot.js';
import { toStructuredError } from '../src/actions/registry.js';
import { authenticateWithBrowserForTui } from '../src/tui-legacy-bridge.js';

const originalFetch = globalThis.fetch;
const originalSpawn = childProcess.spawn;
const originalKeytar = { ...keytar };
const READ_ONLY = 'openid incidents:read teams:read';
const keychain = new Map();

function stubFetch(handler) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const request = { path: new URL(url).pathname, method: init.method || 'GET' };
    calls.push(request);
    const { status = 200, body = {} } = handler(request) || {};
    return {
      ok: status < 400,
      status,
      json: async () => body,
      text: async () => JSON.stringify(body)
    };
  };
  return calls;
}

function stubBrowserApproval() {
  childProcess.spawn = (_command, args) => {
    const authorizeUrl = new URL(args.find((arg) => arg.startsWith('http')));
    const callback = new URL(authorizeUrl.searchParams.get('redirect_uri'));
    callback.hostname = '127.0.0.1';
    callback.searchParams.set('code', 'code');
    callback.searchParams.set('state', authorizeUrl.searchParams.get('state'));
    http.get(callback, { agent: false }, (res) => res.resume());
    return { on() {}, unref() {} };
  };
  syncBuiltinESMExports();
}

function stubSignIn(grantedScope) {
  stubBrowserApproval();
  stubFetch(({ path }) => {
    if (path === '/oauth/register') return { body: { client_id: 'client', scope: 'openid all incidents:write' } };
    if (path === '/oauth/token') {
      return { body: { access_token: 'token', refresh_token: 'refresh', expires_in: 3600, scope: grantedScope } };
    }
    return { body: { data: { id: '42' } } };
  });
}

function callbackPortInUse() {
  return new Promise((resolve) => {
    const socket = net.connect(19797, '127.0.0.1');
    socket.on('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.on('error', () => resolve(false));
  });
}

async function waitForCallbackServerToClose() {
  while (await callbackPortInUse()) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function storeSession(session) {
  keychain.set('rootly-oauth-session', JSON.stringify({ kind: 'oauth', accessToken: 'token', ...session }));
}

function denyWrites({ method, path }) {
  if (method !== 'GET') return { status: 404, body: { errors: [{ title: 'Not found or unauthorized' }] } };
  if (path === '/v1/users/me') return { body: { data: { id: '42' } } };
  return { body: { data: [] } };
}

test.beforeEach(() => {
  keychain.clear();
  keytar.getPassword = async (_service, account) => keychain.get(account) ?? null;
  keytar.setPassword = async (_service, account, value) => void keychain.set(account, value);
  keytar.deletePassword = async (_service, account) => keychain.delete(account);
});

test.afterEach(async () => {
  await waitForCallbackServerToClose();
  globalThis.fetch = originalFetch;
  childProcess.spawn = originalSpawn;
  syncBuiltinESMExports();
  Object.assign(keytar, originalKeytar);
});

test('browser sign-in stores the granted scopes and reports a read-only login', async () => {
  stubSignIn(READ_ONLY);

  const result = await startOAuthLogin();

  assert.equal(result.readOnly, true);
  assert.deepEqual(JSON.parse(keychain.get('rootly-oauth-session')).scopes, READ_ONLY.split(' '));
  assert.deepEqual(JSON.parse(keychain.get('rootly-oauth-registration')).scopes, ['openid', 'all', 'incidents:write']);
  assert.equal((await getAuthSummary()).readOnly, true);
});

for (const scope of ['openid all', 'openid ir.all', 'teams:read teams:write', undefined]) {
  test(`browser sign-in granted "${scope}" is not read-only`, async () => {
    stubSignIn(scope);

    assert.equal((await startOAuthLogin()).readOnly, false);
    assert.equal((await getAuthSummary()).readOnly, false);
  });
}

test('the wizard receives the read-only result after browser sign-in', async () => {
  stubSignIn(READ_ONLY);

  const result = await authenticateWithBrowserForTui();

  assert.equal(result.ok, true);
  assert.equal(result.data.readOnly, true);
});

test('refreshing a session keeps the granted scopes when the response has none', async () => {
  storeSession({ refreshToken: 'refresh', clientId: 'client', scopes: ['teams:read'], expiresAt: new Date(0).toISOString() });
  stubFetch(() => ({ body: { access_token: 'new-token', expires_in: 3600 } }));

  assert.equal(await getStoredToken(), 'new-token');
  assert.equal((await getAuthSummary()).readOnly, true);
});

for (const status of [403, 404]) {
  test(`a change refused with ${status} on a read-only login explains how to fix it`, async () => {
    storeSession({ scopes: READ_ONLY.split(' ') });
    stubFetch(() => ({ status, body: { errors: [{ title: 'Not found or unauthorized' }] } }));

    const api = await loadApiClient();
    const error = await api.createTeam({ name: 'Payments' }).catch((caught) => caught);

    assert.match(error.message, /read-only.*sign in again.*write permissions/i);
    const structured = toStructuredError('create-team', error);
    assert.equal(structured.code, 'FORBIDDEN');
    assert.equal(structured.status, status);
    assert.match(structured.error, /^This sign-in is read-only/);
  });
}

test('failed reads and other errors keep their original message on a read-only login', async () => {
  storeSession({ scopes: READ_ONLY.split(' ') });
  const api = await loadApiClient();

  stubFetch(() => ({ status: 404 }));
  await assert.rejects(() => api.getTeam('1'), (error) => !/read-only/.test(error.message));

  stubFetch(() => ({ status: 422 }));
  await assert.rejects(() => api.createTeam({}), (error) => !/read-only/.test(error.message));
});

test('sessions saved before granted scopes were stored keep the original error', async () => {
  storeSession({ scopes: ['openid', 'all'] });
  stubFetch(() => ({ status: 404 }));

  const api = await loadApiClient();
  await assert.rejects(() => api.createTeam({}), (error) => !/read-only/.test(error.message));
});

test('an API token is never treated as a read-only login', async () => {
  storeSession({ scopes: READ_ONLY.split(' ') });
  keychain.set('rootly-token', 'api-token');
  stubFetch(() => ({ status: 404 }));

  const api = await loadApiClient();
  await assert.rejects(() => api.createTeam({}), (error) => !/read-only/.test(error.message));
});

test('quick start marks steps blocked and explains the read-only login', async () => {
  storeSession({ scopes: READ_ONLY.split(' ') });
  stubFetch(denyWrites);

  const result = await runOneShotSetupAction({ teamName: 'Payments' });

  assert.equal(result.ok, false);
  assert.deepEqual(result.data.blocked, ['team', 'test-alert', 'test-incident']);
  assert.match(result.data.note, /read-only.*sign in again.*write permissions/i);
});
