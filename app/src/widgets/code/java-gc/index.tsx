import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { WidgetShell } from '../../../components/widget'
import { Stage } from './stage'
import { CodeEditor, type CodeEditorHandle } from './editor'
import { Explainer } from './explainer'
import {
  EXAMPLES,
  TRACE_URL,
  caption,
  changedSlots,
  gcDuration,
  gcView,
  loadTrace,
  newObjects,
  objectLabels,
  previousLine,
  runCode,
  survivors,
  type CompileError,
  type ObjectId,
  type Trace,
} from './model'
import './java-gc.css'

/* ============================================================
 * Java Garbage Collector Visualizer
 * Step through a real Java program and watch what keeps each object
 * alive. The roots (locals on the stack, static fields) sit in a slim
 * column; the heap takes the rest. When no chain of arrows from a root
 * reaches an object any more it turns into garbage, and when the JVM's
 * garbage collector actually runs, the step after plays its mark and sweep.
 *
 * The steps were recorded from a real JVM (tracer/), so what is shown is
 * what Java actually did, simplified to the big picture: an ArrayList
 * holds references to its elements, without its hidden array. Collections
 * are real too: the tracer sees which objects the JVM freed and reads its
 * GC log; nothing about when or what is simulated.
 *
 * Playback is meant to feel continuous: Play moves at once, a thin bar
 * fills toward the next step, the timeline can be dragged, and the code
 * highlight slides from line to line.
 *
 * The code is editable: Run sends it to the trace server (server/),
 * which compiles and traces it on a real JVM the same way, and the
 * picture switches to that trace. Reset brings the example back.
 *
 * model.ts loads and fetches traces and works out labels and captions;
 * stage.tsx is the picture; editor.tsx is the code panel; explainer.tsx is
 * the reading under it, whose Try it programs load into the editor. The page chrome is shared with the explorer family (the
 * .fs-* rules in secondary.css); java-gc.css has the rest.
 * ============================================================ */

type Speed = 'slow' | 'normal' | 'fast'

const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches

const STEP_MS: Record<Speed, number> = { slow: 1600, normal: 900, fast: 400 }
const SPEEDS: { id: Speed; label: string }[] = [
  { id: 'slow', label: 'Slow' },
  { id: 'normal', label: 'Normal' },
  { id: 'fast', label: 'Fast' },
]

export default function JavaGcExplorer() {
  const [example, setExample] = useState(EXAMPLES[0])
  /** The example as recorded, so Reset needs no server. */
  const [exampleTrace, setExampleTrace] = useState<Trace | null>(null)
  /** The trace on screen: the example's, or the last successful run. */
  const [trace, setTrace] = useState<Trace | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [running, setRunning] = useState(false)
  const [runError, setRunError] = useState<string | null>(null)
  /** Compile errors, with the code they were for (marks hide once it is edited). */
  const [compileErrors, setCompileErrors] = useState<{ source: string; errors: CompileError[] } | null>(null)
  const editor = useRef<CodeEditorHandle>(null)
  const program = useRef<HTMLElement>(null)
  const pending = useRef<AbortController | null>(null)
  const [index, setIndex] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [speed, setSpeed] = useState<Speed>('normal')
  const [hovered, setHovered] = useState<ObjectId | null>(null)

  useEffect(() => {
    const prev = document.title
    document.title = 'Java Garbage Collector Visualizer · Class Resources'
    return () => { document.title = prev }
  }, [])

  useEffect(() => {
    let live = true
    pending.current?.abort()
    setTrace(null)
    setExampleTrace(null)
    setError(null)
    setRunError(null)
    setCompileErrors(null)
    setRunning(false)
    setIndex(0)
    setPlaying(false)
    loadTrace(example).then(
      t => {
        if (!live) return
        setExampleTrace(t)
        setTrace(t)
        setDraft(t.source)
      },
      e => live && setError(String(e.message ?? e)),
    )
    return () => { live = false }
  }, [example])

  useEffect(() => () => pending.current?.abort(), [])

  /** The code was edited since the trace on screen was made. */
  const stale = !!trace && draft !== trace.source
  const edited = !!exampleTrace && draft !== exampleTrace.source

  const run = async () => {
    if (!TRACE_URL || running || !draft.trim()) return
    pending.current?.abort()
    const controller = new AbortController()
    pending.current = controller
    const source = draft
    setPlaying(false)
    setRunning(true)
    setRunError(null)
    setCompileErrors(null)
    try {
      const result = await runCode(source, TRACE_URL, controller.signal)
      if (controller.signal.aborted) return
      if (result.kind === 'trace') {
        setTrace(result.trace)
        setIndex(0)
        setHovered(null)
      } else if (result.kind === 'compile') {
        setCompileErrors({ source, errors: result.errors })
      } else {
        setRunError(result.message)
      }
    } catch {
      // aborted: a newer run or a different example took over
    } finally {
      if (pending.current === controller) {
        pending.current = null
        setRunning(false)
      }
    }
  }

  const reset = () => {
    if (!exampleTrace) return
    pending.current?.abort()
    setRunning(false)
    setDraft(exampleTrace.source)
    setTrace(exampleTrace)
    setIndex(0)
    setPlaying(false)
    setRunError(null)
    setCompileErrors(null)
  }

  // A Try it program from the reading: into the editor, ready to Run.
  const tryCode = (code: string) => {
    if (!exampleTrace) return
    pending.current?.abort()
    setRunning(false)
    setPlaying(false)
    setRunError(null)
    setCompileErrors(null)
    setDraft(code)
    program.current?.scrollIntoView({ behavior: reducedMotion() ? 'auto' : 'smooth', block: 'start' })
  }

  const errorLines = useMemo(
    () => new Set(compileErrors && compileErrors.source === draft ? compileErrors.errors.map(e => e.line) : []),
    [compileErrors, draft],
  )

  const last = trace ? trace.steps.length - 1 : 0
  const labels = useMemo(() => (trace ? objectLabels(trace) : new Map<ObjectId, string>()), [trace])
  const fresh = useMemo(() => (trace ? newObjects(trace, index) : new Set<ObjectId>()), [trace, index])
  const changed = useMemo(() => (trace ? changedSlots(trace, index) : new Set<string>()), [trace, index])
  const gc = useMemo(() => (trace ? gcView(trace, index) : null), [trace, index])
  const kept = useMemo(() => (trace ? survivors(trace, index) : new Set<ObjectId>()), [trace, index])
  // A step with a collection waits for it to play before moving on.
  const beat = STEP_MS[speed] + gcDuration(gc)
  const step = trace?.steps[index]
  const ran = trace ? previousLine(trace, index) : null

  const canStep = !!trace && !stale
  const stepTo = (i: number) => {
    if (!canStep) return
    setPlaying(false)
    setIndex(Math.max(0, Math.min(last, i)))
  }

  // Play moves straight away rather than after a full beat, so the press
  // feels answered; from the end it starts over.
  const togglePlay = () => {
    if (!canStep) return
    if (playing) { setPlaying(false); return }
    setIndex(i => (i >= last ? 0 : i + 1))
    setPlaying(true)
  }

  useEffect(() => {
    if (!playing) return
    if (index >= last || stale) { setPlaying(false); return }
    const timer = setTimeout(() => setIndex(i => i + 1), beat)
    return () => clearTimeout(timer)
  }, [playing, index, last, beat, stale])

  // Arrows step, Space plays and pauses, Home and End jump, unless the
  // reader is typing or using a control (which handles its own keys).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement
      if (e.metaKey || e.ctrlKey || e.altKey) return
      if (el.closest('input, select, textarea, button, [role="slider"]')) return
      const act: Record<string, () => void> = {
        ArrowRight: () => stepTo(index + 1),
        ArrowLeft: () => stepTo(index - 1),
        Home: () => stepTo(0),
        End: () => stepTo(last),
        ' ': togglePlay,
      }
      if (act[e.key]) { e.preventDefault(); act[e.key]() }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  const marker = step && !stale ? { line: step.line, kind: step.event === 'line' ? 'next' as const : step.event } : null
  const stopped = trace?.truncated === 'steps'
    ? `Stopped after ${trace.steps.length} steps; only the start is shown.`
    : trace?.truncated === 'time'
      ? 'Stopped: the program ran too long (is it waiting for input, sleeping, or stuck in a loop?).'
      : null

  return (
    <main className="page fs-page jg-page">
      <div className="container container--wide">

        <section className="fs-hero">
          <div className="eyebrow">Computer Science Explorer · Garbage collection</div>
          <h1 className="h2 fs-hero__title">Java Garbage Collector Visualizer</h1>
          <p className="lead fs-hero__lead">
            Step through a real Java program and watch the JVM's garbage collector at work. Objects stay alive while a
            chain of arrows leads to them from a root: a local variable or a static field. When none does, they become
            garbage, and when the collector runs it marks what is still in use and sweeps the rest away. Edit the code
            and press Run to trace your own.
          </p>
        </section>

        <WidgetShell
          className="fs-shell"
          controls={
            <section className="fs-term jg-term" aria-label="Program" ref={program}>
              <div className="fs-term__bar">
                <span className="fs-term__dots" aria-hidden="true"><i /><i /><i /></span>
                <span className="fs-term__title">{edited ? 'Your code' : `${example}.java`}</span>
                {EXAMPLES.length > 1 && (
                  <select className="jg-pick" value={example} onChange={e => setExample(e.target.value)} aria-label="Example">
                    {EXAMPLES.map(name => <option key={name} value={name}>{name}</option>)}
                  </select>
                )}
              </div>

              <CodeEditor
                ref={editor}
                value={draft}
                onChange={setDraft}
                onRun={run}
                readOnly={!exampleTrace}
                marker={marker}
                ranLine={stale ? null : ran}
                errorLines={errorLines}
              />

              <div className="jg-runbar">
                <button
                  type="button"
                  className="btn btn--sm jg-run"
                  onClick={run}
                  disabled={!TRACE_URL || running || !exampleTrace || !draft.trim()}
                  aria-keyshortcuts="Control+Enter Meta+Enter"
                >
                  {running ? 'Running…' : 'Run'}
                </button>
                {edited && (
                  <button type="button" className="btn btn--sm jg-reset" onClick={reset}>Reset</button>
                )}
                <span className="jg-runbar__note" role="status">
                  {!TRACE_URL
                    ? 'Running your own code is not set up on this site yet.'
                    : running
                      ? 'Compiling and tracing on a real JVM…'
                      : stale && !compileErrors && !runError
                        ? 'Edited. Run to see its memory (Ctrl/⌘ + Enter).'
                        : 'Edit the code, then Run.'}
                </span>
              </div>

              {compileErrors && (
                <div className="jg-diags" role="alert">
                  <div className="jg-diags__title">Didn't compile</div>
                  <ul>
                    {compileErrors.errors.map((e, i) => (
                      <li key={i}>
                        <button type="button" className="jg-diag" onClick={() => editor.current?.goToLine(e.line, e.column)}>
                          {e.line > 0 && <span className="jg-diag__line">Line {e.line}</span>}
                          <span className="jg-diag__msg">{e.message}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {runError && <div className="jg-diags jg-diags--plain" role="alert">{runError}</div>}

              <div className="jg-out">
                <div className="jg-out__title">Output</div>
                <pre className="jg-out__text">
                  {step?.stdout || <span className="jg-out__empty">Nothing printed yet.</span>}
                  {trace?.stderr && index === last && <span className="jg-out__err">{trace.stderr}</span>}
                  {stopped && index === last && <span className="jg-out__err">{stopped}</span>}
                </pre>
              </div>
            </section>
          }
        >
          <div className="fs-main">
            <figure className={`fs-stage jg-figure${stale ? ' jg-figure--stale' : ''}`}>
              {stale && <div className="jg-stale">The code changed. Run it to see this program's memory.</div>}
              {error && <p className="jg-error">Couldn't load this example: {error}</p>}
              {step && (
                <Stage
                  step={step}
                  stepIndex={index}
                  labels={labels}
                  fresh={fresh}
                  changed={changed}
                  hovered={hovered}
                  onHover={setHovered}
                  gc={gc}
                  survivors={kept}
                />
              )}
              {!step && !error && <p className="jg-loading">Loading…</p>}
              <figcaption className="fs-caption" aria-live="polite">
                <p className="fs-caption__say">{step ? caption(step, labels, gc) : ' '}</p>
              </figcaption>
              <ul className="fs-legend" aria-label="Color key">
                <li><span className="jg-swatch jg-swatch--next" aria-hidden="true" />Line that runs next</li>
                <li><span className="jg-swatch jg-swatch--ran" aria-hidden="true" />Line that just ran</li>
                <li><span className="jg-swatch jg-swatch--new" aria-hidden="true" />New on the heap</li>
                <li><span className="jg-swatch jg-swatch--changed" aria-hidden="true" />Value just changed</li>
                <li><span className="jg-swatch jg-swatch--ref" aria-hidden="true" />Point at an arrow to find its object</li>
                <li><span className="jg-swatch jg-swatch--garbage" aria-hidden="true" />Garbage: nothing points to it</li>
                <li><span className="jg-swatch jg-swatch--marked" aria-hidden="true" />Marked in use by the collector</li>
              </ul>
            </figure>

            <div className="panel fs-steps jg-steps">
              <div className="jg-scrub">
                <input
                  type="range"
                  className="range jg-scrub__range"
                  min={0}
                  max={last}
                  value={index}
                  disabled={!canStep || last === 0}
                  onChange={e => stepTo(Number(e.target.value))}
                  aria-label="Step"
                  aria-valuetext={trace ? `Step ${index + 1} of ${last + 1}` : 'Loading'}
                  style={{ '--jg-pct': `${last ? (index / last) * 100 : 0}%` } as CSSProperties}
                />
                {playing && index < last && (
                  <span
                    key={`${index}-${speed}`}
                    className="jg-scrub__beat"
                    style={{ '--jg-beat': `${beat}ms` } as CSSProperties}
                    aria-hidden="true"
                  />
                )}
              </div>
              <button type="button" className="btn btn--outline btn--sm" onClick={() => stepTo(0)} disabled={!canStep || index === 0}>Start</button>
              <button type="button" className="btn btn--outline btn--sm" onClick={() => stepTo(index - 1)} disabled={!canStep || index === 0}>Back</button>
              <span className="fs-steps__count">{trace ? `Step ${index + 1} of ${last + 1}` : 'Loading'}</span>
              <button type="button" className="btn btn--outline btn--sm" onClick={() => stepTo(index + 1)} disabled={!canStep || index === last}>Next</button>
              <button type="button" className="btn btn--sm" onClick={togglePlay} disabled={!canStep} aria-keyshortcuts="Space">{playing ? 'Pause' : 'Play'}</button>
              <span className="fs-steps__spacer" />
              <span className="fs-steps__label" id="jg-speed-label">Speed</span>
              <div className="segment-group" role="group" aria-labelledby="jg-speed-label">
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

        <Explainer onTry={TRACE_URL ? tryCode : null} />
      </div>
    </main>
  )
}
