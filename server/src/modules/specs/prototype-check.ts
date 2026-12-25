// The pure check of a prototype page: a static page with inline CSS and data images only. It
// imports nothing from db/. A page that passes is still framed in a sandbox and held under a
// Content-Security-Policy by the viewer; this is the first of the three checks.

export type PrototypeCheck = { ok: true } | { ok: false; reason: string }

export const PROTOTYPE_MAX_CHARACTERS = 60_000

const REFUSED_ELEMENTS = new Set(['script', 'iframe', 'object', 'embed', 'link', 'base', 'meta'])
const URL_ATTRIBUTES = new Set(['src', 'href', 'xlink:href', 'poster'])
const NAMED_ENTITIES: Record<string, string> = {
  colon: ':',
  tab: '\t',
  newline: '\n',
  lpar: '(',
  rpar: ')',
  sol: '/',
  amp: '&',
}

/** The text of an attribute value as a browser reads it, so an entity cannot hide a scheme. */
function decode(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);?/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&([a-z]+);/gi, (whole, name: string) => NAMED_ENTITIES[name.toLowerCase()] ?? whole)
}

/** A URL a page may hold: a #fragment or a data:image/ one. */
function allowedUrl(url: string): boolean {
  const bare = url.replace(/[\u0000-\u0020]/g, '')
  return bare.startsWith('#') || /^data:image\//i.test(bare)
}

function refuse(reason: string): PrototypeCheck {
  return { ok: false, reason }
}

function checkCss(css: string): PrototypeCheck | null {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '')
  if (/@import/i.test(text)) return refuse('CSS holds an @import')
  for (const match of text.matchAll(/url\(\s*(["']?)(.*?)\1\s*\)/gi)) {
    const url = decode(match[2] ?? '')
    if (!allowedUrl(url)) return refuse(`CSS loads url(${url}), which is not a data:image/ URL`)
  }
  return null
}

const TAG = /<([a-zA-Z][^\s/>]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g
const ATTRIBUTE = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g

export function checkPrototype(html: string): PrototypeCheck {
  for (const tag of html.matchAll(TAG)) {
    const name = (tag[1] ?? '').toLowerCase()
    if (REFUSED_ELEMENTS.has(name)) return refuse(`the element <${name}> is not allowed`)
    for (const attribute of (tag[2] ?? '').matchAll(ATTRIBUTE)) {
      const attr = (attribute[1] ?? '').toLowerCase()
      const value = decode(attribute[2] ?? attribute[3] ?? attribute[4] ?? '')
      if (/^on/.test(attr)) return refuse(`the event attribute ${attr} is not allowed`)
      if (attr === 'action' || attr === 'formaction')
        return refuse(`the attribute ${attr} is not allowed`)
      if (/j\s*a\s*v\s*a\s*s\s*c\s*r\s*i\s*p\s*t\s*:/i.test(value.replace(/[\u0000-\u0020]/g, '')))
        return refuse(`javascript: in the attribute ${attr} is not allowed`)
      if (URL_ATTRIBUTES.has(attr) && !allowedUrl(value))
        return refuse(`${attr}="${value}" is not a #fragment or a data:image/ URL`)
      if (attr === 'srcset') {
        for (const candidate of value.split(',')) {
          const url = candidate.trim().split(/\s+/)[0] ?? ''
          if (url !== '' && !allowedUrl(url))
            return refuse(`srcset holds ${url}, which is not a data:image/ URL`)
        }
      }
      if (attr === 'style') {
        const found = checkCss(value)
        if (found !== null) return found
      }
    }
  }
  for (const style of html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi)) {
    const found = checkCss(style[1] ?? '')
    if (found !== null) return found
  }
  return { ok: true }
}
