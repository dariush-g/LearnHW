import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react'
import {
  GC_LEVEL,
  GC_ROOTS,
  GC_SWEEP,
  gcDuration,
  gcSweepStart,
  garbageEntries,
  heapEntries,
  isRef,
  staticPath,
  type Field,
  type GcView,
  type HeapObject,
  type Local,
  type ObjectId,
  type Step,
  type Value,
} from './model'

/** Anything that holds either a primitive or a reference. */
type Holder = Value | Local | Field

/* ============================================================
 * The picture for the Java Garbage Collector Visualizer: the roots in a slim
 * column on the left (stack frames, then static fields), the heap on the right.
 * Primitive locals are shown but dimmed: they hold no arrow, so they keep
 * nothing alive.
 *
 * The stack shows one box per method call, newest on top. Each local is a
 * slot: a primitive's value sits right in the slot, while a reference
 * slot holds an arrow chip naming the heap object it points to. Pointing
 * at a chip lights up its object, and pointing at an object lights up
 * every chip that refers to it.
 *
 * Static fields sit under the stack: like locals, they are roots that keep
 * objects alive. An object nothing reaches any more stays on the heap,
 * faded and dashed, as garbage, until the JVM really frees it.
 *
 * Between steps the picture moves rather than jumps: frames and objects
 * glide to their new places (useGlide), new ones fade in, and a slot whose
 * value the last line changed flashes.
 *
 * When the JVM collected garbage just before a step, that step plays the
 * collection: the roots light up, the mark spreads one arrow at a time to
 * every object still in use, then the freed objects are swept away and the
 * heap gauge drops to what the GC log says is left.
 *
 * This is the flat 2D version. The 3D room replaces it in a later stage;
 * it reads the same Step.
 * ============================================================ */

export interface StageProps {
  step: Step
  labels: Map<ObjectId, string>
  /** Objects that appeared at this step. */
  fresh: Set<ObjectId>
  /** Slots (model.slotValues keys) whose value the last line changed. */
  changed: Set<string>
  /** Which step this is, so a flash replays when the same slot changes twice in a row. */
  stepIndex: number
  hovered: ObjectId | null
  onHover: (id: ObjectId | null) => void
  /** The collection that ran just before this step, if any. */
  gc: GcView | null
  /** Garbage that already lived through a collection. */
  survivors: Set<ObjectId>
}

const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches

export function Stage({ step, labels, fresh, changed, stepIndex, hovered, onHover, gc, survivors }: StageProps) {
  const root = useRef<HTMLDivElement>(null)
  // Freed objects stay on screen as ghosts until the sweep has played.
  // (gc is a new object each time a step is shown, so coming back replays it.)
  const [swept, setSwept] = useState<GcView | null>(null)
  const ghosts = gc && swept !== gc && !reducedMotion() ? gc.swept : []
  useEffect(() => {
    if (!gc?.swept.length) return
    const timer = setTimeout(() => setSwept(gc), gcDuration(gc))
    return () => clearTimeout(timer)
  }, [gc])
  useGlide(root, step, ghosts.length)
  const label = (id: ObjectId) => labels.get(id) ?? `#${id}`
  const top = step.frames.length - 1

  const chip = (id: ObjectId | null) =>
    id === null ? (
      <span className="jg-null">null</span>
    ) : (
      <span
        className={`jg-ref${hovered === id ? ' jg-ref--hot' : ''}`}
        onMouseEnter={() => onHover(id)}
        onMouseLeave={() => onHover(null)}
      >
        → {label(id)}
      </span>
    )

  // Wraps a value so it flashes if the last line changed it. The key
  // carries the step, so back-to-back changes each replay the flash.
  const flash = (path: string | undefined, shown: ReactNode) =>
    path && changed.has(path) ? <span key={`changed-${stepIndex}`} className="jg-val--changed">{shown}</span> : shown

  const show = (v: Holder, path?: string) =>
    flash(path, isRef(v) ? chip(v.ref) : <span className="jg-prim">{v.value}</span>)

  type Shown = { id: ObjectId; obj: HeapObject; state: 'live' | 'garbage' | 'swept' }
  const objects: Shown[] = [
    ...heapEntries(step).map(([id, obj]) => ({ id, obj, state: 'live' as const })),
    ...garbageEntries(step).map(([id, obj]) => ({ id, obj, state: 'garbage' as const })),
    ...ghosts.map(([id, obj]) => ({ id, obj, state: 'swept' as const })),
  ].sort((a, b) => a.id - b.id)
  const statics = step.statics ?? []
  const sweepAt = gc ? gcSweepStart(gc) : 0
  const rootClass = gc ? ' jg-root--mark' : ''

  return (
    <div className="jg-stage" ref={root} style={gc ? { '--jg-sweep-at': `${sweepAt}ms`, '--jg-sweep': `${GC_SWEEP}ms` } as CSSProperties : undefined}>
      <section className="jg-col jg-roots" aria-label="Roots">
        <h2 className="jg-col__title" title="Where every chain of arrows starts. Whatever a root can reach stays alive.">Roots</h2>
        <h3 className="jg-col__sub">Stack</h3>
        <div className="jg-frames">
          {step.frames.map((frame, i) => ({ frame, i })).reverse().map(({ frame, i }) => {
            const returning = i === top && step.event === 'return' ? step.returnValue : undefined
            return (
              <div
                key={`${i}-${frame.method}`}
                data-glide={`f${i}-${frame.method}`}
                className={`jg-frame${i === top ? ' jg-frame--top' : ''}${rootClass}`}
              >
                <div className="jg-frame__head">
                  <span className="jg-frame__name">{frame.method}()</span>
                  <span className="jg-frame__line">line {frame.line}</span>
                </div>
                {frame.this !== undefined && <Slot name="this">{show({ ref: frame.this }, `f${i}.this`)}</Slot>}
                {frame.locals.map(local => (
                  <Slot key={local.name} name={local.name} type={local.type} className={isRef(local) ? undefined : 'jg-slot--prim'}>
                    {show(local, `f${i}.${local.name}`)}
                  </Slot>
                ))}
                {frame.locals.length === 0 && frame.this === undefined && (
                  <div className="jg-empty">No variables yet</div>
                )}
                {returning && <Slot name="return" className="jg-slot--ret">{show(returning)}</Slot>}
              </div>
            )
          })}
        </div>
        {statics.length > 0 && (
          <>
            <h3 className="jg-col__sub">Static fields</h3>
            <div data-glide="statics" className={`jg-frame jg-statics${rootClass}`}>
              {statics.map(f => (
                <Slot key={staticPath(f)} name={`${f.class}.${f.name}`} type={f.type} className={isRef(f) ? undefined : 'jg-slot--prim'}>
                  {show(f, staticPath(f))}
                </Slot>
              ))}
            </div>
          </>
        )}
      </section>

      <section className="jg-col jg-heap" aria-label="Heap">
        <h2 className="jg-col__title">Heap</h2>
        {gc && <GcBanner key={stepIndex} gc={gc} />}
        <div className="jg-objects">
          {objects.map(({ id, obj, state }) => {
            const depth = state === 'live' ? gc?.marked.get(id) : undefined
            const kept = state === 'garbage' && survivors.has(id)
            let cls = `jg-obj jg-obj--${obj.kind}`
            if (state !== 'live') cls += ` jg-obj--${state}`
            if (fresh.has(id)) cls += ' jg-obj--new'
            if (depth !== undefined) cls += ' jg-obj--marked'
            if (hovered === id) cls += ' jg-obj--hot'
            return (
              <div
                key={id}
                data-glide={`o${id}`}
                className={cls}
                style={depth !== undefined ? { '--jg-mark-at': `${GC_ROOTS + depth * GC_LEVEL}ms` } as CSSProperties : undefined}
                onMouseEnter={() => onHover(id)}
                onMouseLeave={() => onHover(null)}
              >
                <div className="jg-obj__head">
                  <span className="jg-obj__label">{label(id)}</span>
                  <span className="jg-obj__type">{obj.type}</span>
                  {state === 'garbage' && (kept ? (
                    <span
                      className="jg-tag jg-tag--kept"
                      title="The collector ran and kept this. Nothing in your code reaches it, but the JVM does: string literals stay in the string pool, small Integers in a cache."
                    >
                      kept by JVM
                    </span>
                  ) : (
                    <span className="jg-tag" title="Nothing on the stack or in a static field reaches this any more. The JVM frees it when the garbage collector next runs.">
                      garbage
                    </span>
                  ))}
                  {state === 'swept' && <span className="jg-tag jg-tag--freed">freed</span>}
                  {depth !== undefined && <span className="jg-tag jg-tag--marked" aria-label="marked as in use">✓</span>}
                </div>
                <ObjectBody obj={obj} path={`o${id}`} show={show} flash={flash} />
              </div>
            )
          })}
          {objects.length === 0 && <div className="jg-empty">Nothing on the heap yet</div>}
        </div>
        {!!step.garbageMore && (
          <div className="jg-empty jg-more">+ {step.garbageMore} older unreachable {step.garbageMore === 1 ? 'object' : 'objects'} not drawn</div>
        )}
      </section>
    </div>
  )
}

/** The collector's two phases, the JVM's own log line, and a gauge of heap in use that drops when the sweep lands. */
function GcBanner({ gc }: { gc: GcView }) {
  const first = gc.log[0]
  const before = first ? bytes(first.before) : null
  const after = first ? bytes(gc.log.at(-1)!.after) : null
  const size = first ? bytes(gc.log.at(-1)!.size) : null
  const pct = (n: number | null) => (n !== null && size ? `${Math.min(100, (n / size) * 100)}%` : '0%')
  return (
    <div className="jg-gc" role="note" aria-label="Garbage collection">
      <div className="jg-gc__head">
        <span className="jg-gc__title">Garbage collector{first?.kind ? ` · ${first.kind === 'Full' ? 'full' : 'young'} collection` : ''}</span>
        <span className="jg-gc__phase jg-gc__phase--mark">1 · Mark</span>
        <span className="jg-gc__phase jg-gc__phase--sweep">2 · Sweep</span>
      </div>
      {before !== null && after !== null && size !== null && (
        <div className="jg-gc__gauge" style={{ '--jg-before': pct(before), '--jg-after': pct(after) } as CSSProperties}>
          <span className="jg-gc__fill" />
          <span className="jg-gc__nums">
            heap in use {first!.before} → {gc.log.at(-1)!.after} of {gc.log.at(-1)!.size}
          </span>
        </div>
      )}
      {gc.log.map((line, i) => <code key={i} className="jg-gc__log">{line.text}</code>)}
    </div>
  )
}

/** "3M" (as the GC log writes sizes) in bytes. */
function bytes(text: string | null): number | null {
  const m = text ? /^(\d+(?:\.\d+)?)([BKMG])$/.exec(text) : null
  if (!m) return null
  return Number(m[1]) * { B: 1, K: 1 << 10, M: 1 << 20, G: 1 << 30 }[m[2] as 'B' | 'K' | 'M' | 'G']
}

function Slot({ name, type, className, children }: { name: string; type?: string; className?: string; children: ReactNode }) {
  return (
    <div className={`jg-slot${className ? ` ${className}` : ''}`}>
      <span className="jg-slot__name">{name}</span>
      <span className="jg-slot__type">{type}</span>
      {children}
    </div>
  )
}

function ObjectBody({ obj, path, show, flash }: {
  obj: HeapObject
  path: string
  show: (v: Holder, path?: string) => ReactNode
  flash: (path: string, shown: ReactNode) => ReactNode
}) {
  switch (obj.kind) {
    case 'string':
      return (
        <div className="jg-str">
          {flash(path, `"${obj.value}"`)}{obj.mutable && <span className="jg-badge">can change</span>}
        </div>
      )
    case 'boxed':
      return <div>{show({ value: obj.value }, path)}</div>
    case 'array':
    case 'list':
    case 'set': {
      const more = obj.kind === 'array' ? obj.length - obj.elements.length : 0
      return (
        <>
          {obj.elements.map((e, i) => (
            <div key={i} className="jg-slot">
              <span className="jg-slot__idx">{obj.kind === 'set' ? '•' : `[${i}]`}</span>
              <span />
              {show(e, `${path}[${i}]`)}
            </div>
          ))}
          {obj.elements.length === 0 && <div className="jg-empty">empty</div>}
          {more > 0 && <div className="jg-empty">… {more} more</div>}
        </>
      )
    }
    case 'map':
      return (
        <>
          {obj.entries.map((e, i) => (
            <div key={i} className="jg-slot">
              {show(e.key)}
              <span className="jg-slot__idx">⇒</span>
              {show(e.value, `${path}{${i}}`)}
            </div>
          ))}
          {obj.entries.length === 0 && <div className="jg-empty">empty</div>}
        </>
      )
    case 'object':
      return (
        <>
          {obj.fields.map(f => (
            <Slot key={f.name} name={f.name} type={f.type}>{show(f, `${path}.${f.name}`)}</Slot>
          ))}
        </>
      )
    case 'opaque':
      return <div className="jg-empty">insides hidden</div>
  }
}

/**
 * FLIP: after each step, anything marked data-glide that moved slides from
 * where it was to where it is now, instead of jumping. New and removed
 * items are left to CSS (they fade in, or simply go).
 */
function useGlide(root: RefObject<HTMLElement | null>, step: Step, ghosts: number) {
  const last = useRef(new Map<string, DOMRect>())
  useLayoutEffect(() => {
    const el = root.current
    if (!el) return
    const still = reducedMotion()
    const now = new Map<string, DOMRect>()
    for (const node of el.querySelectorAll<HTMLElement>('[data-glide]')) {
      // Stop a glide still running from the last step, so we measure where the node really sits.
      for (const anim of node.getAnimations()) if (!(anim instanceof CSSAnimation)) anim.cancel()
      const rect = node.getBoundingClientRect()
      now.set(node.dataset.glide!, rect)
      const was = last.current.get(node.dataset.glide!)
      if (still || !was) continue
      const dx = was.left - rect.left
      const dy = was.top - rect.top
      if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue
      node.animate(
        [{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }],
        { duration: 260, easing: 'cubic-bezier(.2, .7, .3, 1)' },
      )
    }
    last.current = now
  }, [root, step, ghosts])
}
