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

const layoutAttributes = String.raw`(?:\s+[A-Za-z]+(?:=(?:"[^"<>\n]*"|\{(?:\d+|true|false)\}|\d+))?)*`;
const inlineTextTag = String.raw`\\?<text(${layoutAttributes})\s*\\?>([^<\n]*?)\\?<\/text\\?>`;
const inlinePattern = new RegExp(
  /(\x60+)([^\n]*?)\1|(!?)\[([^\]\n]*)\]\(([^()\s]+(?:\([^()\s]*\)[^()\s]*)*)\)|(\*\*|(?<![\p{L}\p{N}_])__)(.+?)\6|(\*|(?<![\p{L}\p{N}_])_)([^*\n_]+)\8|~~(.+?)~~|(?<!\\)\\\(([^\n]+?)(?<!\\)\\\)/.source + '|' + inlineTextTag,
  'gu',
);

function inline(source, options, depth = 0) {
  if (depth > 8) return escape(source);
  const { resolveLink, renderMath, artifactOrigin } = options;
  let result = '';
  let end = 0;
  for (const match of source.matchAll(inlinePattern)) {
    result += escape(source.slice(end, match.index));
    if (match[1]) result += '<code>' + escape(match[2]) + '</code>';
    else if (match[3] === '!') result += embeddedImage(match[4], match[5]) || escape(match[0]);
    else if (match[3] === '') {
      const target = match[5].replace(/\\&/g, '&');
      const local = resolveLink?.(target);
      let href = artifactDownloadId(local) ? local : safeLink(target);
      if (artifactOrigin && href.startsWith(artifactOrigin + '/')) {
        const path = href.slice(artifactOrigin.length);
        if (artifactDownloadId(path)) href = path;
      }
      result += href && match[4] ? '<a href="' + escape(href) + '" target="_blank" rel="noopener noreferrer">' + inline(match[4], options, depth + 1) + '</a>' : escape(match[0]);
    } else if (match[6]) result += '<strong>' + inline(match[7], options, depth + 1) + '</strong>';
    else if (match[8]) result += '<em>' + inline(match[9], options, depth + 1) + '</em>';
    else if (match[10]) result += '<del>' + inline(match[10], options, depth + 1) + '</del>';
    else if (match[12] !== undefined) {
      result += '<span class="' + layoutClasses('text', layoutProps(match[12])).join(' ') + '">'
        + inline(match[13], options, depth + 1) + '</span>';
    } else result += renderEquation(match[11], false, renderMath) || escape(match[0]);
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

const layoutStart = /^ {0,3}\\?<(?:card|grid|box|svg)(?=[\s>\\])/;
const layoutTags = {
  card: ['grid', 'row', 'caption', 'title', 'text', 'divider', 'box'],
  grid: ['grid-item'],
  'grid-item': ['card', 'caption', 'title', 'text'],
  row: ['icon', 'caption', 'title', 'text', 'spacer', 'box'],
  box: ['box', 'caption', 'title', 'text', 'icon', 'row', 'divider'],
  caption: [], title: [], text: [], icon: [], divider: [], spacer: [],
};
const inlineLayoutText = new Set(['caption', 'title', 'text', 'row']);
const blockLayoutText = new Set(['card', 'box']);
// Recognize only the literal file action. Never evaluate handler text or use its URL as an href.
const downloadButton = /<button\s+(?:block\s+)?onClick\s*=\s*\{\s*\(\s*\)\s*=>\s*GenUI\.openUrl\(\s*(?<quote>["'])(?<file>sandbox:\/mnt\/data\/[^"'<>\\\r\n]+)\k<quote>\s*\)\s*\}\s*>(?<label>[^<]+)<\/button>/;
const layoutToken = new RegExp(String.raw`(<svg(?=[\s>])[\s\S]*?<\/svg\s*>)|<(\/?)([a-z-]+)(${layoutAttributes})\s*(\/?)>|${downloadButton.source}`, 'g');

function layoutProps(source) {
  return Object.fromEntries([...source.matchAll(/\s+([A-Za-z]+)(?:=(?:"([^"<>\n]*)"|\{(\d+|true|false)\}|(\d+)))?/g)]
    .map(([, key, quoted, literal, number]) => [key, quoted ?? literal ?? number ?? 'true']));
}

function layoutClasses(tag, props) {
  const classes = [tag === 'card' ? 'assistant-card' : 'card-' + tag];
  if (tag === 'grid' && /^[1-4]$/.test(props.columns || '')) classes.push('card-columns-' + props.columns);
  if (tag === 'title' && props.size === '2xl') classes.push('card-title-large');
  if (['title', 'text'].includes(tag) && props.tabularNums === 'true') classes.push('card-tabular');
  if (tag === 'text' && props.weight === 'medium') classes.push('card-text-medium');
  if (tag === 'row' && props.align === 'center') classes.push('card-row-centered');
  if (['caption', 'title', 'text'].includes(tag) && props.color === 'success') classes.push('card-success');
  if (['caption', 'title', 'text'].includes(tag) && props.textAlign === 'center') classes.push('card-text-centered');
  if (tag === 'box' && props.border === 'true') classes.push('card-box-border');
  if (tag === 'box' && props.align === 'center') classes.push('card-box-centered');
  if (tag === 'box' && props.direction === 'row') classes.push('card-box-row');
  if (tag === 'box' && props.radius === 'full') classes.push('card-box-rounded');
  if (tag === 'box' && ['sm', 'md', 'lg', 'xl'].includes(props.radius)) classes.push('card-box-radius-' + props.radius);
  if (tag === 'box' && props.clip === 'true') classes.push('card-box-clip');
  return classes;
}

function layoutStyle(tag, props) {
  const styles = [];
  const gap = Number(props.gap);
  if (['card', 'grid', 'box'].includes(tag) && Number.isInteger(gap) && gap >= 0 && gap <= 16 && (tag === 'box' || gap !== 3)) {
    styles.push('gap:' + gap * 4 + 'px');
  }
  if (tag === 'box') {
    if (props.flex === '1') styles.push('flex:1');
    if (/^\d{1,2}$/.test(props.height || '')) styles.push('height:' + Number(props.height) * 4 + 'px');
    if (/^(?:\d|1[0-6])$/.test(props.padding || '')) styles.push('padding:' + Number(props.padding) * 4 + 'px');
    if (/^\d{1,3}(?:\.\d{1,4})?%$/.test(props.width || '') && Number.parseFloat(props.width) <= 100) {
      styles.push('width:' + props.width);
    }
    if (/^[1-9]\d?px$/.test(props.size || '')) styles.push('width:' + props.size, 'height:' + props.size, 'flex:none');
    if (props.background === 'surface-tertiary') styles.push('background:var(--border)');
    else if (layoutColor.test(props.background || '')) styles.push('background:' + props.background);
  }
  return styles.length ? ' style="' + styles.join(';') + '"' : '';
}

const layoutColor = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;
const layoutEach = /\{#each\s+(\[[\s\S]{1,4000}?\])\s+as\s+([a-z]\w{0,15})\}([\s\S]{1,2000}?)\{\/each\}/g;
const recordKey = /("(?:[^"\\]|\\.)*")|([a-z]\w{0,15})(?=\s*:)/gi;

function expandLayoutRows(source) {
  const labels = [];
  if (!source.includes('{#each') || source.includes('\uE000')) return { source, labels };
  const expanded = source.replace(layoutEach, (block, literal, variable, body) => {
    let rows;
    try { rows = JSON.parse(literal.replace(recordKey, (token, string, key) => string || JSON.stringify(key))); }
    catch { return block; }
    if (!Array.isArray(rows) || !rows.length || rows.length > 24 || body.includes('{#each')) return block;
    const indexed = Array.isArray(rows[0]);
    if (rows.some(row => !row || Array.isArray(row) !== indexed || typeof row !== 'object'
        || Object.values(row).some(value => typeof value !== 'string' && !Number.isFinite(value)))) return block;

    const reference = '\\{' + variable + (indexed ? '\\[(\\d{1,3})\\]' : '\\.(\\w{1,16})') + '\\}';
    const field = new RegExp(reference, 'g');
    const color = new RegExp('\\bbackground=' + reference, 'g');
    const template = body.trim().replace(/\s*\n\s*/g, ' ');
    const getValue = (row, key) => Object.hasOwn(row, key) ? row[key] : undefined;
    const rendered = rows.map(row => template
      .replace(color, (attribute, key) => layoutColor.test(getValue(row, key)) ? 'background="' + row[key] + '"' : attribute)
      .replace(field, (placeholder, key) => {
        const value = getValue(row, key);
        return value === undefined ? placeholder : '\uE000' + (labels.push(escape(value)) - 1) + '\uE001';
      }));
    if (rendered.some(row => row.includes('{' + variable))) return block;
    // Keep the source line count so Markdown resumes after the original card.
    return rendered.join(' ') + '\n'.repeat(block.split('\n').length - 1);
  });
  return expanded.length <= 32_000 ? { source: expanded, labels } : { source, labels: [] };
}

// Some history diagrams describe a grid of circles with two finite SVG template loops.
const svgCircleGrid = new RegExp([
  /\{#each\s+\[(?<rows>[\d, \t]{1,48})\]\s+as\s+(?<row>[a-z]\w{0,15})\}/.source,
  /\{#each\s+\[(?<columns>[\d, \t]{1,48})\]\s+as\s+(?<column>[a-z]\w{0,15})\}/.source,
  String.raw`<circle\s+cx=\{(?<x>\d{1,5})\+\k<column>\*(?<dx>\d{1,5})\}`,
  String.raw`cy=\{(?<y>\d{1,5})\+\k<row>\*(?<dy>\d{1,5})\}(?<attrs>[^<>\n{}]{0,256})/>`,
  /\{\/each\}/.source,
  /\{\/each\}/.source,
].join('\\s*'), 'g');
// In history a grid line may be a path template with one indexed coordinate.
// Recognize only the literal repeat count and origin + index * spacing.
const svgPathGrid = new RegExp([
  /\{#each\s+Array\.from\(\s*\{\s*length\s*:\s*(?<count>\d{1,2})\s*\}\s*\)\s+as\s+_\s*,\s*(?<index>[a-z]\w{0,15})\}/.source,
  String.raw`<path\s+d=\{\x60(?<before>M[\d., -]{0,20})\$\{\s*(?<origin>-?\d{1,5})\s*\+\s*\k<index>\s*\*\s*(?<step>\d{1,5})\s*\}`
    + /(?<after>[\d., HV-]{1,40})\x60\}(?<attrs>[^<>\n{}]{0,256})\/>/.source,
  /\{\/each\}/.source,
].join('\\s*'), 'g');
const svgPresentationAttribute = /^(?:fillOpacity|fontFamily|fontSize|fontWeight|markerEnd|strokeDasharray|strokeLinecap|strokeLinejoin|strokeOpacity|strokeWidth|textAnchor)$/;

function expandSvgPathGrid(...match) {
  const { count, before, origin, step, after, attrs } = match.at(-1);
  if (Number(count) < 1 || Number(count) > 64) return match[0];
  return Array.from({ length: Number(count) }, (_, index) =>
    '<path d="' + before + (Number(origin) + index * Number(step)) + after + '"' + attrs + '/>',
  ).join('');
}

function expandSvgCircleGrid(...match) {
  const { rows, columns, x, y, dx, dy, attrs } = match.at(-1);
  const rowValues = rows.split(',').map(value => value.trim());
  const columnValues = columns.split(',').map(value => value.trim());
  if (rowValues.length > 8 || columnValues.length > 8
    || [...rowValues, ...columnValues].some(value => !/^\d{1,3}$/.test(value))) return match[0];
  return rowValues.flatMap(row => columnValues.map(column =>
    '<circle cx="' + (Number(x) + column * dx) + '" cy="' + (Number(y) + row * dy) + '"' + attrs + '/>',
  )).join('');
}

function renderLayoutSvg(svg, inlineSvg) {
  // Prefer the browser's completed image when history identifies the same diagram.
  if (typeof inlineSvg === 'string' && inlineSvg.startsWith('data:image/svg+xml;')) {
    const original = embeddedImage('', inlineSvg);
    if (original) return original;
  }
  let markup = svg.replace(svgCircleGrid, expandSvgCircleGrid).replace(svgPathGrid, expandSvgPathGrid);
  if (/\{(?:#each|\/each)\b|\$\{|=\s*\{/.test(markup)) {
    return '<span class="card-caption">Open the original chat to view this diagram.</span>';
  }
  markup = markup.replace(/<[a-z][\w:-]*(?:\s(?:[^<>"']|"[^"]*"|'[^']*')*)?\/?>/gi, element => element.replace(
    /(\s)([\w:-]+)(\s*=\s*(?:"[^"]*"|'[^']*'))/g, (attribute, space, name, value) =>
      svgPresentationAttribute.test(name) ? space + name.replace(/[A-Z]/g, letter => '-' + letter.toLowerCase()) + value : attribute,
  ));
  if (!/^<svg\b[^>]*\sfont-family\s*=/.test(markup)) {
    markup = markup.replace(/^<svg\b/, '<svg font-family="system-ui, sans-serif"');
  }
  if (!/^<svg\b[^>]*\sxmlns\s*=/.test(markup)) {
    markup = markup.replace(/^<svg\b/, '<svg xmlns="http://www.w3.org/2000/svg"');
  }
  try { return embeddedImage('', 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(markup)); }
  catch { return ''; }
}

function renderAssistantLayout(lines, start, renderInline, options) {
  const source = [];
  let length = 0;
  for (let index = start; index < Math.min(lines.length, start + 120); index++) {
    const line = lines[index];
    length += line.length + 1;
    if (fence.test(line) || length > 32_000) break;
    // History can escape tag delimiters and use Markdown hard breaks on entire lines.
    source.push(line.replace(/(?<!\\)\\[ \t]*$/, '').replace(/\\([<>])/g, '$1'));
  }
  const expanded = expandLayoutRows(source.join('\n'));
  const rendered = renderLayoutTree(expanded.source, renderInline, options);
  if (!rendered) return null;
  const html = expanded.labels.length
    ? rendered.html.replace(/\uE000(\d+)\uE001/g, (placeholder, index) => expanded.labels[index] ?? placeholder)
    : rendered.html;
  return { html, index: start + rendered.lines };
}

function renderLayoutTree(source, renderInline, { resolveLink, inlineSvg }) {
  const stack = [];
  let end = 0;
  let result = '';
  function finish() {
    const lineEnd = source.indexOf('\n', end);
    if (source.slice(end, lineEnd < 0 ? undefined : lineEnd).trim()) return null;
    return { html: result, lines: source.slice(0, end).split('\n').length };
  }
  for (const match of source.matchAll(layoutToken)) {
    const [, svg, closing, tag, rawProps, selfClosing] = match;
    const between = source.slice(end, match.index).trim();
    end = match.index + match[0].length;
    const parent = stack.at(-1);
    if (match.groups.file) {
      if (parent?.tag !== 'card' || between) return null;
      const href = resolveLink?.(match.groups.file);
      const label = escape(match.groups.label.trim());
      const link = artifactDownloadId(href) ? '<a href="' + escape(href) + '">' + label + '</a>' : label;
      result += '<div class="card-copy">' + link + '</div>';
      continue;
    }
    if (svg) {
      if (between || (parent && parent.tag !== 'box' && parent.tag !== 'card')) return null;
      const image = renderLayoutSvg(svg, inlineSvg);
      if (!image) return null;
      result += image;
      if (!parent) return finish();
      continue;
    }
    if (!Object.hasOwn(layoutTags, tag)) return null;
    if (between) {
      if (between.includes('<') || between.includes('{#each') || between.includes('{/each}')) return null;
      if (blockLayoutText.has(parent?.tag)) result += '<div class="card-copy">' + renderInline(between) + '</div>';
      else if (inlineLayoutText.has(parent?.tag)) result += parent.plain ? escape(between).replace(/&amp;(amp|lt|gt);/g, '&$1;') : renderInline(between);
      else return null;
    }
    if (closing) {
      if (parent?.tag !== tag || rawProps || selfClosing) return null;
      result += '</' + stack.pop().element + '>';
      if (!stack.length) return finish();
      continue;
    }
    if (parent ? !layoutTags[parent.tag].includes(tag) : !['card', 'grid', 'box'].includes(tag)) return null;
    const props = layoutProps(rawProps);
    if (['divider', 'icon', 'spacer'].includes(tag)) {
      if (!selfClosing) return null;
      if (tag === 'divider') result += '<hr>';
      else if (tag === 'spacer') result += '<span class="card-spacer" aria-hidden="true"></span>';
      else if (props.name === 'check-circle-filled') result += '<span class="card-check" aria-hidden="true">✓</span>';
      else if (props.name === 'arrow-down') result += '<span class="card-arrow" aria-hidden="true">↓</span>';
      else if (props.name === 'file-archive') {
        const large = props.size === '3xl' ? ' card-icon-large' : '';
        result += '<span class="card-archive-icon' + large + '" aria-hidden="true"></span>';
      }
      continue;
    }
    if (selfClosing && tag !== 'box') return null;
    const element = ({ card: 'section', caption: 'small', title: 'strong', text: 'span' })[tag] || 'div';
    result += '<' + element + ' class="' + layoutClasses(tag, props).join(' ') + '"' + layoutStyle(tag, props) + '>';
    if (selfClosing) result += '</' + element + '>';
    else stack.push({ tag, element, plain: props.plain === 'true' });
  }
  return null;
}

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
    || rule.test(lines[index]) || layoutStart.test(lines[index]) || displayMathOpen.test(lines[index]) || isListStart(lines[index]) || /^\s*>/.test(lines[index])
    || isTable(lines[index], lines[index + 1]);
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    const layout = layoutStart.test(line) && renderAssistantLayout(lines, i, lineToHtml, options);
    if (layout) { blocks.push(layout.html); i = layout.index; continue; }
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
