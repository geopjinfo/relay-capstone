/**
 * An integration mark (REQ-511 part two, D-1791): an SVG an editor uploads, parsed against an
 * allowlist and written out again from what was understood. Nothing the parser didn't model
 * reaches the stored file, so a script, an external fetch or a style sheet can't ride along in
 * an encoding the check missed. Shapes, paint and gradients stay; everything that runs, links,
 * embeds or styles by selector is refused, and editor metadata is dropped.
 */

import { INTEGRATION_MARK_MAX_BYTES } from '@relay/contract';

export const MARK_MAX_BYTES = INTEGRATION_MARK_MAX_BYTES;
const MAX_DEPTH = 32;
const MAX_ELEMENTS = 2000;
const SVG_NS = 'http://www.w3.org/2000/svg';

const ELEMENTS = new Set([
  'svg',
  'g',
  'path',
  'rect',
  'circle',
  'ellipse',
  'line',
  'polyline',
  'polygon',
  'defs',
  'linearGradient',
  'radialGradient',
  'stop',
  'clipPath',
  'mask',
]);

/** Editor and document metadata: dropped with everything inside it. */
const DROPPED = new Set(['title', 'desc', 'metadata']);

/** Geometry, paint and structure attributes; anything else unprefixed is dropped. */
const ATTRIBUTES = new Set([
  'id',
  'd',
  'x',
  'y',
  'x1',
  'y1',
  'x2',
  'y2',
  'cx',
  'cy',
  'r',
  'rx',
  'ry',
  'fx',
  'fy',
  'fr',
  'width',
  'height',
  'points',
  'viewBox',
  'preserveAspectRatio',
  'transform',
  'offset',
  'gradientUnits',
  'gradientTransform',
  'spreadMethod',
  'clipPathUnits',
  'maskUnits',
  'maskContentUnits',
  ...presentation(),
]);

/** Presentation attributes, which a `style` declaration may also set. */
function presentation(): string[] {
  return [
    'fill',
    'fill-rule',
    'fill-opacity',
    'stroke',
    'stroke-width',
    'stroke-linecap',
    'stroke-linejoin',
    'stroke-miterlimit',
    'stroke-dasharray',
    'stroke-dashoffset',
    'stroke-opacity',
    'opacity',
    'clip-path',
    'clip-rule',
    'mask',
    'stop-color',
    'stop-opacity',
    'color',
    'display',
    'visibility',
  ];
}
const PRESENTATION = new Set(presentation());

/** Attributes refused outright: they run code or reach outside the file. */
const REFUSED_ATTRIBUTE = /^(?:on|href$|xlink:href$|xml:base$)/i;

export type MarkResult =
  { readonly ok: true; readonly svg: string } | { readonly ok: false; readonly problem: string };

interface Element {
  readonly name: string;
  readonly attributes: ReadonlyArray<readonly [string, string]>;
  readonly children: Element[];
}

class Refused extends Error {}

const refuse = (problem: string): never => {
  throw new Refused(problem);
};

const NAME = /^[A-Za-z_][A-Za-z0-9_.:-]*$/;
const PREDEFINED: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

/** Decodes the five predefined entities and numeric references; any other entity is refused. */
function decode(text: string): string {
  return text.replace(/&([^;\s&]{0,32});?/g, (whole, ref: string) => {
    if (!whole.endsWith(';')) return refuse('a bare & (write &amp;)');
    const named = PREDEFINED[ref];
    if (named !== undefined) return named;
    const hex = /^#x([0-9A-Fa-f]{1,6})$/.exec(ref);
    const dec = /^#([0-9]{1,7})$/.exec(ref);
    const code =
      hex?.[1] !== undefined ? parseInt(hex[1], 16) : dec?.[1] !== undefined ? +dec[1] : NaN;
    if (
      !Number.isInteger(code) ||
      (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) ||
      code > 0x10ffff ||
      (code >= 0xd800 && code <= 0xdfff)
    )
      return refuse(`the entity &${ref};`);
    return String.fromCodePoint(code);
  });
}

const escapeAttr = (value: string): string =>
  value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    // Written raw, a reader would normalise these to spaces; as references they round-trip.
    .replace(/\t/g, '&#9;')
    .replace(/\n/g, '&#10;')
    .replace(/\r/g, '&#13;');

/**
 * CSS functions a value may call: colours, transforms and `url(#id)`. Anything else, such as
 * `image-set()` or `src()` in `mask`, could load an image from elsewhere.
 */
const FUNCTIONS = new Set([
  'url',
  'rgb',
  'rgba',
  'hsl',
  'hsla',
  'matrix',
  'translate',
  'scale',
  'rotate',
  'skewx',
  'skewy',
]);

/** A value may point only inside the file: `url(#id)`; never a scheme, a path or an escape. */
function checkValue(name: string, value: string): string {
  const v = value.trim();
  if (/[\\<>]/.test(v)) refuse(`the ${name} value holds \\, < or >`);
  // eslint-disable-next-line no-control-regex -- control characters are what this refuses
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(v)) refuse(`a control character in ${name}`);
  // With the u flag a surrogate pair is one code point, so only a lone half matches.
  if (/[\uD800-\uDFFF]/u.test(v)) refuse(`an unpaired surrogate in ${name}`);
  // An id is a name, never read as CSS, so `logo(1)` there is just text.
  const calls = name === 'id' ? [] : v.matchAll(/([A-Za-z_-][A-Za-z0-9_-]*)\s*\(/g);
  for (const call of calls) {
    const fn = (call[1] ?? '').toLowerCase();
    if (!FUNCTIONS.has(fn)) refuse(`the ${fn}() function in ${name}`);
  }
  const lower = v.toLowerCase();
  if (/(?:javascript|vbscript|data)\s*:/.test(lower) || lower.includes('expression('))
    refuse(`the ${name} value`);
  const urls = lower.match(/url\s*\(/g)?.length ?? 0;
  if (urls > 0) {
    const local = v.match(/url\(\s*#[A-Za-z0-9_.-]{1,128}\s*\)/g)?.length ?? 0;
    if (local !== urls) refuse(`a url() in ${name} that isn't url(#id)`);
  }
  return v;
}

/** A `style` attribute's declarations, kept only where they are presentation attributes. */
function fromStyle(style: string): Array<[string, string]> {
  const kept: Array<[string, string]> = [];
  for (const declaration of style.split(';')) {
    if (declaration.trim() === '') continue;
    const colon = declaration.indexOf(':');
    if (colon < 0) refuse('a style declaration without a colon');
    const prop = declaration.slice(0, colon).trim().toLowerCase();
    const value = declaration.slice(colon + 1).replace(/!important\s*$/i, '');
    if (/[@{}]/.test(value) || /[@{}]/.test(prop)) refuse('a style rule');
    if (PRESENTATION.has(prop)) kept.push([prop, checkValue(prop, value)]);
  }
  return kept;
}

function attributesOf(raw: string, element: string): Array<readonly [string, string]> {
  const out = new Map<string, string>();
  // A style declaration beats a presentation attribute in the browser, wherever it is written.
  const styled = new Map<string, string>();
  let i = 0;
  while (i < raw.length) {
    while (i < raw.length && /\s/.test(raw[i] ?? '')) i += 1;
    if (i >= raw.length) break;
    const start = i;
    while (i < raw.length && !/[\s=]/.test(raw[i] ?? '')) i += 1;
    const name = raw.slice(start, i);
    if (!NAME.test(name)) refuse(`an attribute on <${element}> that isn't name="value"`);
    while (i < raw.length && /\s/.test(raw[i] ?? '')) i += 1;
    if (raw[i] !== '=') refuse(`the attribute ${name} on <${element}> without a value`);
    i += 1;
    while (i < raw.length && /\s/.test(raw[i] ?? '')) i += 1;
    const quote = raw[i];
    if (quote !== '"' && quote !== "'") refuse(`the attribute ${name} without quotes`);
    const end = raw.indexOf(quote ?? '"', i + 1);
    if (end < 0) refuse(`the attribute ${name} without a closing quote`);
    const value = decode(raw.slice(i + 1, end));
    i = end + 1;
    if (REFUSED_ATTRIBUTE.test(name)) refuse(`the ${name} attribute on <${element}>`);
    if (name === 'xmlns') {
      if (value !== SVG_NS) refuse(`the namespace ${value}`);
      continue;
    }
    if (name === 'style') {
      for (const [prop, v] of fromStyle(value)) styled.set(prop, v);
      continue;
    }
    // Namespaced attributes (xmlns:*, inkscape:*, sodipodi:*, xml:space) are editor data.
    if (name.includes(':')) continue;
    if (!ATTRIBUTES.has(name)) continue;
    out.set(name, checkValue(name, value));
  }
  for (const [prop, v] of styled) out.set(prop, v);
  return [...out];
}

/** Parses the document into elements, refusing anything outside the allowlist's grammar. */
function parse(source: string): Element {
  let i = 0;
  let count = 0;
  const stack: Element[] = [];
  let root: Element | null = null;
  // The open tags inside a dropped element: its whole subtree is skipped, but still well formed.
  const dropped: string[] = [];
  const skipSpace = (): void => {
    while (i < source.length && /\s/.test(source[i] ?? '')) i += 1;
  };
  if (source.startsWith('﻿')) i = 1;
  skipSpace();
  if (/^<\?xml\s/.test(source.slice(i, i + 6))) {
    const end = source.indexOf('?>', i);
    if (end < 0) refuse('an unclosed XML declaration');
    if (/encoding\s*=\s*["'](?!utf-8["'])/i.test(source.slice(i, end)))
      refuse('an encoding other than UTF-8');
    i = end + 2;
  }
  while (i < source.length) {
    const lt = source.indexOf('<', i);
    const text = source.slice(i, lt < 0 ? source.length : lt);
    if (text.trim() !== '' && dropped.length === 0) {
      // Text outside dropped metadata has nowhere to go: no text element is allowed.
      if (stack.length === 0) refuse('text outside the <svg> element');
      decode(text);
    }
    if (lt < 0) break;
    i = lt;
    if (source.startsWith('<!--', i)) {
      const end = source.indexOf('-->', i + 4);
      if (end < 0) refuse('an unclosed comment');
      i = end + 3;
      continue;
    }
    if (source.startsWith('<!', i)) refuse('a DOCTYPE, entity declaration or CDATA section');
    if (source.startsWith('<?', i)) refuse('a processing instruction');
    const close = source.startsWith('</', i);
    const end = source.indexOf('>', i);
    if (end < 0) refuse('an unclosed tag');
    const inner = source.slice(i + (close ? 2 : 1), end);
    i = end + 1;
    const selfClosing = !close && inner.endsWith('/');
    const body = selfClosing ? inner.slice(0, -1) : inner;
    const nameEnd = body.search(/[\s]|$/);
    const name = body.slice(0, nameEnd);
    if (!NAME.test(name)) refuse("a tag that isn't <name ...>");
    if (close) {
      if (body.slice(nameEnd).trim() !== '') refuse(`a closing tag </${name}> with attributes`);
      if (dropped.length > 0) {
        if (dropped.pop() !== name) refuse(`</${name}> inside dropped metadata`);
        continue;
      }
      const open = stack.pop();
      if (open?.name !== name) refuse(`</${name}> closing <${open?.name ?? 'nothing'}>`);
      continue;
    }
    if (dropped.length > 0) {
      if (!selfClosing) dropped.push(name);
      continue;
    }
    if (stack.length === 0 && root !== null) refuse('content after the <svg> element');
    if (DROPPED.has(name) || name.includes(':')) {
      if (stack.length === 0) refuse(`<${name}> as the root`);
      if (!selfClosing) dropped.push(name);
      continue;
    }
    if (!ELEMENTS.has(name)) refuse(`the <${name}> element`);
    if (stack.length === 0 && name !== 'svg') refuse('a root other than <svg>');
    if (stack.length > 0 && name === 'svg') refuse('an <svg> inside the mark');
    count += 1;
    if (count > MAX_ELEMENTS) refuse(`more than ${String(MAX_ELEMENTS)} elements`);
    if (stack.length >= MAX_DEPTH) refuse(`nesting deeper than ${String(MAX_DEPTH)}`);
    const element: Element = {
      name,
      attributes: attributesOf(body.slice(nameEnd), name),
      children: [],
    };
    const parent = stack.at(-1);
    if (parent === undefined) root = element;
    else parent.children.push(element);
    if (!selfClosing) stack.push(element);
  }
  if (dropped.length > 0 || stack.length > 0)
    refuse(`an unclosed <${stack.at(-1)?.name ?? 'element'}>`);
  return root ?? refuse('no <svg> element');
}

function write(element: Element, out: string[]): void {
  const attrs = element.attributes.map(([n, v]) => ` ${n}="${escapeAttr(v)}"`).join('');
  const ns = element.name === 'svg' ? ` xmlns="${SVG_NS}"` : '';
  if (element.children.length === 0) {
    out.push(`<${element.name}${ns}${attrs}/>`);
    return;
  }
  out.push(`<${element.name}${ns}${attrs}>`);
  for (const child of element.children) write(child, out);
  out.push(`</${element.name}>`);
}

/**
 * The mark as Relay stores and serves it, or the first thing that kept it out. The root needs a
 * `viewBox`, or a `width` and `height`, so an `<img>` can size it.
 */
export function sanitiseMark(source: string): MarkResult {
  if (Buffer.byteLength(source, 'utf8') > MARK_MAX_BYTES)
    return { ok: false, problem: `the file is over ${String(MARK_MAX_BYTES / 1024)} KiB` };
  try {
    const root = parse(source);
    const has = (n: string): boolean => root.attributes.some(([name]) => name === n);
    if (!has('viewBox') && !(has('width') && has('height')))
      return { ok: false, problem: 'the <svg> needs a viewBox, or a width and a height' };
    if (!root.children.some((c) => c.name !== 'defs'))
      return { ok: false, problem: 'the <svg> draws nothing' };
    const out: string[] = [];
    write(root, out);
    const svg = out.join('');
    // Escaping can grow a file that fit, and the table refuses anything past the cap.
    if (Buffer.byteLength(svg, 'utf8') > MARK_MAX_BYTES)
      return {
        ok: false,
        problem: `the file is over ${String(MARK_MAX_BYTES / 1024)} KiB once written out`,
      };
    return { ok: true, svg };
  } catch (error) {
    if (error instanceof Refused) return { ok: false, problem: error.message };
    throw error;
  }
}
