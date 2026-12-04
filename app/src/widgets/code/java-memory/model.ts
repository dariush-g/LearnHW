/* ============================================================
 * Java Memory: the trace model.
 *
 * A trace is a recording of a real JVM running one example, one step per
 * line of source (see traces/FORMAT.md; tracer/ makes them). This file
 * holds the types for that JSON, loads the traces, and works out what the
 * picture needs: short object labels, what is new at a step, and the
 * caption for a step.
 * ============================================================ */

export type ObjectId = number

/** A primitive (already formatted: `10`, `5.0`, `'c'`) or a reference (null if it points nowhere). */
export type Value = { value: string } | { ref: ObjectId | null }

export interface Local { name: string; type: string; value?: string; ref?: ObjectId | null }
export interface Field { name: string; type: string; value?: string; ref?: ObjectId | null }

export interface Frame {
  method: string
  class: string
  line: number
  this?: ObjectId
  locals: Local[]
}

export type HeapObject =
  | { type: string; kind: 'string'; value: string; mutable?: boolean }
  | { type: string; kind: 'boxed'; value: string }
  | { type: string; kind: 'array'; length: number; elements: Value[] }
  | { type: string; kind: 'list' | 'set'; elements: Value[] }
  | { type: string; kind: 'map'; entries: { key: Value; value: Value }[] }
  | { type: string; kind: 'object'; fields: Field[] }
  | { type: string; kind: 'opaque' }

export type StepEvent = 'line' | 'return' | 'exception'

export interface Step {
  /** "line": about to run `line`. "return": the top method is returning. "exception": one is escaping. */
  event: StepEvent
  line: number
  returnValue?: Value
  exception?: { type: string; ref: ObjectId }
  /** Everything printed so far. */
  stdout: string
  /** Bottom (main) first. */
  frames: Frame[]
  /** Only objects something on the stack can reach. Keys are object ids. */
  heap: Record<string, HeapObject>
}

export interface Trace {
  example: string
  source: string
  stderr?: string
  uncaught?: string
  /** Set when tracing stopped early: hit the step limit, or ran out of time. */
  truncated?: 'steps' | 'time'
  steps: Step[]
}

/* ---------- loading ---------- */

const TRACE_FILES = import.meta.glob('./traces/*.json', { import: 'default' })

/** Example names, from the trace files. Basics comes first, the rest alphabetically. */
export const EXAMPLES: string[] = Object.keys(TRACE_FILES)
  .map(path => path.replace(/^.*\/(.+)\.json$/, '$1'))
  .sort((a, b) => (a === 'Basics' ? -1 : b === 'Basics' ? 1 : a.localeCompare(b)))

export async function loadTrace(name: string): Promise<Trace> {
  const load = TRACE_FILES[`./traces/${name}.json`]
  if (!load) throw new Error(`No example called ${name}`)
  return checkTrace(await load())
}

/** Light shape check, so a broken trace file fails loudly instead of drawing nonsense. */
export function checkTrace(data: unknown): Trace {
  const t = data as Trace
  if (!t || typeof t.source !== 'string' || !Array.isArray(t.steps) || t.steps.length === 0) {
    throw new Error('Not a trace: needs source and at least one step')
  }
  for (const [i, s] of t.steps.entries()) {
    if (typeof s.line !== 'number' || !Array.isArray(s.frames) || typeof s.heap !== 'object') {
      throw new Error(`Trace step ${i + 1} is malformed`)
    }
  }
  return t
}

/* ---------- running your own code ---------- */

/**
 * Where to send code to be traced (server/ in this widget).
 * Set VITE_JAVA_TRACE_URL for a build; in development it defaults to a
 * server on this machine. Null means running code is not available.
 */
export const TRACE_URL: string | null =
  import.meta.env.VITE_JAVA_TRACE_URL || (import.meta.env.DEV ? 'http://localhost:8787/java-trace' : null)

export interface CompileError { line: number; column: number; message: string }

export type RunResult =
  | { kind: 'trace'; trace: Trace }
  | { kind: 'compile'; errors: CompileError[] }
  | { kind: 'error'; message: string }

/** Send a program to the trace server and sort out what came back. */
export async function runCode(source: string, url: string, signal?: AbortSignal): Promise<RunResult> {
  let res: Response
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source }),
      signal,
    })
  } catch (e) {
    if (signal?.aborted) throw e
    return { kind: 'error', message: "Couldn't reach the code runner. Check your connection and try again." }
  }
  let body: unknown
  try {
    body = await res.json()
  } catch {
    return { kind: 'error', message: `The code runner sent a reply that isn't a trace (HTTP ${res.status}).` }
  }
  return readRunReply(body)
}

/** Turn the server's JSON into a RunResult. Exported for tests. */
export function readRunReply(body: unknown): RunResult {
  const b = body as { compileErrors?: CompileError[]; error?: string }
  if (b && Array.isArray(b.compileErrors)) return { kind: 'compile', errors: b.compileErrors }
  if (b && typeof b.error === 'string') return { kind: 'error', message: b.error }
  if ((body as Trace)?.steps?.length === 0) {
    return { kind: 'error', message: 'The program finished before any line of it could be traced.' }
  }
  try {
    return { kind: 'trace', trace: checkTrace(body) }
  } catch (e) {
    return { kind: 'error', message: e instanceof Error ? e.message : String(e) }
  }
}

/* ---------- values ---------- */

export const isRef = (v: Value | Local | Field): v is { ref: ObjectId | null } => 'ref' in v && v.ref !== undefined
export const refOf = (v: Value | Local | Field): ObjectId | null => (isRef(v) ? v.ref : null)

/** Heap entries in a step, oldest object first (JVM ids grow with allocation). */
export function heapEntries(step: Step): [ObjectId, HeapObject][] {
  return Object.entries(step.heap)
    .map(([id, obj]) => [Number(id), obj] as [ObjectId, HeapObject])
    .sort((a, b) => a[0] - b[0])
}

/**
 * Short names for objects: @1, @2, ... in the order they first appear in the
 * trace. Raw JVM ids (320, 333) mean nothing to a student.
 */
export function objectLabels(trace: Trace): Map<ObjectId, string> {
  const labels = new Map<ObjectId, string>()
  for (const step of trace.steps) {
    for (const [id] of heapEntries(step)) {
      if (!labels.has(id)) labels.set(id, `@${labels.size + 1}`)
    }
  }
  return labels
}

/** Objects present at `index` that were not there one step before. */
export function newObjects(trace: Trace, index: number): Set<ObjectId> {
  if (index <= 0) return new Set()
  const before = trace.steps[index - 1].heap
  return new Set(heapEntries(trace.steps[index]).map(([id]) => id).filter(id => !(String(id) in before)))
}

/** The line that ran just before this step (null at the start). */
export function previousLine(trace: Trace, index: number): number | null {
  return index > 0 ? trace.steps[index - 1].line : null
}

/**
 * Every slot's shown value at a step, keyed by where it lives: `f0.x` is
 * local x in the bottom frame, `o320.name` a field, `o320[1]` an element,
 * `o320{0}` a map entry, `o320` a string or boxed value. Comparing two
 * steps' maps says which slots a line changed.
 */
export function slotValues(step: Step): Map<string, string> {
  const out = new Map<string, string>()
  const put = (key: string, v: Value | Local | Field) => out.set(key, isRef(v) ? `@${v.ref}` : (v.value ?? ''))
  step.frames.forEach((frame, i) => {
    if (frame.this !== undefined) out.set(`f${i}.this`, `@${frame.this}`)
    for (const local of frame.locals) put(`f${i}.${local.name}`, local)
  })
  for (const [id, obj] of heapEntries(step)) {
    switch (obj.kind) {
      case 'string':
      case 'boxed':
        out.set(`o${id}`, obj.value)
        break
      case 'array':
      case 'list':
      case 'set':
        obj.elements.forEach((e, i) => put(`o${id}[${i}]`, e))
        break
      case 'map':
        obj.entries.forEach((e, i) => out.set(`o${id}{${i}}`, `${slotText(e.key)}=${slotText(e.value)}`))
        break
      case 'object':
        for (const f of obj.fields) put(`o${id}.${f.name}`, f)
        break
    }
  }
  return out
}

const slotText = (v: Value) => (isRef(v) ? `@${v.ref}` : v.value)

/** Slots that exist both at `index` and one step before, with a different value. */
export function changedSlots(trace: Trace, index: number): Set<string> {
  if (index <= 0) return new Set()
  const before = slotValues(trace.steps[index - 1])
  const changed = new Set<string>()
  for (const [key, value] of slotValues(trace.steps[index])) {
    if (before.has(key) && before.get(key) !== value) changed.add(key)
  }
  return changed
}

/* ---------- captions ---------- */

export function describeValue(v: Value | undefined, labels: Map<ObjectId, string>): string {
  if (!v) return ''
  if ('value' in v) return v.value
  return v.ref === null ? 'null' : (labels.get(v.ref) ?? `#${v.ref}`)
}

export function caption(step: Step, labels: Map<ObjectId, string>): string {
  const method = step.frames.at(-1)?.method ?? 'main'
  switch (step.event) {
    case 'line':
      return `About to run line ${step.line}.`
    case 'return':
      return step.returnValue
        ? `${method}() returns ${describeValue(step.returnValue, labels)}.`
        : `${method}() is done and returns.`
    case 'exception': {
      const type = (step.exception?.type ?? 'Exception').replace(/^.*\./, '')
      return `${type} thrown at line ${step.line}, and nothing catches it.`
    }
  }
}
