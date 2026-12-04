import { useEffect, useMemo, useState } from 'react'
import { WidgetShell } from '../../../components/widget'
import { Stage } from './stage'
import {
  EXAMPLES,
  caption,
  loadTrace,
  newObjects,
  objectLabels,
  previousLine,
  type ObjectId,
  type Trace,
} from './model'
import './java-memory.css'

/* ============================================================
 * Java Memory: Stack and Heap
 * Step through a real Java program and watch memory fill up: each local
 * variable lands in its method's box on the stack, and every object lands
 * on the heap with arrows from whatever refers to it.
 *
 * The steps were recorded from a real JVM (tracer/), so what is shown is
 * what Java actually did, simplified to the big picture: an ArrayList
 * holds references to its elements, without its hidden array.
 *
 * model.ts loads traces and works out labels and captions; stage.tsx is
 * the picture. The page chrome is shared with the explorer family (the
 * .fs-* rules in secondary.css); java-memory.css has the rest.
 * ============================================================ */

type Speed = 'slow' | 'normal' | 'fast'

const STEP_MS: Record<Speed, number> = { slow: 1600, normal: 900, fast: 400 }
const SPEEDS: { id: Speed; label: string }[] = [
  { id: 'slow', label: 'Slow' },
  { id: 'normal', label: 'Normal' },
  { id: 'fast', label: 'Fast' },
]

export default function JavaMemoryExplorer() {
  const [example, setExample] = useState(EXAMPLES[0])
  const [trace, setTrace] = useState<Trace | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [index, setIndex] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [speed, setSpeed] = useState<Speed>('normal')
  const [hovered, setHovered] = useState<ObjectId | null>(null)

  useEffect(() => {
    const prev = document.title
    document.title = 'Java Memory: Stack and Heap · Class Resources'
    return () => { document.title = prev }
  }, [])

  useEffect(() => {
    let live = true
    setTrace(null)
    setError(null)
    setIndex(0)
    setPlaying(false)
    loadTrace(example).then(t => live && setTrace(t), e => live && setError(String(e.message ?? e)))
    return () => { live = false }
  }, [example])

  const last = trace ? trace.steps.length - 1 : 0
  const labels = useMemo(() => (trace ? objectLabels(trace) : new Map<ObjectId, string>()), [trace])
  const fresh = useMemo(() => (trace ? newObjects(trace, index) : new Set<ObjectId>()), [trace, index])
  const step = trace?.steps[index]
  const ran = trace ? previousLine(trace, index) : null

  const stepTo = (i: number) => {
    setPlaying(false)
    setIndex(Math.max(0, Math.min(last, i)))
  }

  const togglePlay = () => {
    if (!playing && index >= last) setIndex(0)
    setPlaying(p => !p)
  }

  useEffect(() => {
    if (!playing) return
    if (index >= last) { setPlaying(false); return }
    const timer = setTimeout(() => setIndex(i => i + 1), STEP_MS[speed])
    return () => clearTimeout(timer)
  }, [playing, index, last, speed])

  // Arrow keys step, unless the reader is typing or using a control.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement
      if (el.closest('input, select, textarea, button, [role="slider"]')) return
      if (e.key === 'ArrowRight') { e.preventDefault(); stepTo(index + 1) }
      if (e.key === 'ArrowLeft') { e.preventDefault(); stepTo(index - 1) }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  const lines = trace?.source.replace(/\n$/, '').split('\n') ?? []
  const lineClass = (n: number) => {
    if (!step) return 'jm-line'
    if (step.line === n) return `jm-line jm-line--${step.event === 'line' ? 'next' : step.event}`
    if (ran === n) return 'jm-line jm-line--ran'
    return 'jm-line'
  }

  return (
    <main className="page fs-page jm-page">
      <div className="container container--wide">

        <section className="fs-hero">
          <div className="eyebrow">Computer Science Explorer · Memory</div>
          <h1 className="h2 fs-hero__title">Java Memory: Stack and Heap</h1>
          <p className="lead fs-hero__lead">
            Step through a real Java program one line at a time. Variables land on the stack; objects land on the heap,
            and the stack holds arrows to them.
          </p>
        </section>

        <WidgetShell
          className="fs-shell"
          controls={
            <section className="fs-term jm-term" aria-label="Program">
              <div className="fs-term__bar">
                <span className="fs-term__dots" aria-hidden="true"><i /><i /><i /></span>
                <span className="fs-term__title">{example}.java</span>
                {EXAMPLES.length > 1 && (
                  <select className="jm-pick" value={example} onChange={e => setExample(e.target.value)} aria-label="Example">
                    {EXAMPLES.map(name => <option key={name} value={name}>{name}</option>)}
                  </select>
                )}
              </div>

              <pre className="jm-code" aria-label="Source code">
                {lines.map((text, i) => (
                  <div key={i} className={lineClass(i + 1)}>
                    <span className="jm-line__no">{i + 1}</span>
                    <span className="jm-line__text">{text || ' '}</span>
                  </div>
                ))}
              </pre>

              <div className="jm-out">
                <div className="jm-out__title">Output</div>
                <pre className="jm-out__text">
                  {step?.stdout || <span className="jm-out__empty">Nothing printed yet.</span>}
                  {trace?.stderr && index === last && <span className="jm-out__err">{trace.stderr}</span>}
                </pre>
              </div>
            </section>
          }
        >
          <div className="fs-main">
            <figure className="fs-stage jm-figure">
              {error && <p className="jm-error">Couldn't load this example: {error}</p>}
              {step && <Stage step={step} labels={labels} fresh={fresh} hovered={hovered} onHover={setHovered} />}
              {!step && !error && <p className="jm-loading">Loading…</p>}
              <figcaption className="fs-caption" aria-live="polite">
                <p className="fs-caption__say">{step ? caption(step, labels) : ' '}</p>
              </figcaption>
              <ul className="fs-legend" aria-label="Color key">
                <li><span className="jm-swatch jm-swatch--next" aria-hidden="true" />Line that runs next</li>
                <li><span className="jm-swatch jm-swatch--ran" aria-hidden="true" />Line that just ran</li>
                <li><span className="jm-swatch jm-swatch--new" aria-hidden="true" />New on the heap</li>
                <li><span className="jm-swatch jm-swatch--ref" aria-hidden="true" />Point at an arrow to find its object</li>
              </ul>
            </figure>

            <div className="panel fs-steps">
              <button type="button" className="btn btn--outline btn--sm" onClick={() => stepTo(0)} disabled={!trace || index === 0}>Start</button>
              <button type="button" className="btn btn--outline btn--sm" onClick={() => stepTo(index - 1)} disabled={!trace || index === 0}>Back</button>
              <span className="fs-steps__count">{trace ? `Step ${index + 1} of ${last + 1}` : 'Loading'}</span>
              <button type="button" className="btn btn--outline btn--sm" onClick={() => stepTo(index + 1)} disabled={!trace || index === last}>Next</button>
              <button type="button" className="btn btn--sm" onClick={togglePlay} disabled={!trace}>{playing ? 'Pause' : 'Play'}</button>
              <span className="fs-steps__spacer" />
              <span className="fs-steps__label" id="jm-speed-label">Speed</span>
              <div className="segment-group" role="group" aria-labelledby="jm-speed-label">
                {SPEEDS.map(option => (
                  <button
                    key={option.id}
                    type="button"
                    className={`segment${speed === option.id ? ' active' : ''}`}
                    aria-pressed={speed === option.id}
                    onClick={() => setSpeed(option.id)}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </WidgetShell>
      </div>
    </main>
  )
}
