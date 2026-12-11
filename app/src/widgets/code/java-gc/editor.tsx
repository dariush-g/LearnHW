import { forwardRef, useImperativeHandle, useRef, type CSSProperties, type KeyboardEvent } from 'react'

/* ============================================================
 * The code panel for the Java Garbage Collector Visualizer: line numbers, the sliding current-line
 * bar, and an editable textarea laid exactly over the text.
 *
 * The textarea's own text is transparent; what shows is the <pre>
 * underneath, so line highlights and error marks sit behind the caret
 * the way they would in a real editor. Both use the same font, size,
 * line height and left inset, so every character lines up.
 * ============================================================ */

export type MarkerKind = 'next' | 'return' | 'exception'

export interface CodeEditorProps {
  value: string
  onChange: (value: string) => void
  /** Ctrl/Cmd+Enter. */
  onRun: () => void
  readOnly?: boolean
  /** The line about to run, and how to color it. Null hides the bar. */
  marker: { line: number; kind: MarkerKind } | null
  ranLine: number | null
  errorLines: Set<number>
}

export interface CodeEditorHandle {
  /** Put the caret at the start of a line (1-based) and focus the editor. */
  goToLine: (line: number, column?: number) => void
}

const INDENT = '    '

export const CodeEditor = forwardRef<CodeEditorHandle, CodeEditorProps>(function CodeEditor(
  { value, onChange, onRun, readOnly, marker, ranLine, errorLines },
  ref,
) {
  const area = useRef<HTMLTextAreaElement>(null)

  useImperativeHandle(ref, () => ({
    goToLine(line, column = 1) {
      const el = area.current
      if (!el) return
      const starts = value.split('\n').slice(0, Math.max(0, line - 1)).reduce((n, l) => n + l.length + 1, 0)
      const at = Math.min(value.length, starts + Math.max(0, column - 1))
      el.focus()
      el.setSelectionRange(at, at)
    },
  }), [value])

  const lines = value.split('\n')
  const endsWithNewline = value.endsWith('\n')
  const widest = lines.reduce((n, l) => Math.max(n, l.length), 0)

  const lineClass = (n: number) => {
    let cls = 'jg-line'
    if (errorLines.has(n)) cls += ' jg-line--error'
    else if (marker?.line === n) cls += ' jg-line--here'
    else if (ranLine === n) cls += ' jg-line--ran'
    return cls
  }

  /** Insert text at the selection, keeping the browser's undo history. */
  const insert = (text: string) => {
    const el = area.current
    if (!el) return
    el.focus()
    if (!document.execCommand('insertText', false, text)) {
      el.setRangeText(text, el.selectionStart, el.selectionEnd, 'end')
      onChange(el.value)
    }
  }

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    const el = e.currentTarget
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault()
      onRun()
      return
    }
    if (readOnly) return
    if (e.key === 'Escape') {
      el.blur()
      return
    }
    if (e.key === 'Tab' && !e.shiftKey && el.selectionStart === el.selectionEnd) {
      // Tab indents; Escape then Tab leaves the editor.
      e.preventDefault()
      insert(INDENT)
      return
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.altKey) {
      // Keep the indent of the line, one more level after an opening brace.
      e.preventDefault()
      const before = el.value.slice(0, el.selectionStart)
      const current = before.slice(before.lastIndexOf('\n') + 1)
      const indent = current.match(/^\s*/)![0]
      insert('\n' + indent + (/[{([]\s*$/.test(current) ? INDENT : ''))
      return
    }
    if (e.key === '}' && el.selectionStart === el.selectionEnd) {
      // A closing brace on an otherwise blank line steps back one level.
      const before = el.value.slice(0, el.selectionStart)
      const current = before.slice(before.lastIndexOf('\n') + 1)
      if (current.length >= INDENT.length && /^\s+$/.test(current)) {
        e.preventDefault()
        el.setSelectionRange(el.selectionStart - INDENT.length, el.selectionStart)
        insert('}')
      }
    }
  }

  return (
    <div className="jg-editor" style={{ '--jg-cols': widest + 2 } as CSSProperties}>
      <pre className="jg-code" aria-hidden="true">
        {marker && (
          <div className={`jg-marker jg-marker--${marker.kind}`} style={{ '--jg-at': marker.line - 1 } as CSSProperties} />
        )}
        {lines.map((text, i) => (
          <div key={i} className={lineClass(i + 1)}>
            <span className="jg-line__no">{endsWithNewline && i === lines.length - 1 ? '' : i + 1}</span>
            <span className="jg-line__text">{text || ' '}</span>
          </div>
        ))}
      </pre>
      <textarea
        ref={area}
        className="jg-editor__input"
        value={value}
        onChange={e => onChange(e.target.value)}
        onKeyDown={onKeyDown}
        readOnly={readOnly}
        aria-label="Java source code. Tab indents, Escape leaves the editor, Control or Command plus Enter runs."
        spellCheck={false}
        autoCapitalize="off"
        autoComplete="off"
        autoCorrect="off"
        wrap="off"
      />
    </div>
  )
})
