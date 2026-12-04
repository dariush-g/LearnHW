import { describe, expect, it } from 'vitest'
import basics from './traces/Basics.json'
import {
  EXAMPLES,
  caption,
  changedSlots,
  checkTrace,
  heapEntries,
  loadTrace,
  newObjects,
  objectLabels,
  previousLine,
  readRunReply,
  slotValues,
  type Step,
  type Trace,
} from './model'

const trace = checkTrace(basics)

describe('traces', () => {
  it('lists Basics first', () => {
    expect(EXAMPLES[0]).toBe('Basics')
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

describe('Basics, the example from the plan', () => {
  const lastLine = trace.steps.at(-1)!

  it('fills the stack one variable at a time', () => {
    const names = trace.steps.map(s => s.frames[0].locals.map(l => l.name).join(','))
    expect(names.slice(0, 5)).toEqual(['', 'x', 'x,y', 'x,y,c', 'x,y,c,list'])
  })

  it('keeps primitives on the stack and the list on the heap', () => {
    const locals = lastLine.frames[0].locals
    expect(locals.find(l => l.name === 'x')).toMatchObject({ type: 'int', value: '10' })
    expect(locals.find(l => l.name === 'c')).toMatchObject({ type: 'char', value: "'c'" })
    const list = locals.find(l => l.name === 'list')!
    expect(list.type).toBe('ArrayList<String>')
    expect(lastLine.heap[String(list.ref)]).toMatchObject({ kind: 'list', type: 'ArrayList' })
  })

  it('shows the list holding references to its strings, nothing more', () => {
    const [[, list], ...rest] = heapEntries(lastLine)
    expect(list.kind).toBe('list')
    if (list.kind !== 'list') return
    const strings = list.elements.map(e => ('ref' in e && e.ref !== null ? lastLine.heap[String(e.ref)] : null))
    expect(strings).toEqual([
      { type: 'String', kind: 'string', value: 'hi' },
      { type: 'String', kind: 'string', value: 'hello' },
    ])
    expect(rest).toHaveLength(2)
  })

  it('prints the right output by the end', () => {
    expect(lastLine.stdout).toBe('114.0[hi, hello]')
    expect(lastLine.event).toBe('return')
  })

  it('labels objects @1, @2, @3 in the order they appear', () => {
    const labels = objectLabels(trace)
    expect([...labels.values()]).toEqual(['@1', '@2', '@3'])
  })

  it('marks only the objects new at a step', () => {
    const addHello = trace.steps.findIndex(s => heapEntries(s).length === 3)
    expect(newObjects(trace, addHello).size).toBe(1)
    expect(newObjects(trace, addHello + 1).size).toBe(0)
    expect(newObjects(trace, 0).size).toBe(0)
  })

  it('knows the line that just ran', () => {
    expect(previousLine(trace, 0)).toBeNull()
    expect(previousLine(trace, 1)).toBe(2)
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
    expect(readRunReply(basics).kind).toBe('trace')
    expect(readRunReply({ source: 'x', steps: [] }).kind).toBe('error')
    expect(readRunReply(null).kind).toBe('error')
  })
})
