// The policy a prototype page is held under: no script, no network, inline styles and data images.
export const PROTOTYPE_POLICY = "default-src 'none'; style-src 'unsafe-inline'; img-src data:"

/** The `srcdoc` of a prototype's frame: the policy meta first, then the page as it was saved. */
export function prototypeDocument(html: string): string {
  return `<meta http-equiv="Content-Security-Policy" content="${PROTOTYPE_POLICY}">${html}`
}
