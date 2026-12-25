import { describe, expect, it } from 'vitest'
import { checkPrototype } from '../../src/modules/specs/prototype-check.js'

interface Row {
  name: string
  html: string
  /** A fragment the refusal's reason must contain; null when the page passes. */
  refused: string | null
}

const ROWS: Row[] = [
  { name: 'a clean page', html: '<main><h1>Hi</h1><p>Text</p></main>', refused: null },
  { name: 'an inline style element', html: '<style>p{color:red}</style><p>x</p>', refused: null },
  {
    name: 'a data:image/png image',
    html: '<img alt="" src="data:image/png;base64,AAAA">',
    refused: null,
  },
  { name: 'a #fragment link', html: '<a href="#top">top</a>', refused: null },
  {
    name: 'a css data url',
    html: '<style>a{background:url(data:image/png;base64,AA)}</style>',
    refused: null,
  },
  { name: 'a script element', html: '<p>x</p><script>alert(1)</script>', refused: '<script>' },
  { name: 'an iframe element', html: '<iframe src="#a"></iframe>', refused: '<iframe>' },
  { name: 'an object element', html: '<object data="#a"></object>', refused: '<object>' },
  { name: 'an embed element', html: '<embed src="#a">', refused: '<embed>' },
  { name: 'a link element', html: '<link rel="stylesheet" href="#a">', refused: '<link>' },
  { name: 'a base element', html: '<base href="#a">', refused: '<base>' },
  { name: 'a meta element', html: '<meta http-equiv="refresh" content="0">', refused: '<meta>' },
  { name: 'an onclick attribute', html: '<button onclick="x()">go</button>', refused: 'onclick' },
  {
    name: 'javascript: in href',
    html: '<a href="javascript:alert(1)">x</a>',
    refused: 'javascript:',
  },
  {
    name: 'javascript: hidden by an entity',
    html: '<a href="jav&#x61;script:alert(1)">x</a>',
    refused: 'javascript:',
  },
  { name: 'an action attribute', html: '<form action="#a"></form>', refused: 'action' },
  {
    name: 'a formaction attribute',
    html: '<button formaction="#a">x</button>',
    refused: 'formaction',
  },
  {
    name: 'an https image',
    html: '<img alt="" src="https://x.test/a.png">',
    refused: 'https://x.test/a.png',
  },
  {
    name: 'a //host stylesheet link',
    html: '<a href="//x.test/a.css">x</a>',
    refused: '//x.test/a.css',
  },
  {
    name: 'an https srcset',
    html: '<img alt="" srcset="https://x.test/a.png 2x">',
    refused: 'srcset',
  },
  { name: 'a poster', html: '<video poster="https://x.test/a.png"></video>', refused: 'poster' },
  { name: 'a css @import', html: '<style>@import "a.css";</style>', refused: '@import' },
  {
    name: 'a css url(https://…)',
    html: '<style>p{background:url(https://x.test/a.png)}</style>',
    refused: 'url(',
  },
  {
    name: 'a style attribute url',
    html: '<p style="background:url(//x.test/a.png)">x</p>',
    refused: 'url(',
  },
]

describe('checkPrototype', () => {
  it.each(ROWS)('$name', ({ html, refused }) => {
    const result = checkPrototype(html)
    if (refused === null) expect(result).toEqual({ ok: true })
    else {
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.reason).toContain(refused)
    }
  })
})
