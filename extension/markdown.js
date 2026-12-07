
import { accentSymbols } from './accents.js';

const tick = String.fromCharCode(96);
const accentPrefix = /^\[accent:([a-z-]+)\]\s*/u;
const bareAccent = /^\[([a-z-]+)\]\s+/u;
const literalAccents = new Set([...accentSymbols.values()].filter(
  symbol => /\p{Extended_Pictographic}/u.test(symbol) || ['◆', '▤', '✓', '✕', '➜', '✦'].includes(symbol)
));
const withoutAccentMarkers = text => text.replace(/\[accent:[a-z-]+\]\s*/gu, '');
const inlineTokens = new RegExp([
  tick + '[^' + tick + '\\n]+' + tick,
  '\\*\\*\\*[^*\\n]+\\*\\*\\*',
  '(?<![\\p{L}\\p{N}_])___[^_\\n]+___(?![\\p{L}\\p{N}_])',
  '\\*\\*(?:[^*\\n]|\\*(?!\\*))+\\*\\*',
  '(?<![\\p{L}\\p{N}_])__(?:[^_\\n]|_(?!_))+__(?![\\p{L}\\p{N}_])',
  '\\*[^*\\n]+\\*',
  '(?<![\\p{L}\\p{N}_])_[^_\\n]+_(?![\\p{L}\\p{N}_])',
  '~~[^~\\n]+~~',
  '\\[[^\\]\\n]+\\]\\(https?://[^\\s)]+\\)'
].join('|'), 'gu');

export function linkUrl(value) {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.href : '';
  } catch {
    return '';
  }
}

export function appendInline(node, input) {
  let end = 0;
  for (const match of input.matchAll(inlineTokens)) {
    node.append(withoutAccentMarkers(input.slice(end, match.index)));
    const value = match[0];
    const link = value.match(/^\[([^\]]+)\]\((.+)\)$/u);
    if (link && linkUrl(link[2])) {
      const anchor = document.createElement('a');
      anchor.href = linkUrl(link[2]);
      anchor.target = '_blank';
      anchor.rel = 'noopener noreferrer';
      appendInline(anchor, link[1]);
      node.append(anchor);
    } else if (value.startsWith(tick)) {
      const code = document.createElement('code');
      code.textContent = value.slice(1, -1);
      node.append(code);
    } else if (value.startsWith('***') || value.startsWith('___')) {
      const strong = document.createElement('strong');
      const emphasis = document.createElement('em');
      emphasis.textContent = withoutAccentMarkers(value.slice(3, -3));
      strong.append(emphasis);
      node.append(strong);
    } else {
      const format = value.startsWith('~~') ? 'del'
        : value.startsWith('**') || value.startsWith('__') ? 'strong' : 'em';
      const width = format === 'em' ? 1 : 2;
      const element = document.createElement(format);
      appendInline(element, value.slice(width, -width));
      node.append(element);
    }
    end = match.index + value.length;
  }
  node.append(withoutAccentMarkers(input.slice(end)));
}

const heading = /^(#{1,6})\s+(.+)$/u;
const itemPattern = /^(\s*)([-+*]|\d+[.)])\s+(.+)$/u;
const rule = /^(?:-{3,}|\*{3,}|_{3,})$/u;
const fence = tick.repeat(3);
const cells = line => line.trim().replace(/^\||\|$/gu, '').split(/(?<!\\)\|/u).map(cell => cell.trim().replace(/\\\|/gu, '|'));
const tableFormat = (line, next) => Boolean(line?.includes('|') && next?.includes('|')
  && cells(line).length >= 2 && cells(line).length === cells(next).length
  && cells(next).every(cell => /^:?-{2,}:?$/u.test(cell)));

function tableFor(rows) {
  const scroll = document.createElement('div');
  scroll.className = 'table-scroll';
  scroll.tabIndex = 0;
  scroll.setAttribute('aria-label', 'Таблиця');
  const table = document.createElement('table');
  const head = table.createTHead();
  const body = table.createTBody();
  rows.forEach((row, index) => {
    const tr = (index ? body : head).insertRow();
    row.forEach(value => {
      const cell = document.createElement(index ? 'td' : 'th');
      if (!index) cell.scope = 'col';
      appendInline(cell, value);
      tr.append(cell);
    });
  });
  scroll.append(table);
  return scroll;
}

function listType(marker) {
  return /^\d/u.test(marker) ? 'ol' : 'ul';
}

function appendList(parent, lines, start, indent, type) {
  const list = document.createElement(type);
  if (type === 'ol') {
    const firstMarker = itemPattern.exec(lines[start])[2];
    list.start = Number.parseInt(firstMarker, 10);
  }
  let index = start;
  while (index < lines.length) {
    const item = itemPattern.exec(lines[index]);
    if (!item || item[1].length < indent) break;
    if (item[1].length > indent) {
      if (!list.lastElementChild) break;
      index = appendList(list.lastElementChild, lines, index, item[1].length, listType(item[2]));
      continue;
    }
    if (listType(item[2]) !== type) break;
    const li = document.createElement('li');
    appendInline(li, item[3]);
    list.append(li);
    index++;
    // Preserve a common Markdown format with blank lines between list items.
    if (!lines[index]?.trim() && itemPattern.test(lines[index + 1] ?? '')) index++;
  }
  parent.append(list);
  return index;
}

function accentFor(title) {
  if (/^(?:приклад|наприклад|як це виглядає)/iu.test(title)) return '💡';
  if (/^(?:як\s+(?:це\s+)?працює|механізм|кроки)/iu.test(title)) return '⚙️';
  if (/^(?:історія|походження|звідки)/iu.test(title)) return '🕰️';
  if (/^(?:порівняння|чим відрізняється)/iu.test(title)) return '↔';
  if (/^(?:застосування|де використовують|на практиці)/iu.test(title)) return '➜';
  if (/^(?:підсумок|висновок|коротко|головне)/iu.test(title)) return '✦';
  if (/^(?:нюанс|важливо|типова помилка)/iu.test(title)) return '📌';
  return '';
}

function makeAccent(mark) {
  const icon = document.createElement('span');
  icon.className = 'answer-accent';
  icon.setAttribute('aria-hidden', 'true');
  icon.textContent = mark;
  return icon;
}

export function renderMarkdown(target, value, { accents = false, leadAccent = false } = {}) {
  const fragment = document.createDocumentFragment();
  const text = String(value ?? '').replace(/\r\n?/gu, '\n');
  const lines = text.split('\n');
  const used = new Set();
  const accentLimit = lines.length >= 12 || text.length >= 1100 ? 5 : 2;
  function appendAccent(element, content) {
    const bare = bareAccent.exec(content);
    const prefix = accentPrefix.exec(content) ?? (accentSymbols.has(bare?.[1]) ? bare : null);
    const leading = !prefix && /^(\S+)\s+(?=[\p{L}*_])/u.exec(content);
    const glyph = literalAccents.has(leading?.[1]) ? leading : null;
    const clean = content.slice(prefix?.[0].length ?? glyph?.[0].length ?? 0);
    if (accents && used.size < accentLimit) {
      const mark = accentSymbols.get(prefix?.[1]) ?? glyph?.[1] ?? accentFor(clean.replace(/^[*_]+/u, ''));
      if (mark && !used.has(mark)) {
        element.append(makeAccent(mark));
        used.add(mark);
      }
    }
    appendInline(element, clean);
  }
  const blockStart = (line, next) => line.trimStart().startsWith(fence)
    || heading.test(line) || itemPattern.test(line) || line.startsWith('>') || rule.test(line.trim()) || tableFormat(line, next);

  for (let index = 0; index < lines.length;) {
    const line = lines[index];
    if (!line.trim()) { index++; continue; }

    if (line.trimStart().startsWith(fence)) {
      const code = [];
      index++;
      while (index < lines.length && !lines[index].trimStart().startsWith(fence)) code.push(lines[index++]);
      if (index < lines.length) index++;
      const pre = document.createElement('pre');
      const element = document.createElement('code');
      element.textContent = code.join('\n');
      pre.append(element);
      fragment.append(pre);
      continue;
    }
    if (tableFormat(line, lines[index + 1])) {
      const rows = [cells(line)];
      index += 2;
      while (index < lines.length && lines[index].includes('|') && lines[index].trim()
        && !heading.test(lines[index]) && !itemPattern.test(lines[index])) {
        rows.push(cells(lines[index++]));
      }
      fragment.append(tableFor(rows));
      continue;
    }

    const title = heading.exec(line);
    if (title) {
      const h = document.createElement(title[1].length <= 2 ? 'h3' : title[1].length === 3 ? 'h4' : 'h5');
      appendAccent(h, title[2]);
      fragment.append(h);
      index++;
      continue;
    }

    const item = itemPattern.exec(line);
    if (item) {
      index = appendList(fragment, lines, index, item[1].length, listType(item[2]));
      continue;
    }

    if (line.startsWith('>')) {
      const quote = document.createElement('blockquote');
      const text = [];
      while (lines[index]?.startsWith('>')) text.push(lines[index++].replace(/^>\s?/u, ''));
      appendInline(quote, text.join('\n'));
      fragment.append(quote);
      continue;
    }

    if (rule.test(line.trim())) {
      fragment.append(document.createElement('hr'));
      index++;
      continue;
    }

    const paragraph = document.createElement('p');
    const text = [lines[index++].trim()];
    while (index < lines.length && lines[index].trim() && !blockStart(lines[index], lines[index + 1])) {
      text.push(lines[index++].trim());
    }
    appendAccent(paragraph, text.join(' '));
    fragment.append(paragraph);
  }
  if (accents && leadAccent && used.size === 0) {
    fragment.querySelector('p, h3, h4, li')?.prepend(makeAccent('💡'));
  }
  target.replaceChildren(fragment);
}
