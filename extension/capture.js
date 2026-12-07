
(() => {
  if (globalThis.explainThisCaptureReady) return;
  globalThis.explainThisCaptureReady = true;

  const blocked = 'input,textarea,select,option,button,script,style,noscript,[hidden],[aria-hidden="true"],[role="textbox"],[role="combobox"],[role="searchbox"],[contenteditable]:not([contenteditable="false"])';
  const chromeOfPage = 'nav,aside,footer,form,[role="navigation"],[role="banner"],[role="contentinfo"],[role="complementary"]';
  const blocks = 'p,li,blockquote,pre,td,th,h1,h2,h3,h4,h5,h6,dt,dd,div,section,article,main';
  const normalize = text => text.replace(/\s+/gu, ' ').trim();
  const shorten = (text, length, end = false) => {
    const characters = Array.from(text);
    return (end ? characters.slice(-length) : characters.slice(0, length)).join('');
  };
  const elementOf = node => node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;

  function visible(parent, excludePageChrome = false) {
    if (!parent || parent.isContentEditable || parent.closest(blocked)) return false;
    if (excludePageChrome && parent.closest(chromeOfPage)) return false;
    const style = getComputedStyle(parent);
    if (style.visibility !== 'visible') return false;
    if (style.display !== 'contents') return parent.checkVisibility({ checkOpacity: true });

    // display: contents has no box of its own. Check the ancestor that lays out the text.
    let box = parent.parentElement;
    while (box && getComputedStyle(box).display === 'contents') box = box.parentElement;
    return Boolean(box?.checkVisibility({ checkOpacity: true }));
  }

  function readText(root, part, limit) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node = root.nodeType === Node.TEXT_NODE ? root : walker.nextNode();
    let previousBlock;
    let text = '';
    let visited = 0;
    for (; node; node = walker.nextNode()) {
      if (++visited > 3600) return { complete: false, text };
      if (!part.intersectsNode(node) || !visible(node.parentElement)) continue;
      const from = node === part.startContainer ? part.startOffset : 0;
      const to = node === part.endContainer ? part.endOffset : node.length;
      if (to <= from) continue;
      const block = node.parentElement.closest(blocks);
      if (text && block !== previousBlock) text += ' ';
      text += node.data.slice(from, Math.min(to, from + limit + 1));
      previousBlock = block;
      if (text.length > limit) return { complete: false, text };
    }
    return { complete: true, text };
  }

  function source() {
    const url = new URL(location.href);
    url.username = '';
    url.password = '';
    return { title: shorten(normalize(document.title), 200), url: url.href };
  }

  const headlineSelector = 'h1,h2,h3,h4,h5,h6,[role="heading"]';

  function linkOf(anchor) {
    if (!anchor) return null;
    try {
      const url = new URL(anchor.href);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
      return { url: url.href };
    } catch {
      return null;
    }
  }

  function adjacentText(block, selection) {
    if (!block?.contains(selection.startContainer) || !block.contains(selection.endContainer)) return '';
    const before = document.createRange();
    before.selectNodeContents(block);
    const after = before.cloneRange();
    before.setEnd(selection.startContainer, selection.startOffset);
    after.setStart(selection.endContainer, selection.endOffset);
    const earlier = readText(block, before, 8000);
    const later = readText(block, after, 3200);
    const prefix = earlier.complete ? shorten(normalize(earlier.text), 600, true) : '';
    const suffix = shorten(normalize(later.text), 599);
    return [prefix, suffix].filter(Boolean).join(' ');
  }

  let contextAnchor;
  document.addEventListener('contextmenu', event => {
    contextAnchor = event.composedPath().find(node => node instanceof HTMLAnchorElement);
  }, true);

  function captureLink(url) {
    let anchor = contextAnchor?.isConnected && contextAnchor.href === url ? contextAnchor : null;
    if (!anchor) {
      anchor = Array.from(document.links).find(link => link.href === url && visible(link));
    }
    const link = linkOf(anchor);
    if (!link || !visible(anchor)) return { error: 'link-title' };

    const head = anchor.querySelector(headlineSelector);
    const titleElement = head && visible(head) ? head : anchor;
    const range = document.createRange();
    range.selectNodeContents(titleElement);
    const visibleText = normalize(readText(titleElement, range, 4500).text);
    const label = normalize(anchor.getAttribute('aria-label') ?? anchor.title ?? '');
    const text = shorten(visibleText || label, 1500);
    if (!text) return { error: 'link-title' };
    return { text, context: adjacentText(anchor.closest('article,li,[role="listitem"]'), range), source: source(), link };
  }

  function captureSelection() {
    if (document.contentType !== 'text/html') return { error: 'unsupported' };
    const selection = window.getSelection();
    if (document.activeElement?.closest(blocked)) return { error: 'empty' };
    if (!selection?.rangeCount || selection.isCollapsed) return { error: 'empty' };

    const range = selection.getRangeAt(0);
    if (elementOf(range.startContainer)?.closest(blocked) || elementOf(range.endContainer)?.closest(blocked)) {
      return { error: 'empty' };
    }
    const picked = readText(range.commonAncestorContainer, range, 6500);
    const text = normalize(picked.text);
    if (!picked.complete || Array.from(text).length > 1500) return { error: 'long' };
    if (!text) return { error: 'empty' };
    const start = elementOf(range.startContainer);
    const end = elementOf(range.endContainer);
    const anchor = start?.closest('a[href]') ?? end?.closest('a[href]');
    const wholeLabel = anchor && normalize(anchor.innerText) === text;
    const startsInTitle = anchor?.closest(headlineSelector) || anchor?.querySelector(headlineSelector);
    const link = wholeLabel || (startsInTitle && anchor.contains(start) && anchor.contains(end))
      ? linkOf(anchor) : null;
    const block = link ? anchor.closest('article,li,[role="listitem"]') ?? start?.closest(blocks) : start?.closest(blocks);
    return { text, context: adjacentText(block, range), source: source(), ...(link ? { link } : {}) };
  }

  const pageBudget = 6200;
  let cachedPage;
  let pageRevision = 0;
  let pageObserver;

  async function readPage() {
    const root = document.body;
    if (!root) return { points: [], truncated: false };
    if (!pageObserver) {
      pageObserver = new MutationObserver(() => { pageRevision++; });
      pageObserver.observe(document.documentElement, {
        childList: true, characterData: true, subtree: true, attributes: true,
        attributeFilter: ['hidden', 'aria-hidden', 'class', 'style', 'contenteditable']
      });
    }

    const revision = pageRevision;
    const address = location.href;
    if (cachedPage?.revision === revision && cachedPage.address === address) return cachedPage.result;
    const readings = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (node.nodeType === Node.TEXT_NODE) return NodeFilter.FILTER_ACCEPT;
        if (node.matches(blocked + ',' + chromeOfPage)) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_SKIP;
      }
    });
    const visibility = new WeakMap();
    let previousBlock, buffer = '', section = '', visited = 0;

    function flush() {
      const text = normalize(buffer);
      buffer = '';
      if (!text) return;
      if (/^H[1-6]$/.test(previousBlock?.tagName)) {
        section = shorten(text, 150);
        readings.push({ text, heading: true, section });
      } else {
        const words = text.split(' ');
        let passage = '';
        for (const word of words) {
          if (passage && passage.length + word.length > 730) {
            readings.push({ text: passage, section });
            passage = '';
          }
          passage += (passage ? ' ' : '') + word;
        }
        if (passage) readings.push({ text: passage, section });
      }
    }

    const seen = new WeakSet();
    function readNode(node) {
      const parent = node.parentElement;
      if (!node.data || !parent) return;
      if (!visibility.has(parent)) visibility.set(parent, visible(parent, true));
      if (!visibility.get(parent)) return;
      const block = parent.closest(blocks) ?? root;
      if (block !== previousBlock) {
        flush();
        previousBlock = block;
      }
      if (buffer.length < 12000) buffer += node.data.slice(0, 12000 - buffer.length);
    }

    const deadline = performance.now() + 135;
    let truncated = false;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (++visited > 10000 || performance.now() >= deadline) {
        truncated = true;
        const tail = [];
        walker.currentNode = root;
        for (let text = walker.lastChild(); text && tail.length < 320 && !seen.has(text); text = walker.previousNode()) {
          tail.push(text);
        }
        flush();
        previousBlock = undefined;
        for (const text of tail.reverse()) readNode(text);
        break;
      }
      seen.add(node);
      readNode(node);
      if (visited % 420 === 0) {
        await new Promise(resolve => setTimeout(resolve, 0));
        if (location.href !== address) return { points: [], truncated: false };
      }
    }
    flush();
    const result = { points: readings, truncated };
    cachedPage = { revision, address, result };
    return result;
  }

  function termsOf(text) {
    return (text.toLocaleLowerCase('uk').match(/[\p{L}\p{N}]{3,}/gu) ?? [])
      .map(word => word.length > 5 ? word.slice(0, 5) : word);
  }

  async function pageContext(text, nearby) {
    const { points, truncated } = await readPage();
    const total = points.reduce((sum, point) => sum + point.text.length, 0);
    const lines = points.map(point => point.heading ? '§ ' + point.text : point.text);
    const fullText = lines.join('\n');
    if (fullText.length <= pageBudget) {
      return { text: fullText, coverage: fullText ? (truncated ? 'selected' : 'full') : 'none', total };
    }

    const selectedTerms = new Set(termsOf(text).slice(0, 40));
    const nearbyTerms = new Set(termsOf(nearby).slice(0, 60));
    const terms = new Set([...selectedTerms, ...nearbyTerms]);
    const frequencies = new Map();
    const indexed = points.map(point => {
      const commonTerms = [...new Set(termsOf(point.text + ' ' + point.section))].filter(term => terms.has(term));
      for (const term of commonTerms) frequencies.set(term, (frequencies.get(term) ?? 0) + 1);
      return commonTerms;
    });
    const ranked = points.map((point, index) => ({
      index,
      score: indexed[index].reduce((sum, term) => sum + (selectedTerms.has(term) ? 4 : 1)
        * Math.log1p(points.length / frequencies.get(term)), 0),
      point
    })).sort((first, second) => second.score - first.score);

    const chosen = new Set([0, points.length - 1]);
    for (let section = 1; section <= 5; section++) {
      chosen.add(Math.floor(section * (points.length - 1) / 6));
    }
    for (const result of ranked.filter(item => item.score > 0 && !item.point.heading).slice(0, 7)) {
      chosen.add(result.index);
    }

    const headings = points.filter(point => point.heading).map(point => shorten(point.text, 125));
    // Keep the end of the section outline on pages with a long table of contents.
    const outline = headings.length > 10 ? [...headings.slice(0, 6), '…', ...headings.slice(-4)] : headings;
    const excerpts = [...chosen].sort((first, second) => first - second);
    const slot = Math.floor(4540 / excerpts.length);
    const summary = [
      outline.length ? 'Розділи сторінки: ' + shorten(outline.join(' · '), 1100) : '',
      ...excerpts.map(index => {
        const point = points[index];
        const label = point.section && !point.heading ? '[' + shorten(point.section, 55) + '] ' : '';
        return label + shorten(lines[index], slot - label.length);
      })
    ].filter(Boolean).join('\n\n');
    return { text: shorten(summary, pageBudget), coverage: 'selected', total };
  }

  const watchers = new Set();
  let timer;
  let selectingWithPointer = false;
  function report(port, initial = false) {
    const snapshot = captureSelection();
    // Collapsing the page selection while clicking in the panel keeps the captured fragment.
    if (snapshot.text || snapshot.error === 'long') port.postMessage({ ...snapshot, initial });
  }
  function onSelection() {
    clearTimeout(timer);
    if (selectingWithPointer) return;
    timer = setTimeout(() => {
      for (const port of watchers) report(port);
    }, 235);
  }

  function startSelection() {
    selectingWithPointer = true;
    clearTimeout(timer);
  }

  function finishSelection() {
    selectingWithPointer = false;
    onSelection();
  }

  chrome.runtime.onConnect.addListener(port => {
    if (port.name !== 'explainthis-selection') return;
    if (!watchers.size) {
      document.addEventListener('selectionchange', onSelection);
      document.addEventListener('pointerdown', startSelection, true);
      document.addEventListener('pointerup', finishSelection, true);
      document.addEventListener('pointercancel', finishSelection, true);
      window.addEventListener('blur', finishSelection);
    }
    watchers.add(port);
    port.onDisconnect.addListener(() => {
      watchers.delete(port);
      if (!watchers.size) {
        clearTimeout(timer);
        document.removeEventListener('selectionchange', onSelection);
        document.removeEventListener('pointerdown', startSelection, true);
        document.removeEventListener('pointerup', finishSelection, true);
        document.removeEventListener('pointercancel', finishSelection, true);
        window.removeEventListener('blur', finishSelection);
        selectingWithPointer = false;
      }
    });
    report(port, true);
  });

  chrome.runtime.onMessage.addListener((message, _sender, respond) => {
    if (message.type === 'capture-selection') respond(captureSelection());
    if (message.type === 'capture-link') respond(captureLink(message.url));
    if (message.type === 'page-context') {
      const current = source();
      if (current.url !== message.url) { respond(null); return; }
      pageContext(message.text, message.nearby).then(respond, () => respond(null));
      return true;
    }
  });
})();
