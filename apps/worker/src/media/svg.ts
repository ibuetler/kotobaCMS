import { DOMParser, XMLSerializer, type Element, type Node } from '@xmldom/xmldom';

const SVG_NS = 'http://www.w3.org/2000/svg';
const XLINK_NS = 'http://www.w3.org/1999/xlink';

/** Elements kept (MED-1). Everything else is removed with its content. */
const ALLOWED = new Set(
  [
    'svg',
    'g',
    'defs',
    'symbol',
    'use',
    'title',
    'desc',
    'metadata',
    'style',
    'switch',
    'path',
    'rect',
    'circle',
    'ellipse',
    'line',
    'polyline',
    'polygon',
    'text',
    'tspan',
    'textPath',
    'linearGradient',
    'radialGradient',
    'stop',
    'pattern',
    'clipPath',
    'mask',
    'marker',
    'filter',
    'feBlend',
    'feColorMatrix',
    'feComponentTransfer',
    'feComposite',
    'feConvolveMatrix',
    'feDiffuseLighting',
    'feDisplacementMap',
    'feDistantLight',
    'feDropShadow',
    'feFlood',
    'feFuncA',
    'feFuncB',
    'feFuncG',
    'feFuncR',
    'feGaussianBlur',
    'feMerge',
    'feMergeNode',
    'feMorphology',
    'feOffset',
    'fePointLight',
    'feSpecularLighting',
    'feSpotLight',
    'feTile',
    'feTurbulence',
  ].map((n) => n.toLowerCase()),
);
/** Links are flattened to groups: an image must not navigate anywhere. */
const UNWRAP = new Set(['a']);
/** Metadata blocks may contain anything (RDF, editor data): dropped. */
const DROP_CONTENT = new Set(['metadata']);

export class SvgError extends Error {
  override name = 'SvgError';
}

/** Neutralizes external references and legacy script vectors inside CSS. */
export function sanitizeCss(css: string): string {
  return css
    .replace(/@import[^;]*;?/gi, '')
    .replace(/url\(\s*(['"]?)(.*?)\1\s*\)/gi, (m, _q: string, target: string) =>
      target.trim().startsWith('#') ? m : 'none',
    )
    .replace(/expression\s*\(/gi, '(')
    .replace(/javascript\s*:/gi, '')
    .replace(/-moz-binding/gi, '');
}

function cleanAttributes(el: Element) {
  for (const attr of Array.from(el.attributes)) {
    const name = attr.name.toLowerCase();
    const value = attr.value;
    const local = (attr.localName ?? name).toLowerCase();
    let keep = true;
    if (name.startsWith('on')) keep = false;
    else if (local === 'href') {
      keep =
        (attr.namespaceURI === XLINK_NS || attr.namespaceURI === null || name === 'href') &&
        value.trim().startsWith('#');
    } else if (name.includes(':') && !name.startsWith('xmlns') && name !== 'xml:space')
      keep = false;
    else if (/javascript\s*:|data\s*:|vbscript\s*:/i.test(value)) keep = false;
    else if (name === 'style') el.setAttribute('style', sanitizeCss(value));
    else if (/url\(/i.test(value)) el.setAttribute(attr.name, sanitizeCss(value));
    if (!keep) el.removeAttributeNode(attr);
  }
}

function walk(node: Node) {
  for (const child of Array.from(node.childNodes)) {
    // Processing instructions, comments, CDATA outside <style>, DTD bits: dropped.
    if (child.nodeType === 7 || child.nodeType === 8 || child.nodeType === 10) {
      node.removeChild(child);
      continue;
    }
    if (child.nodeType !== 1) continue;
    const el = child as Element;
    const name = (el.localName ?? el.nodeName).toLowerCase();
    if (el.namespaceURI !== SVG_NS) {
      node.removeChild(el);
      continue;
    }
    if (UNWRAP.has(name)) {
      const doc = el.ownerDocument!;
      const g = doc.createElementNS(SVG_NS, 'g');
      while (el.firstChild) g.appendChild(el.firstChild);
      node.replaceChild(g, el);
      walk(g);
      continue;
    }
    if (!ALLOWED.has(name) || DROP_CONTENT.has(name)) {
      node.removeChild(el);
      continue;
    }
    cleanAttributes(el);
    if (name === 'style') {
      const css = sanitizeCss(el.textContent ?? '');
      while (el.firstChild) el.removeChild(el.firstChild);
      el.appendChild(el.ownerDocument!.createTextNode(css));
      continue;
    }
    walk(el);
  }
}

function length(v: string | null): number | null {
  if (!v) return null;
  const m = /^\s*([\d.]+)\s*(px)?\s*$/.exec(v);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

/**
 * Returns a sanitized SVG (no scripts, event handlers, external references,
 * foreign content or DTD) and its intrinsic size. Throws SvgError when the file
 * is not a well-formed SVG.
 */
export function sanitizeSvg(input: string): { svg: string; width: number; height: number } {
  const text = input.replace(/^\uFEFF/, '');
  if (/<!DOCTYPE|<!ENTITY/i.test(text))
    throw new SvgError('SVG files with a DOCTYPE are not supported');
  const errors: string[] = [];
  let doc;
  try {
    doc = new DOMParser({
      onError: (level, msg) => {
        if (level !== 'warning') errors.push(msg);
      },
    }).parseFromString(text, 'image/svg+xml');
  } catch {
    throw new SvgError('not a valid SVG file');
  }
  const root = doc.documentElement;
  if (errors.length || !root || root.localName !== 'svg' || root.namespaceURI !== SVG_NS)
    throw new SvgError('not a valid SVG file');
  cleanAttributes(root);
  walk(root);
  // Drop everything outside the root element (comments, PIs).
  for (const child of Array.from(doc.childNodes)) if (child !== root) doc.removeChild(child);

  let width = length(root.getAttribute('width'));
  let height = length(root.getAttribute('height'));
  const vb = (root.getAttribute('viewBox') ?? '')
    .trim()
    .split(/[\s,]+/)
    .map(Number);
  if ((!width || !height) && vb.length === 4 && vb[2]! > 0 && vb[3]! > 0) {
    const ratio = vb[3]! / vb[2]!;
    if (width) height = Math.round(width * ratio);
    else if (height) width = Math.round(height / ratio);
    else {
      width = Math.round(vb[2]!);
      height = Math.round(vb[3]!);
    }
  }
  return {
    svg: new XMLSerializer().serializeToString(doc),
    width: width ?? 512,
    height: height ?? 512,
  };
}
