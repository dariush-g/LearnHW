import { describe, expect, it } from 'vitest'
import garbageTrace from './traces/Garbage.json'
import cycleTrace from './traces/Cycle.json'
import {
  EXAMPLES,
  caption,
  changedSlots,
  checkTrace,
  garbageEntries,
  gcSentence,
  gcView,
  heapEntries,
  markDepths,
  parseGcLog,
  loadTrace,
  newObjects,
  objectLabels,
  previousLine,
  readRunReply,
  slotValues,
  survivors,
  type Step,
  type Trace,
} from './model'

const trace = checkTrace(cycleTrace)

describe('traces', () => {
  it('lists the Node cycle first, so the page opens on it', () => {
    expect(EXAMPLES[0]).toBe('Cycle')
    expect(EXAMPLES).toEqual(['Cycle', 'Garbage'])
  })

  it('every committed trace loads and passes the shape check', async () => {
    for (const name of EXAMPLES) {
      const t = await loadTrace(name)
      expect(t.steps.length).toBeGreaterThan(0)
    }
  })

  it('rejects things that are not traces', () => {
    expect(() => checkTrace({})).toThrow()
    expect(() => checkTrace({ source: '', steps: [] })).toThrow()
    expect(() => checkTrace({ source: '', steps: [{ line: 'x' }] })).toThrow(/step 1/)
  })
})

describe('captions', () => {
  const labels = new Map([[7, '@1']])
  const base = { line: 4, stdout: '', heap: {}, frames: [{ method: 'fact', class: 'X', line: 4, locals: [] }] }

  it('describes each kind of step', () => {
    expect(caption({ ...base, event: 'line' }, labels)).toBe('About to run line 4.')
    expect(caption({ ...base, event: 'return', returnValue: { value: '6' } }, labels)).toBe('fact() returns 6.')
    expect(caption({ ...base, event: 'return', returnValue: { ref: 7 } }, labels)).toBe('fact() returns @1.')
    expect(caption({ ...base, event: 'return' }, labels)).toBe('fact() is done and returns.')
    expect(
      caption({ ...base, event: 'exception', exception: { type: 'java.lang.NullPointerException', ref: 7 } }, labels),
    ).toBe('NullPointerException thrown at line 4, and nothing catches it.')
  })
})


describe('changedSlots', () => {
  const step = (x: string, el: string): Step => ({
    event: 'line',
    line: 1,
    stdout: '',
    frames: [{ method: 'main', class: 'T', line: 1, locals: [{ name: 'x', type: 'int', value: x }, { name: 'a', type: 'int[]', ref: 7 }] }],
    heap: { 7: { type: 'int[]', kind: 'array', length: 1, elements: [{ value: el }] } },
  })
  const t: Trace = { example: 'T', source: '', steps: [step('1', '0'), step('2', '0'), step('2', '5')] }

  it('finds a local and an element that a line changed', () => {
    expect(changedSlots(t, 1)).toEqual(new Set(['f0.x']))
    expect(changedSlots(t, 2)).toEqual(new Set(['o7[0]']))
  })

  it('reports nothing at the first step', () => {
    expect(changedSlots(t, 0).size).toBe(0)
  })

  it('does not count slots that are new', () => {
    for (let i = 1; i < trace.steps.length; i++) {
      const before = slotValues(trace.steps[i - 1])
      for (const key of changedSlots(trace, i)) expect(before.has(key)).toBe(true)
    }
  })
})

describe('readRunReply', () => {
  it('sorts compile errors, errors and traces', () => {
    expect(readRunReply({ compileErrors: [{ line: 2, column: 5, message: 'x' }] })).toEqual({
      kind: 'compile',
      errors: [{ line: 2, column: 5, message: 'x' }],
    })
    expect(readRunReply({ error: 'busy' })).toEqual({ kind: 'error', message: 'busy' })
    expect(readRunReply(cycleTrace).kind).toBe('trace')
    expect(readRunReply({ source: 'x', steps: [] }).kind).toBe('error')
    expect(readRunReply(null).kind).toBe('error')
  })
})

describe('Garbage, the collection example', () => {
  const t = checkTrace(garbageTrace)
  const labels = objectLabels(t)
  const at = t.steps.findIndex(s => s.gc)
  const before = t.steps[at - 1]

  it('keeps the static list alive as a root', () => {
    const saved = t.steps[0].statics?.find(f => f.name === 'saved')
    expect(saved).toMatchObject({ class: 'Garbage', type: 'List<Point>' })
    expect(t.steps[0].heap[String(saved!.ref)]).toMatchObject({ kind: 'list' })
  })

  it('turns the overwritten Point into garbage, not freed yet', () => {
    const after = t.steps.find(s => s.line === 9)!
    const [[, point]] = garbageEntries(after)
    expect(point).toMatchObject({ type: 'Point', kind: 'object' })
    expect(newObjects(t, t.steps.indexOf(after)).size).toBe(0)
  })

  it('has System.gc() free exactly the garbage, with the JVM log', () => {
    const gc = t.steps[at].gc!
    expect(new Set(gc.collected)).toEqual(new Set(garbageEntries(before).map(([id]) => id)))
    expect(parseGcLog(gc.log[0])).toMatchObject({ kind: 'Full', cause: 'System.gc()' })
    expect(garbageEntries(t.steps[at])).toHaveLength(0)
  })

  it('draws the freed objects as they were and marks the rest', () => {
    const view = gcView(t, at)!
    expect(view.swept.map(([, o]) => o.type).sort()).toEqual(['Point', 'String'])
    expect(view.freed).toBe(2)
    // b, and the list with the Point in it (via the static field)
    expect([...view.marked.values()].sort()).toEqual([0, 0, 1])
    expect(gcView(t, at - 1)).toBeNull()
    expect(caption(t.steps[at], labels, view)).toBe(
      'The garbage collector ran (System.gc() asked for it): it marked 3 objects still in use and freed 2 objects. About to run line 12.',
    )
  })

  it('labels garbage-only objects too', () => {
    for (const [id] of garbageEntries(before)) expect(labels.has(id)).toBe(true)
  })
})

describe('Cycle, the default example', () => {
  const t = checkTrace(cycleTrace)
  const at = t.steps.findIndex(s => s.gc)

  it('turns both nodes into garbage while they still point at each other', () => {
    const before = garbageEntries(t.steps[at - 1])
    expect(before.map(([, o]) => o.type)).toEqual(['Node', 'Node'])
    const [[idA, a], [idB, b]] = before
    expect(a.kind === 'object' && a.fields[0].ref).toBe(idB)
    expect(b.kind === 'object' && b.fields[0].ref).toBe(idA)
  })

  it('puts each new Node on the heap, labelled in order, and marks only the new one', () => {
    const counts = t.steps.map(s => heapEntries(s).length)
    expect(counts.slice(0, 3)).toEqual([0, 1, 2])
    expect([...objectLabels(t).values()]).toEqual(['@1', '@2'])
    expect(newObjects(t, 1).size).toBe(1)
    expect(newObjects(t, 2).size).toBe(1)
    expect(newObjects(t, 3).size).toBe(0)
  })

  it('knows the line that just ran', () => {
    expect(previousLine(t, 0)).toBeNull()
    expect(previousLine(t, 1)).toBe(t.steps[0].line)
  })

  it('frees the whole cycle at System.gc()', () => {
    expect(new Set(t.steps[at].gc!.collected)).toEqual(new Set(garbageEntries(t.steps[at - 1]).map(([id]) => id)))
    expect(gcView(t, at)!.swept).toHaveLength(2)
  })
})

describe('garbage collection helpers', () => {
  it('reads Serial GC log lines', () => {
    expect(parseGcLog('GC(3) Pause Young (Allocation Failure) 34M->2M(123M) 3.104ms')).toMatchObject({
      kind: 'Young',
      cause: 'Allocation Failure',
      before: '34M',
      after: '2M',
      size: '123M',
    })
    expect(parseGcLog('something else')).toMatchObject({ kind: null, text: 'something else' })
  })

  const s = (extra: Partial<Step>): Step => ({
    event: 'line', line: 1, stdout: '', frames: [{ method: 'main', class: 'T', line: 1, locals: [] }], heap: {}, ...extra,
  })
  const str = (value: string) => ({ type: 'String', kind: 'string' as const, value })

  it('marks breadth-first from locals and statics, skipping garbage', () => {
    const step = s({
      frames: [{ method: 'main', class: 'T', line: 1, locals: [{ name: 'a', type: 'int[]', ref: 1 }] }],
      statics: [{ class: 'T', name: 'k', type: 'String', ref: 3 }],
      heap: { 1: { type: 'Object[]', kind: 'array', length: 1, elements: [{ ref: 2 }] }, 2: str('x'), 3: str('y') },
      garbage: { 4: str('z') },
    })
    expect(markDepths(step)).toEqual(new Map([[1, 0], [3, 0], [2, 1]]))
  })

  it('tags garbage that lived through a collection, until it is reachable again', () => {
    const t: Trace = {
      example: 'T',
      source: '',
      steps: [
        s({ heap: { 1: str('lit') } }),
        s({ garbage: { 1: str('lit'), 2: str('tmp') } }),
        s({ garbage: { 1: str('lit') }, gc: { collected: [2], log: [] } }),
        s({ garbage: { 1: str('lit') } }),
        s({ heap: { 1: str('lit') } }),
        s({ garbage: { 1: str('lit') } }),
      ],
    }
    expect(survivors(t, 1)).toEqual(new Set())
    expect(survivors(t, 2)).toEqual(new Set([1]))
    expect(survivors(t, 3)).toEqual(new Set([1]))
    expect(survivors(t, 5)).toEqual(new Set())
  })

  it('words a collection with no log or several runs', () => {
    const marked = new Map([[1, 0]])
    expect(gcSentence({ log: [], marked, swept: [], freed: 1 })).toBe(
      'The garbage collector ran: it marked 1 object still in use and freed 1 object.',
    )
    const young = parseGcLog('GC(0) Pause Young (Allocation Failure) 34M->2M(123M) 3.1ms')
    expect(gcSentence({ log: [young, young], marked: new Map(), swept: [], freed: 0 })).toBe(
      'The garbage collector ran 2 times (the heap ran out of room for a new object): it marked 0 objects still in use and freed 0 objects.',
    )
  })
})
