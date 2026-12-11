(() => {
  'use strict';

  const libraryIdPattern = /^libfile[_-][a-z0-9_-]{8,128}$/i;
  const accountIdPattern = /^[a-z0-9_-]{1,128}$/i;

  function failure(status) {
    if (status === 401) return new Error('Sign in to ChatGPT in the connected tab');
    if (status === 403) return new Error('The connected ChatGPT account cannot access this Library file');
    if (status === 404) return new Error('This Library file was not found in the connected ChatGPT account');
    return new Error(`ChatGPT could not load Library file metadata (HTTP ${status})`);
  }

  async function connectLibrary({ accountId, signal }, { url = location.href, fetch = globalThis.fetch } = {}) {
    const { origin } = new URL(url);
    if (!['https://chatgpt.com', 'https://chat.openai.com'].includes(origin)) throw new Error('Connect a ChatGPT tab to use its Library');
    const timeout = AbortSignal.timeout(10_000);
    const options = { method: 'GET', credentials: 'include', mode: 'same-origin', cache: 'no-store', redirect: 'error',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout };
    const { fetchChatGpt } = globalThis.ChatGptConversationReconciliation;
    const request = (path, requestOptions) => fetchChatGpt(origin + path, requestOptions, fetch);
    const sessionResponse = await request('/api/auth/session', options);
    if (!sessionResponse.ok) throw failure(sessionResponse.status);
    const session = await sessionResponse.json();
    if (!session?.accessToken) throw failure(401);
    const headers = { Authorization: `Bearer ${session.accessToken}` };
    let workspaceId = accountId || session.account?.id;
    if (accountId === 'personal') {
      if (session.account?.structure === 'personal') {
        workspaceId = session.account.id;
      } else {
        const accountsResponse = await request('/backend-api/accounts/check/v4-2023-04-27', { ...options, headers });
        if (!accountsResponse.ok) throw failure(accountsResponse.status);
        const { accounts } = await accountsResponse.json();
        workspaceId = Object.values(accounts || {}).find(({ account }) => account?.structure === 'personal')?.account.account_id;
      }
      if (!workspaceId) throw new Error('The connected ChatGPT login has no personal workspace');
    }
    if (workspaceId && accountIdPattern.test(workspaceId)) headers['ChatGPT-Account-ID'] = workspaceId;
    return (path, body) => request(`/backend-api/files/library${path}`, body === undefined ? { ...options, headers } : {
      ...options, method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
  }

  function fileMetadata(file) {
    if (!libraryIdPattern.test(file?.id) || file.trashed_at || (file.kind && file.kind !== 'file')) return null;
    const { id: libraryId, file_id: fileId, mime_type: mimeType, library_artifact_type: artifactType } = file;
    const name = String(file.file_name || file.name || '').trim();
    if (!/^file[_-][a-z0-9_-]{8,128}$/i.test(fileId) || !/^[\w.+-]+\/[\w.+-]+$/.test(mimeType) || !name) return null;
    return { libraryId, fileId, name, mimeType, artifactType: artifactType || '' };
  }

  async function resolveLibraryFile({ libraryId, accountId, signal }, deps) {
    if (!libraryIdPattern.test(libraryId) || (accountId && !accountIdPattern.test(accountId))) throw new Error('Invalid ChatGPT Library link');
    const request = await connectLibrary({ accountId, signal }, deps);
    const endpoint = `/files/${encodeURIComponent(libraryId)}`;
    let response = await request(endpoint);
    if ([403, 404].includes(response.status)) {
      const node = await request(`${endpoint}/node`);
      if (node.status !== 404 || response.status !== 403) response = node;
    }
    if (!response.ok) throw failure(response.status);
    const file = await response.json();
    if (file?.id !== libraryId || file.trashed_at || (file.kind && file.kind !== 'file')) {
      throw new Error('ChatGPT did not return the requested Library file');
    }
    const metadata = fileMetadata(file);
    if (!metadata) throw new Error('ChatGPT did not provide the metadata needed to attach this Library file');
    return metadata;
  }

  async function listLibraryFiles({ query = '', cursor = '', signal }, deps) {
    const request = await connectLibrary({ signal }, deps);
    const response = await request('', { q: query || null, cursor: cursor || null, limit: 50, state: 'ready',
      include_uploaded_files: true, exclude_saved_responses: true, defer_sharing_badges: true });
    if (!response.ok) throw failure(response.status);
    const page = await response.json();
    if (!Array.isArray(page?.items)) throw new Error('ChatGPT returned an invalid Library listing');
    const items = page.items.slice(0, 50).map(fileMetadata).filter(Boolean);
    return { items, cursor: typeof page.cursor === 'string' && page.cursor.length <= 4096 ? page.cursor : '' };
  }

  function createHandlers(send) {
    return {
      async handleLibraryFileResolve(payload) {
        const file = await resolveLibraryFile(payload);
        send({ type: 'command.result', commandId: payload.commandId, resultType: 'library.file.resolved', ...file });
      },
      async handleLibraryFilesList(payload) {
        const listing = await listLibraryFiles(payload);
        send({ type: 'command.result', commandId: payload.commandId, resultType: 'library.files.listed', ...listing });
      },
    };
  }

  globalThis.ChatGptLibraryFileResolver = Object.freeze({ createHandlers, listLibraryFiles, resolveLibraryFile });
})();
