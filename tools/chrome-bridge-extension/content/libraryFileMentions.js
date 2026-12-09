(() => {
  'use strict';

  const selector = '[data-appearance="inline-mention"][chatgpt-library-file-mention-id][chatgpt-library-file-mention-file-id]';

  function parse(attachment) {
    const url = new URL(attachment.libraryReference);
    return {
      href: url.href,
      name: String(attachment.name || ''),
      libraryId: url.hostname,
      fileId: url.searchParams.get('fileId'),
      mimeType: url.searchParams.get('mimeType'),
      artifactType: url.searchParams.get('libraryArtifactType') || url.searchParams.get('artifactType') || '',
      entrypoint: url.searchParams.get('entrypoint') || 'at_mention',
    };
  }

  function pasteHtml(message, references) {
    const container = document.createElement('div');
    for (const line of message.split('\n')) {
      const paragraph = container.appendChild(document.createElement('p'));
      if (line) paragraph.textContent = line;
      else paragraph.appendChild(document.createElement('br'));
    }
    for (const reference of references) {
      const paragraph = container.appendChild(document.createElement('p'));
      const mention = paragraph.appendChild(document.createElement('span'));
      for (const [attr, value] of Object.entries({
        'aria-label': reference.name,
        'chatgpt-library-file-mention-entrypoint': reference.entrypoint,
        'chatgpt-library-file-mention-artifact-type': reference.artifactType,
        'chatgpt-library-file-mention-file-id': reference.fileId,
        'chatgpt-library-file-mention-id': reference.libraryId,
        'chatgpt-library-file-mention-mime-type': reference.mimeType,
        'chatgpt-library-file-mention-title': reference.name,
        'data-prompt-link-href': reference.href,
        'data-prompt-link-label': reference.name,
        contenteditable: 'false',
        role: 'button',
      })) mention.setAttribute(attr, value);
      mention.textContent = reference.name;
    }
    return container.innerHTML;
  }

  function matches(composer, references) {
    const mentions = Array.from(composer?.querySelectorAll(selector) || []);
    return mentions.length === references.length && references.every((reference, index) => {
      const mention = mentions[index];
      return mention.getAttribute('chatgpt-library-file-mention-id') === reference.libraryId
        && mention.getAttribute('chatgpt-library-file-mention-file-id') === reference.fileId;
    });
  }

  function missingReferenceError() {
    return Object.assign(new Error('ChatGPT did not accept the requested Library file references. The prompt was not sent.'), {
      code: 'ATTACHMENTS_MISSING_BEFORE_SUBMIT', provenNotExecuted: true,
      cancellationEvidence: { source: 'composer', reason: 'library_references_missing_before_submit' },
    });
  }

  globalThis.ChatGptLibraryFileMentions = Object.freeze({ parse, pasteHtml, matches, missingReferenceError });
})();
