// Safe local Markdown subset: only generated HTML tags, escaped text and
// attributes, HTTP(S) links and embedded image data.
import { artifactDownloadId } from './ui-core.js';

const escape = value => String(value).replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[char]);

function safeLink(value) {
  try {
    const url = /^\/(?:(?:library|space)(?:[/?#]|$)|backend-api\/estuary\/content(?:[?#]|$))/.test(value)
      ? new URL(value, 'https://chatgpt.com') : new URL(value);
    return ['https:', 'http:'].includes(url.protocol) ? url.href : '';
  } catch { return ''; }
}

function embeddedImage(alt, source) {
  // SVGs stay in the browser's image context, including when a user clicks
  // the preview. The data URL is never inserted as HTML or a document link.
  const imageData = /^data:image\/(?:svg\+xml|png|jpeg|gif|webp|avif)(?:;charset=utf-8)?(?:;base64)?,\S+$/i;
  if (source.length > 2_000_000 || !imageData.test(source)) return '';
  return '<img class="inline-media" src="' + escape(source) + '" alt="' + escape(alt) + '" decoding="async">';
}

export function renderPlainTextWithImages(value) {
  const source = String(value || '');
  let result = '';
  let end = 0;
  for (const match of source.matchAll(/!\[([^\]\n]*)\]\(([^()\s]+(?:\([^()\s]*\)[^()\s]*)*)\)/g)) {
    const image = embeddedImage(match[1], match[2]);
    if (!image) continue;
    result += escape(source.slice(end, match.index)) + image;
    end = match.index + match[0].length;
  }
  return result + escape(source.slice(end));
}

function renderEquation(tex, displayMode, renderMath) {
  if (!renderMath || tex.length > 4096) return '';
  try {
    return renderMath(tex, { displayMode, output: 'mathml', trust: false, maxExpand: 256, maxSize: 20 });
  } catch { return ''; }
}

function inline(source, options, depth = 0) {
  if (depth > 8) return escape(source);
  const { resolveLink, renderMath } = options;
  const pattern = /(\x60+)([^\n]*?)\1|(!?)\[([^\]\n]*)\]\(([^()\s]+(?:\([^()\s]*\)[^()\s]*)*)\)|(\*\*|__)(.+?)\6|(\*|_)([^*\n_]+)\8|~~(.+?)~~|(?<!\\)\\\(([^\n]+?)(?<!\\)\\\)/g;
  let result = '';
  let end = 0;
  for (const match of source.matchAll(pattern)) {
    result += escape(source.slice(end, match.index));
    if (match[1]) result += '<code>' + escape(match[2]) + '</code>';
    else if (match[3] === '!') result += embeddedImage(match[4], match[5]) || escape(match[0]);
    else if (match[3] === '') {
      const local = resolveLink?.(match[5]);
      const href = artifactDownloadId(local) ? local : safeLink(match[5]);
      result += href && match[4] ? '<a href="' + escape(href) + '" target="_blank" rel="noopener noreferrer">' + inline(match[4], options, depth + 1) + '</a>' : escape(match[0]);
    } else if (match[6]) result += '<strong>' + inline(match[7], options, depth + 1) + '</strong>';
    else if (match[8]) result += '<em>' + inline(match[9], options, depth + 1) + '</em>';
    else if (match[10]) result += '<del>' + inline(match[10], options, depth + 1) + '</del>';
    else result += renderEquation(match[11], false, renderMath) || escape(match[0]);
    end = match.index + match[0].length;
  }
  return result + escape(source.slice(end));
}

const listItem = /^( *)([-+*]|\d{1,9}[.)])([ \t]+|$)(.*)$/;
const taskItem = /^\[([ xX])\][ \t]+(.+)$/;
const escapedListItem = /^(?:\\[-+*]|\d{1,9}\\[.)])(?=[ \t]+\S)/;
const isListStart = line => (line?.match(listItem)?.[1].length ?? Infinity) <= 3;
const heading = /^(#{1,6})\s+(.+)$/;
const fence = /^( {0,3})(\x60{3,}|~{3,})(.*)$/;
const codeIndent = /^ {0,3}\t|^ {4}/;
const rule = /^\s{0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/;
const displayMathOpen = /^\s{0,3}\\\[\s*$/;
const displayMathClose = /^\s{0,3}\\\]\s*$/;
const cells = line => line.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map(cell => cell.trim().replace(/\\\|/g, '|'));
const isTable = (line, separator) => line?.includes('|') && separator?.includes('|') &&
  cells(separator).every(cell => /^:?-{3,}:?$/.test(cell)) &&
  cells(line).length === cells(separator).length;

function renderList(lines, index, options, depth) {
  const [, indent, marker] = lines[index].match(listItem);
  const ordered = /^\d/.test(marker);
  const tag = ordered ? 'ol' : 'ul';
  const start = ordered ? Number.parseInt(marker, 10) : 1;
  const items = [];
  while (index < lines.length) {
    const match = lines[index].match(listItem);
    if (!match || match[1].length !== indent.length || /^\d/.test(match[2]) !== ordered) break;
    const task = match[4].match(taskItem);
    const firstLine = task ? task[2] : match[4].replace(/^\\(?=\[[ xX]\][ \t]+\S)/, '');
    let taskControl = '';
    if (task) {
      const state = task[1] === ' ' ? 'aria-label="Incomplete"' : 'checked aria-label="Complete"';
      taskControl = '<input type="checkbox" disabled ' + state + '> ';
    }
    index++;
    const contentIndent = match[1].length + match[2].length + Math.max(1, match[3].length);
    const continuation = [];
    let blankLines = 0;
    while (index + blankLines < lines.length) {
      const line = lines[index + blankLines];
      if (!line.trim()) {
        blankLines++;
        continue;
      }
      const spaces = line.match(/^ */)[0].length;
      // Older Bridge DOM snapshots indent every sublist by two spaces,
      // including under numbered items with longer markers.
      const legacyNestedList = spaces > indent.length && spaces < contentIndent && listItem.test(line);
      if (spaces < contentIndent && !legacyNestedList) break;
      index += blankLines + 1;
      while (blankLines > 0) {
        continuation.push('');
        blankLines--;
      }
      continuation.push(line.slice(legacyNestedList ? spaces : contentIndent));
    }
    const body = continuation.length || fence.test(firstLine)
      ? renderMarkdown([firstLine, ...continuation].join('\n'), options, depth + 1).replace(/^<p>([^\n]*?)<\/p>\n?/, '$1')
      : inline(firstLine, options);
    const html = taskControl + body;
    items.push((task ? '<li class="task-list-item">' : '<li>') + html + '</li>');
  }
  return { index, html: '<' + tag + (start !== 1 ? ' start="' + start + '"' : '') + '>' + items.join('') + '</' + tag + '>' };
}

export function renderMarkdown(value, options = {}, depth = 0) {
  const lines = String(value || '').replace(/\r\n?/g, '\n').split('\n');
  if (depth > 8) return '<p>' + escape(value) + '</p>';
  const blocks = [];
  let i = 0;
  const lineToHtml = source => inline(source, options);
  const boundary = index => !lines[index]?.trim() || fence.test(lines[index]) || heading.test(lines[index])
    || rule.test(lines[index]) || displayMathOpen.test(lines[index]) || isListStart(lines[index]) || /^\s*>/.test(lines[index])
    || isTable(lines[index], lines[index + 1]);
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    const opening = line.match(fence);
    if (opening) {
      const code = [];
      i++;
      while (i < lines.length) {
        const closing = lines[i].match(fence);
        if (closing && closing[2][0] === opening[2][0] && closing[2].length >= opening[2].length && !closing[3].trim()) { i++; break; }
        const spaces = lines[i].match(/^ */)[0].length;
        code.push(lines[i++].slice(Math.min(spaces, opening[1].length)));
      }
      blocks.push('<pre><code>' + escape(code.join('\n')) + '</code></pre>');
    } else if (codeIndent.test(line)) {
      const code = [];
      let end = 0;
      while (i < lines.length && (!lines[i].trim() || codeIndent.test(lines[i]))) {
        const current = lines[i++];
        code.push(current.replace(codeIndent, ''));
        if (current.trim()) end = code.length;
      }
      blocks.push('<pre><code>' + escape(code.slice(0, end).join('\n')) + '</code></pre>');
    } else if (displayMathOpen.test(line)) {
      let end = i + 1;
      while (end < lines.length && !displayMathClose.test(lines[end]) && !displayMathOpen.test(lines[end])) end++;
      if (end < lines.length && displayMathClose.test(lines[end])) {
        const math = renderEquation(lines.slice(i + 1, end).join('\n'), true, options.renderMath);
        blocks.push(math ? '<div class="math-block">' + math + '</div>'
          : '<p>' + lines.slice(i, end + 1).map(escape).join('<br>') + '</p>');
        i = end + 1;
      } else {
        blocks.push('<p>' + escape(line) + '</p>');
        i++;
      }
    } else if (heading.test(line)) {
      const [, marks, title] = line.match(heading);
      blocks.push('<h' + marks.length + '>' + lineToHtml(title) + '</h' + marks.length + '>');
      i++;
    } else if (rule.test(line)) { blocks.push('<hr>'); i++; }
    else if (isTable(line, lines[i + 1])) {
      const header = cells(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
        const row = cells(lines[i++]);
        rows.push('<tr>' + header.map((_, j) => '<td>' + lineToHtml(row[j] || '') + '</td>').join('') + '</tr>');
      }
      blocks.push('<div class="md-table"><table><thead><tr>' + header.map(cell => '<th>' + lineToHtml(cell) + '</th>').join('') +
        '</tr></thead><tbody>' + rows.join('') + '</tbody></table></div>');
    } else if (isListStart(line)) {
      const list = renderList(lines, i, options, depth);
      blocks.push(list.html);
      i = list.index;
    } else if (/^\s*>/.test(line)) {
      const quote = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) quote.push(lines[i++].replace(/^\s*>\s?/, ''));
      blocks.push('<blockquote>' + renderMarkdown(quote.join('\n'), options, depth + 1) + '</blockquote>');
    } else {
      const paragraph = [line];
      i++;
      while (i < lines.length && !boundary(i)) paragraph.push(lines[i++]);
      const paragraphHtml = paragraph.map(source => {
        const marker = source.match(escapedListItem)?.[0];
        return marker ? escape(marker.replace('\\', '')) + lineToHtml(source.slice(marker.length)) : lineToHtml(source);
      });
      blocks.push('<p>' + paragraphHtml.join('<br>') + '</p>');
    }
  }
  return blocks.join('\n');
}
