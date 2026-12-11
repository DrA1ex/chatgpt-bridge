import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const code = await fs.readFile(new URL('../tools/chrome-bridge-extension/content/libraryFileResolver.js', import.meta.url), 'utf8');
const conversation = await fs.readFile(new URL('../tools/chrome-bridge-extension/content/conversationReconciliation.js', import.meta.url), 'utf8');
const libraryId = `libfile_${'a'.repeat(32)}`;
const fileId = `file_${'b'.repeat(32)}`;
const endpoint = `/backend-api/files/library/files/${libraryId}`;
const file = { id: libraryId, file_id: fileId, file_name: 'assets.zip', mime_type: 'application/zip', library_artifact_type: 'other' };
const session = { accessToken: 'test-token', account: { structure: 'personal', id: 'my-account' } };

function client(routes, url = 'https://chatgpt.com/c/connected') {
  const calls = [];
  const context = vm.createContext({ URL, Date, AbortSignal, AbortController, setTimeout, clearTimeout, location: { href: url }, fetch: async (target, options) => {
    const request = new URL(target);
    assert.equal(request.origin, 'https://chatgpt.com');
    assert.equal(options.method, request.pathname === '/backend-api/files/library' ? 'POST' : 'GET');
    assert.equal(options.redirect, 'error');
    calls.push({ path: request.pathname, ...options.headers, ...(options.body ? { body: JSON.parse(options.body) } : {}) });
    assert.ok(Object.hasOwn(routes, request.pathname), `Unexpected ${request.pathname}`);
    const value = routes[request.pathname];
    if (value instanceof Response) return value;
    return typeof value === 'number' ? new Response(null, { status: value }) : Response.json(value);
  } });
  vm.runInContext(conversation, context);
  vm.runInContext(code, context);
  return { calls, ...context.ChatGptLibraryFileResolver, readHistory: context.ChatGptConversationReconciliation.readHistory };
}

test('Library lookup returns the matching file as a correlated command result', async () => {
  const { calls, createHandlers } = client({ '/api/auth/session': session, [endpoint]: file });
  const sent = [];
  await createHandlers(payload => sent.push({ ...payload })).handleLibraryFileResolve({ libraryId, accountId: 'personal', commandId: 'requested' });
  assert.deepEqual(sent, [{ type: 'command.result', commandId: 'requested', resultType: 'library.file.resolved',
    libraryId, fileId, name: 'assets.zip', mimeType: 'application/zip', artifactType: 'other' }]);
  assert.deepEqual(calls, [{ path: '/api/auth/session' }, { path: endpoint, Authorization: 'Bearer test-token', 'ChatGPT-Account-ID': 'my-account' }]);
});

test('Library search pages expose attachable file metadata without downloading any files', async () => {
  const { calls, createHandlers } = client({ '/api/auth/session': session,
    '/backend-api/files/library': { items: [file, { ...file, kind: 'folder' }, { ...file, file_id: null },
      { ...file, trashed_at: '2026-01-01' }], cursor: 'next-page' } });
  const sent = [];
  await createHandlers(payload => sent.push(structuredClone(payload))).handleLibraryFilesList({ query: 'zip', cursor: 'current-page', commandId: 'list' });
  assert.deepEqual(sent, [{ type: 'command.result', commandId: 'list', resultType: 'library.files.listed', cursor: 'next-page',
    items: [{ libraryId, fileId, name: 'assets.zip', mimeType: 'application/zip', artifactType: 'other' }] }]);
  assert.equal(calls.length, 2);
  assert.equal(calls[1]['ChatGPT-Account-ID'], 'my-account');
  assert.deepEqual(calls[1].body, { q: 'zip', cursor: 'current-page', limit: 50, state: 'ready',
    include_uploaded_files: true, exclude_saved_responses: true, defer_sharing_badges: true });
});

test('a personal Library link resolves in the personal workspace from a connected team tab', async () => {
  const { calls, resolveLibraryFile } = client({
    '/api/auth/session': { ...session, account: { id: 'team-account', structure: 'workspace' } },
    '/backend-api/accounts/check/v4-2023-04-27': { accounts: { default: { account: { structure: 'personal', account_id: 'my-account' } } } },
    [endpoint]: 404,
    [`${endpoint}/node`]: { ...file, kind: 'file', file_name: undefined, name: 'assets.zip' },
  });
  const value = await resolveLibraryFile({ libraryId, accountId: 'personal' });
  assert.equal(value.fileId, fileId);
  assert.equal(value.name, 'assets.zip');
  assert.equal(calls.at(-1)['ChatGPT-Account-ID'], 'my-account');
});

test('Library lookup rejects wrong identities, access denial and non-ChatGPT origins', async () => {
  const sessionRoutes = { '/api/auth/session': session };
  const denied = client({ ...sessionRoutes, [endpoint]: 403, [`${endpoint}/node`]: 404 });
  await assert.rejects(denied.resolveLibraryFile({ libraryId, accountId: 'shared-account' }), /cannot access/);
  assert.equal(denied.calls.at(-1)['ChatGPT-Account-ID'], 'shared-account');
  await assert.rejects(client({ ...sessionRoutes, [endpoint]: { ...file, id: 'wrong' } }).resolveLibraryFile({ libraryId }), /requested Library file/);
  await assert.rejects(client({ ...sessionRoutes, [endpoint]: { ...file, trashed_at: '2026-01-01' } }).resolveLibraryFile({ libraryId }), /requested Library file/);
  const wrongOrigin = client({}, 'https://chatgpt.com.example.test');
  await assert.rejects(wrongOrigin.resolveLibraryFile({ libraryId }), /Connect a ChatGPT tab/);
  assert.equal(wrongOrigin.calls.length, 0);
});

test('Library 429 stops further Library and history requests until Retry-After', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const routes = { '/api/auth/session': session, [endpoint]: new Response(null, { status: 429, headers: { 'Retry-After': '9' } }) };
  const { calls, resolveLibraryFile, readHistory } = client(routes);
  const retryAt = Date.now() + 9000;
  const resolve = () => resolveLibraryFile({ libraryId });
  const limited = error => {
    assert.equal(error.code, 'CHATGPT_RATE_LIMIT');
    assert.deepEqual(structuredClone(error.evidence.rateLimit), { source: 'chatgpt', retryAt });
    return true;
  };
  await assert.rejects(resolve(), limited);
  await assert.rejects(resolve(), limited);
  assert.equal((await readHistory('connected')).rateLimit.retryAt, retryAt);
  assert.deepEqual(calls.map(call => call.path), ['/api/auth/session', endpoint]);
  t.mock.timers.tick(9000);
  routes[endpoint] = file;
  assert.equal((await resolve()).fileId, fileId);
  assert.deepEqual(calls.map(call => call.path), ['/api/auth/session', endpoint, '/api/auth/session', endpoint]);
});
