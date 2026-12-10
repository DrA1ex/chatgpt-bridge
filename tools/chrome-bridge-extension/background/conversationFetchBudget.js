const CONVERSATION_REQUESTS_PER_SECOND = 5;
const CONVERSATION_RESERVATION_MS = 100;

export function installConversationFetchBudget(runtime) {
  const reservations = [];
  let upstreamRetryAt = 0;

  runtime.onMessage.addListener((message, sender, sendResponse) => {
    const type = message?.type;
    if (type !== 'bridge.conversation.fetch.reserve' && type !== 'bridge.conversation.fetch.rateLimited') return false;
    if (!Number.isInteger(sender?.tab?.id) || sender.frameId !== 0
      || !/^https:\/\/(?:chatgpt\.com|chat\.openai\.com)\//i.test(String(sender.url || ''))) return false;

    if (type === 'bridge.conversation.fetch.rateLimited') {
      if (Number.isSafeInteger(message.retryAt) && message.retryAt <= 8.64e15) {
        upstreamRetryAt = Math.max(upstreamRetryAt, message.retryAt);
        sendResponse({ upstreamRetryAt });
      }
      return false;
    }

    const now = Date.now();
    if (upstreamRetryAt > now) {
      sendResponse({ upstreamRetryAt });
      return false;
    }
    // Count each reservation through its latest possible dispatch plus one second.
    while (reservations.length && reservations[0] <= now) reservations.shift();
    if (reservations.length >= CONVERSATION_REQUESTS_PER_SECOND) {
      sendResponse({ retryAt: reservations[0] });
      return false;
    }
    const validUntil = now + CONVERSATION_RESERVATION_MS;
    reservations.push(validUntil + 1_000);
    sendResponse({ validUntil });
    return false;
  });
}
