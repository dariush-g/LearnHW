import type { ReactNode } from 'react'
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
 * This is the flat 2D version. The 3D room replaces it in a later stage;
 * it reads the same Step.
 * ============================================================ */

export interface StageProps {
  step: Step
  labels: Map<ObjectId, string>
  /** Objects that appeared at this step. */
  fresh: Set<ObjectId>
  hovered: ObjectId | null
  onHover: (id: ObjectId | null) => void
}

export function Stage({ step, labels, fresh, hovered, onHover }: StageProps) {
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

  const show = (v: Holder) => (isRef(v) ? chip(v.ref) : <span className="jm-prim">{v.value}</span>)

  const objects = heapEntries(step)

  return (
    <div className="jm-stage">
      <section className="jm-col jm-stack" aria-label="Stack">
        <h2 className="jm-col__title">Stack</h2>
        <div className="jm-frames">
          {step.frames.map((frame, i) => ({ frame, i })).reverse().map(({ frame, i }) => {
            const returning = i === top && step.event === 'return' ? step.returnValue : undefined
            return (
              <div key={`${i}-${frame.method}`} className={`jm-frame${i === top ? ' jm-frame--top' : ''}`}>
                <div className="jm-frame__head">
                  <span className="jm-frame__name">{frame.method}()</span>
                  <span className="jm-frame__line">line {frame.line}</span>
                </div>
                {frame.this !== undefined && <Slot name="this">{chip(frame.this)}</Slot>}
                {frame.locals.map(local => (
                  <Slot key={local.name} name={local.name} type={local.type}>{show(local)}</Slot>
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
              className={`jm-obj jm-obj--${obj.kind}${fresh.has(id) ? ' jm-obj--new' : ''}${hovered === id ? ' jm-obj--hot' : ''}`}
              onMouseEnter={() => onHover(id)}
              onMouseLeave={() => onHover(null)}
            >
              <div className="jm-obj__head">
                <span className="jm-obj__label">{label(id)}</span>
                <span className="jm-obj__type">{obj.type}</span>
              </div>
              <ObjectBody obj={obj} show={show} />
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

function ObjectBody({ obj, show }: { obj: HeapObject; show: (v: Holder) => ReactNode }) {
  switch (obj.kind) {
    case 'string':
      return (
        <div className="jm-str">
          "{obj.value}"{obj.mutable && <span className="jm-badge">can change</span>}
        </div>
      )
    case 'boxed':
      return <div className="jm-prim">{obj.value}</div>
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
              {show(e)}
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
              {show(e.value)}
            </div>
          ))}
          {obj.entries.length === 0 && <div className="jm-empty">empty</div>}
        </>
      )
    case 'object':
      return (
        <>
          {obj.fields.map(f => (
            <Slot key={f.name} name={f.name} type={f.type}>{show(f)}</Slot>
          ))}
        </>
      )
    case 'opaque':
      return <div className="jm-empty">insides hidden</div>
  }
}
