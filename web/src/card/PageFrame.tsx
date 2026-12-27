import { useState } from 'react'
import { Radio, RadioGroup } from '@zellige/react'
import { prototypeDocument } from './prototypeDocument'

const WIDTHS = ['1280', '360'] as const
type Width = (typeof WIDTHS)[number]

/**
 * A saved page in a sandboxed frame, with the width to read it at. The spec gate's prototype and
 * a mockup's variants show their pages through it; the frame's title and the width group's name
 * say which page it is.
 */
export function PageFrame({
  html,
  title,
  widthLabel,
}: {
  html: string
  title: string
  widthLabel: string
}) {
  const [width, setWidth] = useState<Width>('1280')
  return (
    <>
      <RadioGroup
        label={widthLabel}
        value={width}
        onChange={(next: string) => setWidth(next === '360' ? '360' : '1280')}
      >
        <Radio value="1280">1280 px</Radio>
        <Radio value="360">360 px</Radio>
      </RadioGroup>
      {/* The frame scrolls sideways in its own box, so the card keeps its width. */}
      <div style={{ overflowX: 'auto', maxWidth: '100%' }}>
        <iframe
          title={title}
          sandbox=""
          referrerPolicy="no-referrer"
          srcDoc={prototypeDocument(html)}
          // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a frame is always a Tab stop, so the keyboard can scroll a long page
          tabIndex={0}
          style={{
            width: `${width}px`,
            height: '600px',
            border: '1px solid currentColor',
            background: 'white',
            display: 'block',
          }}
        />
      </div>
    </>
  )
}
