import { describe, expect, it } from 'vitest'
import { PROTOTYPE_POLICY, prototypeDocument } from '../../src/card/prototypeDocument'

const META =
  '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:">'

const PAGES = [
  { name: 'a plain page', html: '<main><h1>Hi</h1></main>' },
  { name: 'a page with head and body text', html: '<html><head></head><body>text</body></html>' },
  {
    name: 'a page holding </head> and <body> as text',
    html: '<p>&lt;/head&gt; </head> <body></p>',
  },
  { name: 'an empty page', html: '' },
]

describe('prototypeDocument', () => {
  it('names the policy of the viewer', () => {
    expect(PROTOTYPE_POLICY).toBe("default-src 'none'; style-src 'unsafe-inline'; img-src data:")
  })

  it.each(PAGES)('puts the policy meta before $name, unchanged', ({ html }) => {
    const document = prototypeDocument(html)
    expect(document.startsWith(META)).toBe(true)
    expect(document.slice(META.length)).toBe(html)
  })
})
