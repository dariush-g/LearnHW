import { useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react'
import { heapEntries, isRef, type Field, type HeapObject, type Local, type ObjectId, type Step, type Value } from './model'

/** Anything that holds either a primitive or a reference. */
type Holder = Value | Local | Field

/* ============================================================
 * The picture for Java Memory: the stack on the left, the heap on the right.
 *
 * The stack shows one box per method call, newest on top. Each local is a
 * slot: a primitive's value sits right in the slot, while a reference
 * slot holds an arrow chip naming the heap object it points to. Pointing
 * at a chip lights up its object, and pointing at an object lights up
 * every chip that refers to it.
 *
 * Between steps the picture moves rather than jumps: frames and objects
 * glide to their new places (useGlide), new ones fade in, and a slot whose
 * value the last line changed flashes.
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
}

export function Stage({ step, labels, fresh, changed, stepIndex, hovered, onHover }: StageProps) {
  const root = useRef<HTMLDivElement>(null)
  useGlide(root, step)
  const label = (id: ObjectId) => labels.get(id) ?? `#${id}`
  const top = step.frames.length - 1

  const chip = (id: ObjectId | null) =>
    id === null ? (
      <span className="jm-null">null</span>
    ) : (
      <span
        className={`jm-ref${hovered === id ? ' jm-ref--hot' : ''}`}
        onMouseEnter={() => onHover(id)}
        onMouseLeave={() => onHover(null)}
      >
        → {label(id)}
      </span>
    )

  // Wraps a value so it flashes if the last line changed it. The key
  // carries the step, so back-to-back changes each replay the flash.
  const flash = (path: string | undefined, shown: ReactNode) =>
    path && changed.has(path) ? <span key={`changed-${stepIndex}`} className="jm-val--changed">{shown}</span> : shown

  const show = (v: Holder, path?: string) =>
    flash(path, isRef(v) ? chip(v.ref) : <span className="jm-prim">{v.value}</span>)

  const objects = heapEntries(step)

  return (
    <div className="jm-stage" ref={root}>
      <section className="jm-col jm-stack" aria-label="Stack">
        <h2 className="jm-col__title">Stack</h2>
        <div className="jm-frames">
          {step.frames.map((frame, i) => ({ frame, i })).reverse().map(({ frame, i }) => {
            const returning = i === top && step.event === 'return' ? step.returnValue : undefined
            return (
              <div key={`${i}-${frame.method}`} data-glide={`f${i}-${frame.method}`} className={`jm-frame${i === top ? ' jm-frame--top' : ''}`}>
                <div className="jm-frame__head">
                  <span className="jm-frame__name">{frame.method}()</span>
                  <span className="jm-frame__line">line {frame.line}</span>
                </div>
                {frame.this !== undefined && <Slot name="this">{show({ ref: frame.this }, `f${i}.this`)}</Slot>}
                {frame.locals.map(local => (
                  <Slot key={local.name} name={local.name} type={local.type}>{show(local, `f${i}.${local.name}`)}</Slot>
                ))}
                {frame.locals.length === 0 && frame.this === undefined && (
                  <div className="jm-empty">No variables yet</div>
                )}
                {returning && <Slot name="return" className="jm-slot--ret">{show(returning)}</Slot>}
              </div>
            )
          })}
        </div>
      </section>

      <section className="jm-col jm-heap" aria-label="Heap">
        <h2 className="jm-col__title">Heap</h2>
        <div className="jm-objects">
          {objects.map(([id, obj]) => (
            <div
              key={id}
              data-glide={`o${id}`}
              className={`jm-obj jm-obj--${obj.kind}${fresh.has(id) ? ' jm-obj--new' : ''}${hovered === id ? ' jm-obj--hot' : ''}`}
              onMouseEnter={() => onHover(id)}
              onMouseLeave={() => onHover(null)}
            >
              <div className="jm-obj__head">
                <span className="jm-obj__label">{label(id)}</span>
                <span className="jm-obj__type">{obj.type}</span>
              </div>
              <ObjectBody obj={obj} path={`o${id}`} show={show} flash={flash} />
            </div>
          ))}
          {objects.length === 0 && <div className="jm-empty">Nothing on the heap yet</div>}
        </div>
      </section>
    </div>
  )
}

function Slot({ name, type, className, children }: { name: string; type?: string; className?: string; children: ReactNode }) {
  return (
    <div className={`jm-slot${className ? ` ${className}` : ''}`}>
      <span className="jm-slot__name">{name}</span>
      <span className="jm-slot__type">{type}</span>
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
        <div className="jm-str">
          {flash(path, `"${obj.value}"`)}{obj.mutable && <span className="jm-badge">can change</span>}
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
            <div key={i} className="jm-slot">
              <span className="jm-slot__idx">{obj.kind === 'set' ? '•' : `[${i}]`}</span>
              <span />
              {show(e, `${path}[${i}]`)}
            </div>
          ))}
          {obj.elements.length === 0 && <div className="jm-empty">empty</div>}
          {more > 0 && <div className="jm-empty">… {more} more</div>}
        </>
      )
    }
    case 'map':
      return (
        <>
          {obj.entries.map((e, i) => (
            <div key={i} className="jm-slot">
              {show(e.key)}
              <span className="jm-slot__idx">⇒</span>
              {show(e.value, `${path}{${i}}`)}
            </div>
          ))}
          {obj.entries.length === 0 && <div className="jm-empty">empty</div>}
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
      return <div className="jm-empty">insides hidden</div>
  }
}

/**
 * FLIP: after each step, anything marked data-glide that moved slides from
 * where it was to where it is now, instead of jumping. New and removed
 * items are left to CSS (they fade in, or simply go).
 */
function useGlide(root: RefObject<HTMLElement | null>, step: Step) {
  const last = useRef(new Map<string, DOMRect>())
  useLayoutEffect(() => {
    const el = root.current
    if (!el) return
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches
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
  }, [root, step])
}
