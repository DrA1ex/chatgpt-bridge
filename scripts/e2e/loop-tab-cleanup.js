import { BROWSER_LAUNCH_TOKEN_RE, isConcreteChatSessionId, safeChatGptUrl } from '../../src/browserLaunch.js';

export async function cleanupLoopEvidenceTab({ options, api, waitUntil }, { browserTabId, launchToken, sessionId = '' }) {
  if (!Number.isInteger(browserTabId) || browserTabId < 0 || !BROWSER_LAUNCH_TOKEN_RE.test(launchToken || '')
    || (sessionId && !isConcreteChatSessionId(sessionId))) {
    throw new Error('Loop evidence cleanup requires exact tab and conversation identities');
  }
  const clients = async () => (await api(options, '/browser/clients', {
    ignoreRunAbort: true, timeoutMs: 2_500,
  })).clients;
  const waitOptions = { timeoutMs: 15_000, intervalMs: 250, ignoreRunAbort: true };
  const client = await waitUntil(async () => {
    const matches = (await clients()).filter(candidate => candidate.browserTabId === browserTabId && candidate.launchToken === launchToken);
    if (matches.length !== 1) return null;
    const [match] = matches;
    return match.id && match.ready && !match.releasePending && !match.activeRequest && !match.quarantined ? match : null;
  }, { ...waitOptions, message: 'exact idle Loop evidence tab for cleanup' });

  if (!client.url) throw new Error('Loop evidence cleanup could not verify the current tab URL');
  const url = new URL(safeChatGptUrl(client.url));
  const expectedPath = sessionId ? `/c/${encodeURIComponent(sessionId)}` : '/';
  const currentPath = url.pathname.replace(/\/$/, '') || '/';
  if (currentPath !== expectedPath || (!sessionId && isConcreteChatSessionId(client.session?.id))) {
    throw new Error('Loop evidence cleanup refused a changed or unconfirmed conversation');
  }
  let expectedUrl = `${url.origin}${expectedPath}`;
  let deletion;
  if (sessionId) {
    deletion = await api(options, '/sessions/delete', { method: 'POST', timeoutMs: 45_000, ignoreRunAbort: true,
      body: { sessionId, sourceClientId: client.id, expectedUrl, timeoutMs: 30_000 } });
    if (deletion.deleted !== true || deletion.deletedSessionId !== sessionId || !deletion.afterUrl) {
      throw new Error('Loop evidence cleanup could not confirm the requested deletion');
    }
    expectedUrl = safeChatGptUrl(deletion.afterUrl);
  }
  const close = await api(options, '/browser/tabs/close', { method: 'POST', timeoutMs: 15_000, ignoreRunAbort: true,
    body: { sourceClientId: client.id, expectedLaunchToken: launchToken, expectedUrl, timeoutMs: 10_000 } });
  if (close.tabId !== browserTabId || (close.closing !== true && close.closed !== true)) {
    throw new Error('Loop evidence cleanup could not confirm the exact close receipt');
  }
  await waitUntil(async () => (await clients()).every(candidate => candidate.browserTabId !== browserTabId),
    { ...waitOptions, message: 'closed Loop evidence tab to disconnect' });
  return { deleted: Boolean(deletion), tabClosed: true };
}
