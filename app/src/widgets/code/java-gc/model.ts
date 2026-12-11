/* ============================================================
 * Java Garbage Collector Visualizer: the trace model.
 *
 * A trace is a recording of a real JVM running one example, one step per
 * line of source (see traces/FORMAT.md; tracer/ makes them). This file
 * holds the types for that JSON, loads the traces, and works out what the
 * picture needs: short object labels, what is new at a step, what the
 * garbage collector did, and the caption for a step.
 * ============================================================ */

export type ObjectId = number

/** A primitive (already formatted: `10`, `5.0`, `'c'`) or a reference (null if it points nowhere). */
export type Value = { value: string } | { ref: ObjectId | null }

export interface Local { name: string; type: string; value?: string; ref?: ObjectId | null }
export interface Field { name: string; type: string; value?: string; ref?: ObjectId | null }
/** A static field of a user class: a GC root, like a local. */
export interface StaticField { class: string; name: string; type: string; value?: string; ref?: ObjectId | null }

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
  /** User classes' static fields, once each class is initialized. */
  statics?: StaticField[]
  /** Objects the stack or a static field can reach. Keys are object ids. */
  heap: Record<string, HeapObject>
  /** Objects nothing reaches any more that the JVM has not freed yet (the newest ones, if many). */
  garbage?: Record<string, HeapObject>
  /** How many older unreachable objects are left out of `garbage`. */
  garbageMore?: number
  /** The JVM collected garbage since the last step: which seen objects it freed, and its own GC log lines. */
  gc?: { collected: ObjectId[]; log: string[] }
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

/** The example the page opens on. */
export const DEFAULT_EXAMPLE = 'Cycle'

/** Example names, from the trace files. The default comes first, the rest alphabetically. */
export const EXAMPLES: string[] = Object.keys(TRACE_FILES)
  .map(path => path.replace(/^.*\/(.+)\.json$/, '$1'))
  .sort((a, b) => (a === DEFAULT_EXAMPLE ? -1 : b === DEFAULT_EXAMPLE ? 1 : a.localeCompare(b)))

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
  return entries(step.heap)
}

/** Unreachable objects at a step that the JVM has not freed yet, oldest first. */
export function garbageEntries(step: Step): [ObjectId, HeapObject][] {
  return entries(step.garbage ?? {})
}

function entries(objects: Record<string, HeapObject>): [ObjectId, HeapObject][] {
  return Object.entries(objects)
    .map(([id, obj]) => [Number(id), obj] as [ObjectId, HeapObject])
    .sort((a, b) => a[0] - b[0])
}

/** Ids of every object a value or object points to. */
function refsOf(obj: HeapObject): ObjectId[] {
  const out: ObjectId[] = []
  const add = (v: Value | Field) => { const r = refOf(v); if (r !== null) out.push(r) }
  switch (obj.kind) {
    case 'array':
    case 'list':
    case 'set':
      obj.elements.forEach(add)
      break
    case 'map':
      obj.entries.forEach(e => { add(e.key); add(e.value) })
      break
    case 'object':
      obj.fields.forEach(add)
      break
  }
  return out
}

/**
 * Short names for objects: @1, @2, ... in the order they first appear in the
 * trace. Raw JVM ids (320, 333) mean nothing to a student.
 */
export function objectLabels(trace: Trace): Map<ObjectId, string> {
  const labels = new Map<ObjectId, string>()
  for (const step of trace.steps) {
    for (const [id] of [...heapEntries(step), ...garbageEntries(step)].sort((a, b) => a[0] - b[0])) {
      if (!labels.has(id)) labels.set(id, `@${labels.size + 1}`)
    }
  }
  return labels
}

/** Objects present at `index` that were not there one step before. */
export function newObjects(trace: Trace, index: number): Set<ObjectId> {
  if (index <= 0) return new Set()
  const { heap, garbage = {} } = trace.steps[index - 1]
  return new Set(heapEntries(trace.steps[index]).map(([id]) => id).filter(id => !(id in heap) && !(id in garbage)))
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
  for (const f of step.statics ?? []) put(staticPath(f), f)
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

/** The slotValues key of a static field. */
export const staticPath = (f: StaticField) => `s.${f.class}.${f.name}`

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

/* ---------- garbage collection ---------- */

/** One line of the JVM's GC log (-Xlog:gc, Serial collector), read into parts. */
export interface GcLogLine {
  /** Young: only new objects were checked. Full: the whole heap. */
  kind: 'Young' | 'Full' | null
  /** Why it ran, as the JVM says it: "System.gc()", "Allocation Failure", ... */
  cause: string | null
  /** Heap in use before and after, and its current size, as logged ("3M"). */
  before: string | null
  after: string | null
  size: string | null
  text: string
}

export function parseGcLog(line: string): GcLogLine {
  const m = /^GC\(\d+\) Pause (Young|Full) \((.+?)\) (\S+)->(\S+)\((\S+)\)/.exec(line)
  return m
    ? { kind: m[1] as 'Young' | 'Full', cause: m[2], before: m[3], after: m[4], size: m[5], text: line }
    : { kind: null, cause: null, before: null, after: null, size: null, text: line }
}

/** What the collector did between the last step and this one, ready to draw. */
export interface GcView {
  log: GcLogLine[]
  /** Live objects the mark phase reaches, with how many arrows from a root (0 = a root points right at it). */
  marked: Map<ObjectId, number>
  /** Freed objects, as they looked one step before (only those that were drawn then). */
  swept: [ObjectId, HeapObject][]
  /** How many objects were freed, counting ones not drawn. */
  freed: number
}

/** The collection at `index`, or null if the JVM did not collect just before it. */
export function gcView(trace: Trace, index: number): GcView | null {
  const step = trace.steps[index]
  if (!step?.gc) return null
  const prev = trace.steps[index - 1]
  const swept: [ObjectId, HeapObject][] = []
  for (const id of step.gc.collected) {
    const obj = prev?.garbage?.[id] ?? prev?.heap[id]
    if (obj) swept.push([id, obj])
  }
  return {
    log: step.gc.log.map(parseGcLog),
    marked: markDepths(step),
    swept: swept.sort((a, b) => a[0] - b[0]),
    freed: step.gc.collected.length,
  }
}

/** Breadth-first from the roots (locals, `this`, static fields): every live object and its distance from one. */
export function markDepths(step: Step): Map<ObjectId, number> {
  const depth = new Map<ObjectId, number>()
  let wave: ObjectId[] = []
  const visit = (id: ObjectId | null | undefined, d: number, next: ObjectId[]) => {
    if (id === null || id === undefined || depth.has(id) || !(id in step.heap)) return
    depth.set(id, d)
    next.push(id)
  }
  for (const frame of step.frames) {
    visit(frame.this, 0, wave)
    for (const local of frame.locals) visit(local.ref, 0, wave)
  }
  for (const f of step.statics ?? []) visit(f.ref, 0, wave)
  if (step.returnValue) visit(refOf(step.returnValue), 0, wave)
  if (step.exception) visit(step.exception.ref, 0, wave)
  for (let d = 1; wave.length; d++) {
    const next: ObjectId[] = []
    for (const id of wave) for (const r of refsOf(step.heap[id])) visit(r, d, next)
    wave = next
  }
  return depth
}

/**
 * Garbage at `index` that already lived through a collection: nothing in
 * the program reaches it, yet the JVM kept it. Something the trace does not
 * show still holds it, such as the string pool (for literals) or the cache
 * of small Integers.
 */
export function survivors(trace: Trace, index: number): Set<ObjectId> {
  let kept = new Set<ObjectId>()
  for (let i = 0; i <= index && i < trace.steps.length; i++) {
    const step = trace.steps[i]
    const garbage = step.garbage ?? {}
    kept = new Set([...kept].filter(id => id in garbage))
    if (step.gc && i > 0) {
      for (const [id] of garbageEntries(trace.steps[i - 1])) if (id in garbage) kept.add(id)
    }
  }
  return kept
}

const CAUSES: Record<string, string> = {
  'System.gc()': 'System.gc() asked for it',
  'Allocation Failure': 'the heap ran out of room for a new object',
}

function plural(n: number, one: string, many: string) {
  return `${n} ${n === 1 ? one : many}`
}

/** Timing of the collection animation, in ms: roots light up, the mark spreads one level per beat, then the sweep. */
export const GC_ROOTS = 350
export const GC_LEVEL = 260
export const GC_SWEEP = 650

/** When the sweep starts: after the mark has reached the deepest live object. */
export const gcSweepStart = (gc: GcView) => GC_ROOTS + (Math.max(-1, ...gc.marked.values()) + 1) * GC_LEVEL

/** How long a step's collection takes to play, so playback can wait for it. */
export function gcDuration(gc: GcView | null): number {
  return gc ? gcSweepStart(gc) + GC_SWEEP : 0
}

/** One sentence on a collection: why it ran, what it kept and what it freed. */
export function gcSentence(view: GcView): string {
  const first = view.log[0]
  const why = first?.cause ? CAUSES[first.cause] ?? `reason: ${first.cause}` : null
  const runs = view.log.length > 1 ? `ran ${view.log.length} times` : 'ran'
  const what = `marked ${plural(view.marked.size, 'object', 'objects')} still in use and freed ${plural(view.freed, 'object', 'objects')}`
  return `The garbage collector ${runs}${why ? ` (${why})` : ''}: it ${what}.`
}

/* ---------- captions ---------- */

export function describeValue(v: Value | undefined, labels: Map<ObjectId, string>): string {
  if (!v) return ''
  if ('value' in v) return v.value
  return v.ref === null ? 'null' : (labels.get(v.ref) ?? `#${v.ref}`)
}

export function caption(step: Step, labels: Map<ObjectId, string>, gc?: GcView | null): string {
  const said = stepCaption(step, labels)
  return gc ? `${gcSentence(gc)} ${said}` : said
}

function stepCaption(step: Step, labels: Map<ObjectId, string>): string {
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
