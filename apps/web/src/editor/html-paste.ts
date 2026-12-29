import { readLanguage } from './code-languages.js';
import { splitIcon } from './emoji.js';

/**
 * Rewrites the HTML of other programs into the form that the schema reads. Everything that is not
 * mentioned here stays as it is, because the schema reads normal HTML itself.
 */

function replaceWithContent(element: Element): void {
  element.replaceWith(...element.childNodes);
}

function createBlock(document: Document, type: string, content: Iterable<Node>): HTMLElement {
  const block = document.createElement('div');
  block.dataset['type'] = type;
  block.append(...content);
  return block;
}

/** Google Docs puts everything into a `<b>` that is not bold. */
function removeFalseBold(root: ParentNode): void {
  for (const element of root.querySelectorAll<HTMLElement>('b, strong')) {
    if (/^(?:normal|400)$/.test(element.style.fontWeight)) replaceWithContent(element);
  }
}

/** `<ul><li>a</li><ul>…</ul></ul>` is not valid, but common. The inner list belongs to the item. */
function moveListsIntoItems(root: ParentNode): void {
  for (const list of root.querySelectorAll('ul > ul, ul > ol, ol > ul, ol > ol')) {
    const item = list.previousElementSibling;
    if (item?.tagName === 'LI') item.append(list);
  }
}

function convertToggles(root: ParentNode, document: Document): void {
  // The innermost first, so that a toggle is complete before the one around it moves it.
  for (const details of [...root.querySelectorAll('details')].reverse()) {
    const title = document.createElement('p');
    const summary = details.querySelector(':scope > summary');
    title.append(...(summary?.childNodes ?? []));
    summary?.remove();
    details.replaceWith(createBlock(document, 'toggle', [title, ...details.childNodes]));
  }
  for (const list of root.querySelectorAll('ul.toggle')) {
    list.replaceWith(...[...list.children].flatMap((item) => [...item.childNodes]));
  }
}

function firstTextNode(element: Element, document: Document): Text | null {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    if (node instanceof Text && node.data.trim() !== '') return node;
  }
  return null;
}

function convertCallouts(root: ParentNode, document: Document, isNotion: boolean): void {
  for (const callout of [...root.querySelectorAll('aside, figure.callout')].reverse()) {
    let icon: string | null = null;
    const iconElement = callout.querySelector('.icon');
    if (iconElement !== null) {
      icon = splitIcon(iconElement.textContent ?? '').icon;
      iconElement.remove();
    } else {
      const text = firstTextNode(callout, document);
      const parts = splitIcon(text?.data ?? '');
      icon = parts.icon;
      if (text !== null && icon !== null) text.data = parts.rest;
    }
    // Other pages use `aside` for a side column.
    if (icon === null && !isNotion && !callout.matches('.callout')) continue;
    const block = createBlock(document, 'callout', callout.childNodes);
    if (icon !== null) block.dataset['icon'] = icon;
    callout.replaceWith(block);
  }
}

/** Reads and removes the checkbox at the start of an item. Null if there is none. */
function takeCheckbox(item: Element, document: Document): boolean | null {
  const input = item.querySelector<HTMLElement>(
    ':scope > input[type="checkbox"], :scope > :is(p, label, div, span):first-child > input[type="checkbox"], :scope > .checkbox',
  );
  if (input !== null) {
    input.remove();
    return input.hasAttribute('checked') || input.classList.contains('checkbox-on');
  }
  const text = firstTextNode(item, document);
  const match = /^\s*\[([ xX])\]\s+/.exec(text?.data ?? '');
  if (text === null || match === null) return null;
  text.data = text.data.slice(match[0].length);
  return match[1] !== ' ';
}

function convertTasks(root: ParentNode, document: Document): void {
  for (const list of [...root.querySelectorAll('ul:not([data-type])')].reverse()) {
    const lists: HTMLElement[] = [];
    for (const item of [...list.children]) {
      const checked = item.tagName === 'LI' ? takeCheckbox(item, document) : null;
      const type = checked === null ? '' : 'taskList';
      let target = lists.at(-1);
      if (target === undefined || (target.dataset['type'] ?? '') !== type) {
        target = document.createElement('ul');
        if (type !== '') target.dataset['type'] = type;
        lists.push(target);
      }
      if (checked !== null) {
        const content = document.createElement('div');
        content.append(...item.childNodes);
        const task = document.createElement('li');
        task.dataset['type'] = 'taskItem';
        task.dataset['checked'] = String(checked);
        task.append(content);
        target.append(task);
      } else target.append(item);
    }
    if (lists.some(({ dataset }) => dataset['type'] !== undefined)) list.replaceWith(...lists);
    else list.append(...lists.flatMap((part) => [...part.childNodes]));
  }
}

const LANGUAGE_CLASS = /^(?:language-|lang-|highlight-source-)(.+)$/;

function convertCode(root: ParentNode, document: Document): void {
  for (const pre of root.querySelectorAll('pre')) {
    const code = pre.querySelector('code');
    const classes = [code, pre, pre.parentElement].flatMap((element) => [
      ...(element?.classList ?? []),
    ]);
    const named = classes.map((name) => LANGUAGE_CLASS.exec(name)?.[1]).find((name) => name);
    const language = readLanguage(named ?? pre.getAttribute('lang'));
    const content = document.createElement('code');
    for (const lineBreak of pre.querySelectorAll('br')) lineBreak.replaceWith('\n');
    content.textContent = (pre.textContent ?? '').replace(/\n$/, '');
    if (language !== null) content.className = `language-${language}`;
    const block = document.createElement('pre');
    block.append(content);
    pre.replaceWith(block);
  }
}

export function normalizePastedHtml(html: string): string {
  // The editor wrote this itself.
  if (html.includes('data-pm-slice')) return html;
  const document = new DOMParser().parseFromString(html, 'text/html');
  const { body } = document;
  for (const element of body.querySelectorAll('style, script, template')) element.remove();
  removeFalseBold(body);
  moveListsIntoItems(body);
  convertCode(body, document);
  convertToggles(body, document);
  convertCallouts(body, document, html.includes('notionvc'));
  convertTasks(body, document);
  return body.innerHTML;
}
