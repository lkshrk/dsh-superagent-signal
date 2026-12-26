import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { SignalConfigSchema } from '../src/config.ts'
import { ticketThreadId } from '../src/intake.ts'
import { originLabel } from '../src/labels.ts'
import { HOST_HEALTH_ENTRIES, type NoticeCounts, noticeRound, noticeText, transitionOf } from '../src/notices.ts'
import { KEYS, type NotifiedRecord, prune } from '../src/state.ts'
import type { Health, OutboundMessage, Ticket, TicketChange, TicketCursor, TicketStage, Trigger } from '../src/types.ts'
import { fakeContext, internalA, restA } from './fakes.ts'

const T0 = new Date('2026-11-14T12:00:00.000Z')
const at = (seconds: number) => new Date(T0.getTime() + seconds * 1000)
const iso = (seconds: number) => at(seconds).toISOString()
const quiet = SignalConfigSchema.parse({ hubUrl: 'http://hub', tokenFile: '/run/token', groupId: restA })
const config = SignalConfigSchema.parse({ ...quiet, notifyProgress: true })

function ticket(id: string, overrides: Partial<Ticket> = {}): Ticket {
  return { id, title: 'Fix login', channels: [], origin: { triggerId: `trigger-${id}`, triggerIds: [`trigger-${id}`] }, assignments: [], updatedAt: iso(1), ...overrides }
}

const linearTrigger = (id: string): Trigger => ({
  id, source: 'linear', threads: [], actor: { source: 'linear', id: 'u1' }, human: true, at: iso(0), text: 'x', meta: { identifier: 'ENG-12' },
})
const signalChannel = { source: 'signal', thread: `signal:${internalA}:1763114400000`, address: { group: internalA, quoteTimestamp: '1763114400000', quoteAuthor: 'owner' } }
const signalTrigger = (id: string): Trigger => ({
  id, source: 'signal', threads: [], actor: { source: 'signal', id: 'owner' }, human: true, at: iso(0), text: 'x', channel: signalChannel, meta: {},
})

function setup(seed?: Map<string, unknown>) {
  const ctx = fakeContext()
  for (const [k, v] of seed ?? []) ctx.store.set(k, structuredClone(v))
  const changes: TicketChange[] = []
  const triggers = new Map<string, Trigger>()
  const threads = new Map<string, Record<string, unknown>>()
  const health: Record<string, Health> = {}
  const sent: OutboundMessage[] = []
  const reads: TicketCursor[] = []
  const key = (c: { at: string; id: string }) => `${c.at}\u0000${c.id}`
  ctx.tickets.changed = (after, limit) => {
    reads.push(after)
    const items = [...changes].sort((a, b) => key({ at: a.ticket.updatedAt, id: a.ticket.id }) < key({ at: b.ticket.updatedAt, id: b.ticket.id }) ? -1 : 1)
      .filter(change => key({ at: change.ticket.updatedAt, id: change.ticket.id }) > key(after)).slice(0, limit)
    const last = items.at(-1)?.ticket
    return { items, next: last ? { at: last.updatedAt, id: last.id } : after }
  }
  ctx.triggers.get = id => triggers.get(id)
  ctx.threads.get = id => { const meta = threads.get(id); return meta ? { meta } : undefined }
  ctx.health = () => health
  ctx.notify = message => { sent.push(message) }
  const counts: NoticeCounts = { posted: 0 }
  const round = (now: Date, c = config) => noticeRound(ctx, c, now, counts)
  const put = (t: Ticket, stage: TicketStage, trigger: Trigger = linearTrigger(t.origin.triggerId)) => {
    const index = changes.findIndex(change => change.ticket.id === t.id)
    if (index >= 0) changes.splice(index, 1)
    changes.push({ ticket: t, stage })
    ctx.ticketStore.set(t.id, t)
    triggers.set(trigger.id, trigger)
  }
  return { ctx, changes, triggers, threads, health, sent, reads, counts, round, put }
}

const started = (s: ReturnType<typeof setup>) => { s.round(T0); expect(s.sent).toEqual([]) }
const question = { stage: 'person', action: 'answer' } as const
const blocked = { stage: 'person', action: 'blocked' } as const
const failed = { stage: 'person', action: 'failed' } as const
const ended = { stage: 'ended' } as const
const report = (summary: string, when: string) => ({ report: { state: 'blocked', summary, at: when } })
const working = { stage: 'working' } as const
const queued = { stage: 'working', action: 'queued' } as const
const review = { stage: 'person', action: 'review' } as const
const linear = (id: string, identifier: string, meta: Record<string, unknown> = {}, text = 'x'): Trigger => ({ ...linearTrigger(id), text, meta: { identifier, ...meta } })
const endOf = (outcome: NonNullable<Ticket['ended']>['outcome'], seconds: number, by: 'executor' | 'human' = 'executor') => ({ at: iso(seconds), by, outcome })
const batchChannel = { source: 'signal', thread: `signal:${internalA}:batch`, address: { group: internalA } }
const H = 3600
const digest = (text: string, ends: string[]) => createHash('sha256').update([text, ...[...ends].sort()].join('\n')).digest('hex').slice(0, 12)
const startId = (batch: string, text: string) => `signal:batch:${batch}:start:${digest(text, [])}`
const summaryId = (batch: string, text: string, ...ends: [string, string][]) => `signal:batch:${batch}:summary:${digest(text, ends.map(([id, when]) => `${id}:${when}`))}`
const START_12 = 'Started: 2 tickets\nLinear ENG-1 "Fix login"\nLinear ENG-2 "Fix footer"'

describe('transitionOf', () => {
  it('maps stages to notice keys', () => {
    expect(transitionOf({ ticket: ticket('T1', { attention: { id: 'a1', question: 'q' } }), stage: question })).toEqual({ key: 'attention:a1', kind: 'question' })
    expect(transitionOf({ ticket: ticket('T1', { assignments: [report('old', iso(1)), report('new', iso(5))] }), stage: blocked })).toEqual({ key: `blocked:${iso(5)}`, kind: 'blocked' })
    expect(transitionOf({ ticket: ticket('T1', { ended: { at: iso(9), by: 'executor', outcome: 'completed' } }), stage: ended })).toBeUndefined()
    expect(transitionOf({ ticket: ticket('T1'), stage: { stage: 'working' } })).toBeUndefined()
    expect(transitionOf({ ticket: ticket('T1'), stage: { stage: 'person', action: 'review' } })).toBeUndefined()
  })

  it('labels origins', () => {
    expect(originLabel(linearTrigger('x'))).toBe('Linear ENG-12')
    expect(originLabel({ ...linearTrigger('x'), source: 'github', url: 'https://github.com/o/r/issues/3' })).toBe('GitHub https://github.com/o/r/issues/3')
    expect(originLabel(signalTrigger('x'))).toBe('Signal request')
    expect(originLabel({ ...linearTrigger('x'), source: 'feishu' })).toBe('Feishu')
    expect(originLabel({ ...linearTrigger('x'), source: 'jira' })).toBe('jira')
  })
})

describe('notice title', () => {
  it('drops the identifier prefix the origin label already carries', () => {
    const text = noticeText('question', ticket('T1', { title: 'XXX-429: Change the footer text', attention: { id: 'a1', question: 'Which?' } }), 'Linear XXX-429')
    expect(text.startsWith('Question on Linear XXX-429 "Change the footer text":')).toBe(true)
  })

  it('leaves a title without the prefix unchanged', () => {
    expect(noticeText('failed', ticket('T1', { title: 'Change the footer text' }), 'Linear XXX-429')).toContain('Linear XXX-429 "Change the footer text" failed')
    expect(noticeText('failed', ticket('T1', { title: 'XXX-4290: other' }), 'Linear XXX-429')).toContain('"XXX-4290: other"')
  })
})

describe('ticket notices', () => {
  it('starts at now without announcing history', () => {
    const s = setup()
    s.put(ticket('T1', { attention: { id: 'a1', question: 'Which repo?' }, updatedAt: iso(-10) }), question)
    s.round(T0)
    expect(s.sent).toEqual([])
    expect(s.ctx.state.get(KEYS.ticketCursor)).toEqual({ at: T0.toISOString(), id: '' })
  })

  it('announces a question once, with origin, title and how to answer', () => {
    const s = setup()
    started(s)
    s.put(ticket('T1', { attention: { id: 'a1', question: 'Which repo?' } }), question)
    s.round(at(5))
    expect(s.sent).toEqual([{
      id: 'signal:notice:T1:attention:a1',
      channel: { source: 'signal', thread: `signal:${internalA}:ticket:T1`, address: { group: internalA } },
      text: 'Question on Linear ENG-12 "Fix login":\nWhich repo?\n\nQuote this message to answer.',
      kind: 'notice',
      ticketId: 'T1',
    }])
    expect(s.sent[0]?.channel.thread).toBe(`signal:${ticketThreadId(internalA, 'T1')}`)
    s.round(at(10))
    expect(s.sent).toHaveLength(1)
    expect(s.counts.posted).toBe(1)
  })

  it('does not repeat a question that waited past the horizon when the ticket is touched again', () => {
    const s = setup()
    started(s)
    const waiting = ticket('T1', { attention: { id: 'a1', question: 'Which repo?' } })
    s.ctx.ticketStore.set('T1', waiting)
    s.put(waiting, question)
    s.round(at(5))
    expect(s.sent).toHaveLength(1)
    const later = 15 * 24 * 3600
    prune(s.ctx, at(later))
    const touched = { ...waiting, updatedAt: iso(later) }
    s.ctx.ticketStore.set('T1', touched)
    s.put(touched, question)
    s.round(at(later + 5))
    expect(s.sent.filter(m => m.id.startsWith('signal:notice:'))).toHaveLength(1)
  })

  it('announces blocked and failed reports keyed by the report time', () => {
    const s = setup()
    started(s)
    s.put(ticket('T1', { assignments: [report('No access to the repo', iso(2))], updatedAt: iso(2) }), blocked)
    s.round(at(5))
    s.put(ticket('T1', { assignments: [report('No access to the repo', iso(2)), report('Tests crash', iso(6))], updatedAt: iso(6) }), failed)
    s.round(at(10))
    expect(s.sent.map(m => m.id)).toEqual([`signal:notice:T1:blocked:${iso(2)}`, `signal:notice:T1:failed:${iso(6)}`])
    expect(s.sent[0]?.text).toBe('Linear ENG-12 "Fix login" is blocked:\nNo access to the repo\n\nQuote this message to answer.')
    expect(s.sent[1]?.text).toBe('Linear ENG-12 "Fix login" failed:\nTests crash\n\nQuote this message to answer.')
  })

  it('answers a Signal ticket on its own request', () => {
    const s = setup()
    started(s)
    s.put(ticket('T1', { assignments: [report('No access', iso(2))] }), blocked, signalTrigger('trigger-T1'))
    s.round(at(5))
    expect(s.sent).toHaveLength(1)
    expect(s.sent[0]?.channel).toEqual(signalChannel)
    expect(s.sent[0]?.text).toBe('Signal request "Fix login" is blocked:\nNo access\n\nQuote this message to answer.')
  })

  it('answers a question on a Signal request on that request', () => {
    const s = setup()
    started(s)
    s.put(ticket('T1', { attention: { id: 'a1', question: 'Which repo?' } }), question, signalTrigger('trigger-T1'))
    s.round(at(5))
    expect(s.sent.map(m => m.id)).toEqual(['signal:notice:T1:attention:a1'])
    expect(s.sent[0]?.channel).toBe(signalChannel)
    expect(s.sent[0]?.text).toBe('Question on Signal request "Fix login":\nWhich repo?\n\nQuote this message to answer.')
  })
  it('reads every page of changes', () => {
    const s = setup()
    started(s)
    for (let i = 0; i < 250; i++) s.put(ticket(`T${String(i).padStart(3, '0')}`, { attention: { id: `a${i}`, question: 'q' }, updatedAt: iso(1 + i / 1000) }), question)
    s.round(at(5))
    expect(s.sent).toHaveLength(250)
    expect(s.ctx.state.get(KEYS.ticketCursor)).toEqual({ at: iso(1.249), id: 'T249' })
  })

  it('re-reads tickets that share the last timestamp, so a late write in the same millisecond is not lost', () => {
    const s = setup()
    started(s)
    s.put(ticket('T2', { attention: { id: 'a2', question: 'q' }, updatedAt: iso(1) }), question)
    s.round(at(5))
    expect(s.ctx.state.get(KEYS.ticketCursor)).toEqual({ at: iso(1), id: 'T2' })
    s.put(ticket('T1', { attention: { id: 'a1', question: 'q' }, updatedAt: iso(1) }), question)
    s.round(at(10))
    expect(s.reads.at(-1)).toEqual({ at: iso(1), id: '' })
    expect(s.sent.map(m => m.id)).toEqual(['signal:notice:T2:attention:a2', 'signal:notice:T1:attention:a1'])
  })

  it('keeps the last 20 keys of a ticket', () => {
    const s = setup()
    started(s)
    for (let i = 0; i < 25; i++) {
      s.put(ticket('T1', { attention: { id: `a${i}`, question: 'q' }, updatedAt: iso(1 + i) }), question)
      s.round(at(30 + i))
    }
    const keys = s.ctx.state.get<NotifiedRecord>(KEYS.notified('T1'))?.keys
    expect(keys).toHaveLength(20)
    expect(keys?.at(0)).toBe('attention:a5')
    expect(keys?.at(-1)).toBe('attention:a24')
  })
})

describe('batch notices', () => {
  const login = (overrides: Partial<Ticket> = {}) => ticket('T1', { title: 'ENG-1: Fix login', ...overrides })
  const footer = (overrides: Partial<Ticket> = {}) => ticket('T2', { title: 'Fix footer', updatedAt: iso(60), ...overrides })
  const eng1 = linear('trigger-T1', 'ENG-1')
  const eng2 = linear('trigger-T2', 'ENG-2')
  const startTwo = (s: ReturnType<typeof setup>) => {
    started(s)
    s.put(login(), working, eng1)
    s.round(at(5))
    s.put(footer(), working, eng2)
    s.round(at(60))
  }

  it('posts one start message for tickets that start within the settle window', () => {
    const s = setup()
    startTwo(s)
    s.round(at(179))
    expect(s.sent).toEqual([])
    s.round(at(180))
    expect(s.sent).toEqual([{ id: startId(iso(5), START_12), channel: batchChannel,
      text: 'Started: 2 tickets\nLinear ENG-1 "Fix login"\nLinear ENG-2 "Fix footer"', kind: 'notice' }])
    s.round(at(400))
    expect(s.sent).toHaveLength(1)
    expect(s.counts.posted).toBe(1)
  })

  it('posts a second start message for a ticket that starts after the window', () => {
    const s = setup()
    startTwo(s)
    s.round(at(180))
    s.put(ticket('T3', { title: 'Fix header', updatedAt: iso(300) }), working, linear('trigger-T3', 'ENG-3'))
    s.round(at(300))
    s.round(at(420))
    expect(s.sent.map(m => [m.id, m.text])).toEqual([
      [startId(iso(5), START_12), 'Started: 2 tickets\nLinear ENG-1 "Fix login"\nLinear ENG-2 "Fix footer"'],
      [startId(iso(5), 'Started: 1 ticket\nLinear ENG-3 "Fix header"'), 'Started: 1 ticket\nLinear ENG-3 "Fix header"'],
    ])
  })

  it('counts a ticket as started once a worker is on it, not while it is queued', () => {
    const s = setup()
    started(s)
    s.put(login(), queued, eng1)
    s.round(at(5))
    s.round(at(200))
    expect(s.sent).toEqual([])
    expect(s.ctx.state.get(KEYS.batch)).toBeUndefined()
    s.put(login({ updatedAt: iso(210) }), review, eng1)
    s.round(at(210))
    s.round(at(330))
    expect(s.sent.map(m => m.text)).toEqual(['Started: 1 ticket\nLinear ENG-1 "Fix login"'])
  })

  it('posts no message per ended ticket and one summary once the last one ended and the window passed', () => {
    const s = setup()
    startTwo(s)
    s.round(at(180))
    s.threads.set('github:12', { url: 'https://github.com/o/r/pull/12' })
    s.put(login({ ended: endOf('merged', 300), follows: [{ thread: 'github:12', own: true }], updatedAt: iso(300) }), ended, eng1)
    s.round(at(300))
    s.put(footer({ ended: endOf('completed', 400), updatedAt: iso(400) }), ended, eng2)
    s.round(at(400))
    s.round(at(519))
    expect(s.sent).toHaveLength(1)
    s.round(at(520))
    expect(s.sent.at(-1)).toEqual({ id: summaryId(iso(5), 'Finished: 2 tickets\nLinear ENG-1 "Fix login" is merged: https://github.com/o/r/pull/12\nLinear ENG-2 "Fix footer" is done', ['T1', iso(300)], ['T2', iso(400)]), channel: batchChannel,
      text: 'Finished: 2 tickets\nLinear ENG-1 "Fix login" is merged: https://github.com/o/r/pull/12\nLinear ENG-2 "Fix footer" is done', kind: 'notice' })
    expect(s.ctx.state.get(KEYS.batch)).toBeUndefined()
    s.round(at(900))
    expect(s.sent).toHaveLength(2)
  })

  it('words every outcome and lists a ticket that ended without starting only in the summary', () => {
    const s = setup()
    started(s)
    s.put(ticket('T1', { title: 'One', ended: endOf('closed', 2) }), ended, linear('trigger-T1', 'ENG-1'))
    s.put(ticket('T2', { title: 'Two', ended: endOf('dropped', 2) }), ended, linear('trigger-T2', 'ENG-2'))
    s.put(ticket('T3', { title: 'Three', ended: endOf('stopped', 2, 'human') }), ended, linear('trigger-T3', 'ENG-3'))
    s.round(at(5))
    s.round(at(125))
    expect(s.sent.map(m => m.text)).toEqual(['Finished: 3 tickets\nLinear ENG-1 "One" was closed without merging\nLinear ENG-2 "Two" was dropped: nothing to do\nLinear ENG-3 "Three" was stopped by a person'])
  })

  it('does not summarize an ended ticket again when it changes after its batch closed', () => {
    const s = setup()
    started(s)
    s.put(login({ ended: endOf('completed', 2) }), ended, eng1)
    s.round(at(5))
    s.round(at(125))
    s.put(login({ ended: endOf('completed', 2), updatedAt: iso(200) }), ended, eng1)
    s.round(at(200))
    s.round(at(400))
    expect(s.sent).toHaveLength(1)
    expect(s.ctx.state.get(KEYS.batch)).toBeUndefined()
  })

  it('groups the sub-issues of an epic under it, with a count in the summary', () => {
    const s = setup()
    started(s)
    const parentText = 'Parent: ENG-10 https://linear.app/x/issue/ENG-10\nSub-issues: ENG-11 (open)\n\nbody'
    const sub = (id: string, identifier: string) => linear(`trigger-${id}`, identifier, { issue: `i-${identifier}`, parent: 'i-ENG-10' }, parentText)
    s.put(ticket('T1', { title: 'ENG-11: Add form', updatedAt: iso(1) }), working, sub('T1', 'ENG-11'))
    s.put(ticket('T2', { title: 'Fix footer', updatedAt: iso(2) }), working, linear('trigger-T2', 'ENG-20'))
    s.put(ticket('T3', { title: 'ENG-12: Wire API', updatedAt: iso(3) }), working, sub('T3', 'ENG-12'))
    s.round(at(5))
    s.round(at(125))
    expect(s.sent.map(m => m.text)).toEqual(['Started: 3 tickets\nEpic ENG-10:\n  Linear ENG-11 "Add form"\n  Linear ENG-12 "Wire API"\nLinear ENG-20 "Fix footer"'])
    s.put(ticket('T0', { title: 'ENG-10: Login revamp', updatedAt: iso(140) }), working, linear('trigger-T0', 'ENG-10', { issue: 'i-ENG-10' }))
    s.round(at(140))
    s.round(at(260))
    expect(s.sent.at(-1)?.text).toBe('Started: 1 ticket\nEpic ENG-10 "Login revamp":')
    s.threads.set('github:11', { url: 'https://github.com/o/r/pull/11' })
    s.put(ticket('T1', { title: 'ENG-11: Add form', ended: endOf('merged', 301), follows: [{ thread: 'github:11', own: true }], updatedAt: iso(301) }), ended, sub('T1', 'ENG-11'))
    s.put(ticket('T2', { title: 'Fix footer', ended: endOf('merged', 302), updatedAt: iso(302) }), ended, linear('trigger-T2', 'ENG-20'))
    s.put(ticket('T3', { title: 'ENG-12: Wire API', ended: endOf('closed', 303), updatedAt: iso(303) }), ended, sub('T3', 'ENG-12'))
    s.put(ticket('T0', { title: 'ENG-10: Login revamp', ended: endOf('completed', 304), updatedAt: iso(304) }), ended, linear('trigger-T0', 'ENG-10', { issue: 'i-ENG-10' }))
    s.round(at(310))
    s.round(at(430))
    expect(s.sent.at(-1)?.text).toBe([
      'Finished: 4 tickets',
      'Epic ENG-10 "Login revamp" is done, 1 of 2 sub-issues merged',
      '  Linear ENG-11 "Add form" is merged: https://github.com/o/r/pull/11',
      '  Linear ENG-12 "Wire API" was closed without merging',
      'Linear ENG-20 "Fix footer" is merged',
    ].join('\n'))
  })

  it('still posts a question, block or failure at once, per ticket, while the ticket is in a batch', () => {
    const s = setup()
    startTwo(s)
    s.put(login({ attention: { id: 'a1', question: 'Which repo?' }, updatedAt: iso(70) }), question, eng1)
    s.put(footer({ assignments: [report('No access', iso(71))], updatedAt: iso(71) }), blocked, eng2)
    s.round(at(75))
    expect(s.sent.map(m => [m.id, m.channel.thread])).toEqual([
      ['signal:notice:T1:attention:a1', `signal:${internalA}:ticket:T1`],
      [`signal:notice:T2:blocked:${iso(71)}`, `signal:${internalA}:ticket:T2`],
    ])
    s.put(login({ assignments: [report('Tests crash', iso(80))], updatedAt: iso(80) }), failed, eng1)
    s.round(at(80))
    expect(s.sent.at(-1)?.id).toBe(`signal:notice:T1:failed:${iso(80)}`)
    s.round(at(180))
    expect(s.sent.at(-1)?.id).toBe(startId(iso(5), START_12))
  })

  it('sends a partial summary after batchMaxHours while tickets still run, and the batch goes on', () => {
    const s = setup()
    startTwo(s)
    s.round(at(180))
    s.put(login({ ended: endOf('completed', 200), updatedAt: iso(200) }), ended, eng1)
    s.round(at(200))
    s.round(at(200 + 4 * H - 1))
    expect(s.sent).toHaveLength(1)
    s.round(at(200 + 4 * H))
    expect(s.sent.at(-1)).toEqual({ id: summaryId(iso(5), '1 of 2 done, still running: Linear ENG-2 "Fix footer"\nLinear ENG-1 "Fix login" is done', ['T1', iso(200)]), channel: batchChannel,
      text: '1 of 2 done, still running: Linear ENG-2 "Fix footer"\nLinear ENG-1 "Fix login" is done', kind: 'notice' })
    s.round(at(200 + 9 * H))
    expect(s.sent).toHaveLength(2)
    s.put(footer({ ended: endOf('completed', 10 * H), updatedAt: iso(10 * H) }), ended, eng2)
    s.round(at(10 * H))
    s.round(at(10 * H + 120))
    expect(s.sent.at(-1)?.id).toBe(summaryId(iso(5), 'Finished: 2 tickets (1 reported earlier)\nLinear ENG-2 "Fix footer" is done', ['T2', iso(10 * H)]))
    expect(s.sent.at(-1)?.text).toBe('Finished: 2 tickets (1 reported earlier)\nLinear ENG-2 "Fix footer" is done')
  })

  it('posts no ended notice for a Signal request but lists it in the start and summary messages', () => {
    const s = setup()
    started(s)
    s.put(ticket('T1'), working, signalTrigger('trigger-T1'))
    s.round(at(5))
    s.round(at(125))
    s.put(ticket('T1', { ended: endOf('merged', 200), follows: [{ thread: 'github:12', own: true, closed: { at: iso(199), outcome: 'merged' } }], updatedAt: iso(200) }), ended, signalTrigger('trigger-T1'))
    s.round(at(200))
    expect(s.sent).toHaveLength(1)
    s.round(at(320))
    expect(s.sent.map(m => [m.text, m.channel])).toEqual([
      ['Started: 1 ticket\nSignal request "Fix login"', batchChannel],
      ['Finished: 1 ticket\nSignal request "Fix login" is merged', batchChannel],
    ])
  })

  it('reuses the message id after a crash between notify and the state write, so the outbox drops the repeat', () => {
    const s = setup()
    startTwo(s)
    const outbox = new Map<string, OutboundMessage>()
    s.ctx.notify = message => { s.sent.push(message); if (!outbox.has(message.id)) outbox.set(message.id, message) }
    const crashed = (now: Date) => {
      const before = structuredClone(s.ctx.store)
      s.round(now)
      s.ctx.store.clear()
      for (const [k, v] of before) s.ctx.store.set(k, v)
      s.round(now)
    }
    crashed(at(180))
    s.put(login({ ended: endOf('completed', 200), updatedAt: iso(200) }), ended, eng1)
    s.put(footer({ ended: endOf('completed', 201), updatedAt: iso(201) }), ended, eng2)
    s.round(at(201))
    crashed(at(321))
    const start = startId(iso(5), START_12)
    const summary = summaryId(iso(5), 'Finished: 2 tickets\nLinear ENG-1 "Fix login" is done\nLinear ENG-2 "Fix footer" is done', ['T1', iso(200)], ['T2', iso(201)])
    expect(s.sent.map(m => m.id)).toEqual([start, start, summary, summary])
    expect(s.sent[0]?.text).toBe(s.sent[1]?.text)
    expect(s.sent[2]?.text).toBe(s.sent[3]?.text)
    expect([...outbox.keys()]).toEqual([start, summary])
  })

  it('gives a replay with different content a new id, so the outbox does not drop it', () => {
    const s = setup()
    startTwo(s)
    const outbox = new Map<string, OutboundMessage>()
    s.ctx.notify = message => { s.sent.push(message); if (!outbox.has(message.id)) outbox.set(message.id, message) }
    const before = structuredClone(s.ctx.store)
    s.round(at(180))
    s.ctx.store.clear()
    for (const [k, v] of before) s.ctx.store.set(k, v)
    s.put(ticket('T3', { title: 'Fix header', updatedAt: iso(170) }), working, linear('trigger-T3', 'ENG-3'))
    s.round(at(180))
    s.round(at(300))
    expect(s.sent.map(m => m.id)).toEqual([startId(iso(5), START_12), startId(iso(5), 'Started: 3 tickets\nLinear ENG-1 "Fix login"\nLinear ENG-2 "Fix footer"\nLinear ENG-3 "Fix header"')])
    expect([...outbox.values()].map(m => m.text)).toEqual(['Started: 2 tickets\nLinear ENG-1 "Fix login"\nLinear ENG-2 "Fix footer"',
      'Started: 3 tickets\nLinear ENG-1 "Fix login"\nLinear ENG-2 "Fix footer"\nLinear ENG-3 "Fix header"'])
  })

  it('continues the batch after a restart', () => {
    const first = setup()
    started(first)
    first.put(login(), working, eng1)
    first.round(at(5))
    const s = setup(first.ctx.store)
    s.put(login(), working, eng1)
    s.put(footer(), working, eng2)
    s.round(at(60))
    s.round(at(180))
    expect(s.sent.map(m => [m.id, m.text])).toEqual([[startId(iso(5), START_12), 'Started: 2 tickets\nLinear ENG-1 "Fix login"\nLinear ENG-2 "Fix footer"']])
  })

  it('reports the final outcome once when a ticket resumes and ends again within the open batch', () => {
    const s = setup()
    startTwo(s)
    s.round(at(180))
    s.put(login({ ended: endOf('closed', 200), updatedAt: iso(200) }), ended, eng1)
    s.round(at(200))
    s.put(login({ updatedAt: iso(250) }), queued, eng1)
    s.round(at(250))
    s.put(footer({ ended: endOf('completed', 260), updatedAt: iso(260) }), ended, eng2)
    s.round(at(260))
    s.round(at(600))
    expect(s.sent).toHaveLength(1)
    s.threads.set('github:12', { url: 'https://github.com/o/r/pull/12' })
    s.put(login({ ended: endOf('merged', 700), follows: [{ thread: 'github:12', own: true }], updatedAt: iso(700) }), ended, eng1)
    s.round(at(700))
    s.round(at(820))
    expect(s.sent.slice(1).map(m => [m.id, m.text])).toEqual([[summaryId(iso(5), 'Finished: 2 tickets\nLinear ENG-1 "Fix login" is merged: https://github.com/o/r/pull/12\nLinear ENG-2 "Fix footer" is done', ['T1', iso(700)], ['T2', iso(260)]),
      'Finished: 2 tickets\nLinear ENG-1 "Fix login" is merged: https://github.com/o/r/pull/12\nLinear ENG-2 "Fix footer" is done']])
    s.round(at(2000))
    expect(s.sent).toHaveLength(2)
  })

  it('holds back a ticket resumed after its summary until it ends again', () => {
    const s = setup()
    started(s)
    s.put(login(), working, eng1)
    s.round(at(5))
    s.put(login({ ended: endOf('closed', 10), updatedAt: iso(10) }), ended, eng1)
    s.round(at(10))
    s.round(at(130))
    expect(s.sent.map(m => m.text)).toEqual(['Finished: 1 ticket\nLinear ENG-1 "Fix login" was closed without merging'])
    s.put(login({ updatedAt: iso(200) }), queued, eng1)
    s.round(at(200))
    s.put(login({ updatedAt: iso(210) }), working, eng1)
    s.round(at(210))
    s.round(at(330))
    s.round(at(5 * H))
    expect(s.sent.map(m => m.text)).toEqual(['Finished: 1 ticket\nLinear ENG-1 "Fix login" was closed without merging', 'Started: 1 ticket\nLinear ENG-1 "Fix login"'])
    s.put(login({ ended: endOf('completed', 6 * H), updatedAt: iso(6 * H) }), ended, eng1)
    s.round(at(6 * H))
    s.round(at(6 * H + 120))
    expect(s.sent.at(-1)).toEqual({ id: summaryId(iso(210), 'Finished: 1 ticket\nLinear ENG-1 "Fix login" is done', ['T1', iso(6 * H)]), channel: batchChannel,
      text: 'Finished: 1 ticket\nLinear ENG-1 "Fix login" is done', kind: 'notice' })
  })

  it('drops a ticket that no longer exists, so it cannot hold the batch open', () => {
    const s = setup()
    startTwo(s)
    s.round(at(180))
    s.put(login({ ended: endOf('completed', 200), updatedAt: iso(200) }), ended, eng1)
    s.round(at(200))
    s.ctx.ticketStore.delete('T2')
    s.round(at(320))
    expect(s.sent.at(-1)).toEqual({ id: summaryId(iso(5), 'Finished: 1 ticket\nLinear ENG-1 "Fix login" is done', ['T1', iso(200)]), channel: batchChannel,
      text: 'Finished: 1 ticket\nLinear ENG-1 "Fix login" is done', kind: 'notice' })
    expect(s.ctx.state.get(KEYS.batch)).toBeUndefined()
  })

  it('keeps an ended ticket that vanishes before its summary, and still reports it', () => {
    const s = setup()
    startTwo(s)
    s.round(at(180))
    s.put(login({ ended: endOf('completed', 200), updatedAt: iso(200) }), ended, eng1)
    s.put(footer({ ended: endOf('merged', 201), updatedAt: iso(201) }), ended, eng2)
    s.round(at(201))
    s.ctx.ticketStore.delete('T1')
    s.ctx.ticketStore.delete('T2')
    s.round(at(321))
    expect(s.sent.at(-1)?.text).toBe('Finished: 2 tickets\nLinear ENG-1 "Fix login" is done\nLinear ENG-2 "Fix footer" is merged')
    expect(s.ctx.state.get(KEYS.batch)).toBeUndefined()
  })

  it('reports a replaced end in the next partial summary, even when the text is the same', () => {
    const s = setup()
    startTwo(s)
    s.round(at(180))
    s.put(login({ ended: endOf('completed', 200), updatedAt: iso(200) }), ended, eng1)
    s.round(at(200))
    s.round(at(200 + 4 * H))
    expect(s.sent).toHaveLength(2)
    s.put(login({ ended: endOf('completed', 5 * H), updatedAt: iso(5 * H) }), ended, eng1)
    s.round(at(5 * H))
    s.round(at(9 * H))
    const text = '1 of 2 done, still running: Linear ENG-2 "Fix footer"\nLinear ENG-1 "Fix login" is done'
    expect(s.sent.slice(1).map(m => [m.id, m.text])).toEqual([
      [summaryId(iso(5), text, ['T1', iso(200)]), text],
      [summaryId(iso(5), text, ['T1', iso(5 * H)]), text],
    ])
  })

  it('gives different text a different id and the same text the same id', () => {
    const s = setup()
    started(s)
    const sub = (id: string, identifier: string) => linear(`trigger-${id}`, identifier, { issue: `i-${identifier}`, parent: 'i-ENG-10' }, 'Parent: ENG-10 https://linear.app/x\n\nx')
    s.put(ticket('T1', { title: 'One' }), working, sub('T1', 'ENG-11'))
    s.round(at(5))
    s.round(at(125))
    s.put(ticket('T0', { title: 'Epic', updatedAt: iso(130) }), working, linear('trigger-T0', 'ENG-10', { issue: 'i-ENG-10' }))
    s.round(at(130))
    s.round(at(250))
    expect(s.sent.map(m => m.text)).toEqual(['Started: 1 ticket\nEpic ENG-10:\n  Linear ENG-11 "One"', 'Started: 1 ticket\nEpic ENG-10 "Epic":'])
    expect(s.sent.map(m => m.id)).toEqual(s.sent.map(m => startId(iso(5), m.text)))
  })

  it('lists only the tickets earlier partial summaries did not report in the final summary', () => {
    const s = setup()
    started(s)
    for (const [id, n] of [['T1', 1], ['T2', 2], ['T3', 3]] as const) s.put(ticket(id, { title: `Task ${n}`, updatedAt: iso(n) }), working, linear(`trigger-${id}`, `ENG-${n}`))
    s.round(at(5))
    s.round(at(125))
    s.put(ticket('T1', { title: 'Task 1', ended: endOf('completed', 200), updatedAt: iso(200) }), ended, linear('trigger-T1', 'ENG-1'))
    s.put(ticket('T2', { title: 'Task 2', ended: endOf('merged', 201), updatedAt: iso(201) }), ended, linear('trigger-T2', 'ENG-2'))
    s.round(at(201))
    s.round(at(201 + 4 * H))
    expect(s.sent.at(-1)?.text).toBe('2 of 3 done, still running: Linear ENG-3 "Task 3"\nLinear ENG-1 "Task 1" is done\nLinear ENG-2 "Task 2" is merged')
    s.put(ticket('T3', { title: 'Task 3', ended: endOf('closed', 5 * H), updatedAt: iso(5 * H) }), ended, linear('trigger-T3', 'ENG-3'))
    s.round(at(5 * H))
    s.round(at(5 * H + 120))
    expect(s.sent.at(-1)?.text).toBe('Finished: 3 tickets (2 reported earlier)\nLinear ENG-3 "Task 3" was closed without merging')
  })

  it('posts the start message at the latest five settle windows after the first pending start', () => {
    const s = setup()
    started(s)
    for (let i = 0; i < 12; i++) {
      s.put(ticket(`T${i}`, { title: `Task ${i}`, updatedAt: iso(5 + i * 60) }), working, linear(`trigger-T${i}`, `ENG-${i}`))
      s.round(at(5 + i * 60))
    }
    expect(s.sent.map(m => m.text.split('\n')[0])).toEqual(['Started: 11 tickets'])
    expect(s.sent[0]?.text.split('\n').at(-1)).toBe('Linear ENG-10 "Task 10"')
    s.round(at(5 + 11 * 60 + 119))
    expect(s.sent).toHaveLength(1)
    s.round(at(5 + 11 * 60 + 120))
    expect(s.sent.map(m => m.text)).toEqual([expect.stringMatching(/^Started: 11 tickets/), 'Started: 1 ticket\nLinear ENG-11 "Task 11"'])
  })

  it('stores one batch record', () => {
    const s = setup()
    startTwo(s)
    expect(s.ctx.state.get(KEYS.batch)).toEqual({ id: iso(5), lastStart: iso(60), tickets: [
      { id: 'T1', origin: 'Linear ENG-1', title: 'ENG-1: Fix login', started: iso(5) },
      { id: 'T2', origin: 'Linear ENG-2', title: 'Fix footer', started: iso(60) },
    ] })
  })
})

describe('health notices', () => {
  const healthChannel = { source: 'signal', thread: `signal:${internalA}:health`, address: { group: internalA } }

  it('announces a dependency error after the grace and its recovery once', () => {
    const s = setup()
    s.health.github = { state: 'error', detail: 'token expired' }
    s.round(T0)
    s.round(at(59))
    expect(s.sent).toEqual([])
    s.round(at(60))
    expect(s.sent).toEqual([{ id: `signal:health:github:error:${T0.toISOString()}`, channel: healthChannel, text: 'dsh: github is failing: token expired', kind: 'notice' }])
    s.round(at(61))
    expect(s.sent).toHaveLength(1)
    s.health.github = { state: 'ready', detail: '' }
    s.round(at(120))
    expect(s.sent.at(-1)).toEqual({ id: `signal:health:github:ok:${T0.toISOString()}`, channel: healthChannel, text: 'dsh: github works again.', kind: 'notice' })
    s.round(at(121))
    expect(s.sent).toHaveLength(2)
    expect(s.ctx.state.get(KEYS.health('github'))).toEqual({ state: 'ok' })
  })

  it('covers sync entries', () => {
    const s = setup()
    s.health['sync:lkshrk/example'] = { state: 'error', detail: 'clone failed' }
    s.round(T0)
    s.round(at(60))
    expect(s.sent.map(m => m.text)).toEqual(['dsh: sync:lkshrk/example is failing: clone failed'])
  })

  it('caps the detail at 300 characters', () => {
    const s = setup()
    s.health.github = { state: 'error', detail: 'x'.repeat(301) }
    s.round(T0)
    s.round(at(60))
    expect(s.sent[0]?.text).toBe(`dsh: github is failing: ${'x'.repeat(299)}…`)
    s.health.github = { state: 'ready', detail: '' }
    s.round(at(61))
    s.health.github = { state: 'error', detail: 'y'.repeat(300) }
    s.round(at(62))
    s.round(at(122))
    expect(s.sent.at(-1)?.text).toBe(`dsh: github is failing: ${'y'.repeat(300)}`)
  })

  it('cuts the detail by code point, never inside an emoji', () => {
    const s = setup()
    s.health.github = { state: 'error', detail: `${'x'.repeat(298)}😀😀z` }
    s.round(T0)
    s.round(at(60))
    const detail = s.sent[0]?.text.slice('dsh: github is failing: '.length) ?? ''
    expect(detail).toBe(`${'x'.repeat(298)}😀…`)
    expect([...detail]).toHaveLength(300)
    expect(detail.isWellFormed()).toBe(true)
  })

  it('stays quiet about an error that clears within the grace, its own entry, and starting or paused', () => {
    const s = setup()
    s.health.github = { state: 'error', detail: 'blip' }
    s.health.signal = { state: 'error', detail: 'hub down' }
    s.round(T0)
    s.health.github = { state: 'ready', detail: '' }
    s.round(at(30))
    expect(s.ctx.state.get(KEYS.health('github'))).toEqual({ state: 'ok' })
    s.health.github = { state: 'error', detail: 'again' }
    s.round(at(40))
    s.health.github = { state: 'starting', detail: '' }
    s.round(at(50))
    s.health.github = { state: 'paused', detail: '' }
    s.round(at(60))
    expect(s.ctx.state.get(KEYS.health('github'))).toEqual({ state: 'error', since: at(40).toISOString(), notified: false })
    s.round(at(200))
    expect(s.sent).toEqual([])
    expect(s.ctx.state.get(KEYS.health('signal'))).toBeUndefined()
  })

  it('ignores host-internal entries', () => {
    const s = setup()
    expect(HOST_HEALTH_ENTRIES).toEqual(expect.arrayContaining(['reply', 'relay', 'assessment', 'notice', 'runtime', 'evals', 'models', 'worker', 'launch', 'delivery', 'archive', 'signal']))
    s.health.reply = { state: 'error', detail: 'x' }
    s.health.runtime = { state: 'error', detail: 'x' }
    s.health.launch = { state: 'error', detail: 'x' }
    s.health.delivery = { state: 'error', detail: 'x' }
    s.health.archive = { state: 'error', detail: 'x' }
    s.round(T0)
    s.round(at(600))
    expect(s.sent).toEqual([])
  })
})

describe('switches and old hosts', () => {
  it('marks a notified ticket ended with digests off, so prune drops its record after the horizon', () => {
    const s = setup()
    s.round(T0, quiet)
    s.put(ticket('T1', { assignments: [report('No access', iso(5))], updatedAt: iso(5) }), blocked)
    s.put(ticket('T2', { updatedAt: iso(6) }), working)
    s.round(at(6), quiet)
    s.put(ticket('T1', { ended: endOf('stopped', 100), updatedAt: iso(100) }), ended)
    s.put(ticket('T2', { ended: endOf('completed', 101), updatedAt: iso(101) }), ended)
    s.round(at(101), quiet)
    expect(s.ctx.state.get<NotifiedRecord>(KEYS.notified('T1'))).toEqual({ keys: [`blocked:${iso(5)}`], ended: iso(100) })
    expect(s.ctx.state.get(KEYS.notified('T2'))).toBeUndefined()
    prune(s.ctx, at(100 + 15 * 24 * H))
    expect(s.ctx.state.get(KEYS.notified('T1'))).toBeUndefined()
  })

  it('posts nothing with every switch off, but keeps the ticket cursor moving', () => {
    const s = setup()
    const off = SignalConfigSchema.parse({ ...quiet, notifyTickets: false, notifyHealth: false })
    s.round(T0, off)
    s.put(ticket('T1', { attention: { id: 'a1', question: 'q' }, updatedAt: iso(1) }), question)
    s.health.github = { state: 'error', detail: 'x' }
    s.round(at(1), off)
    s.round(at(600), off)
    expect(s.sent).toEqual([])
    expect(s.ctx.state.get(KEYS.ticketCursor)).toEqual({ at: iso(1), id: 'T1' })
    expect(s.ctx.state.get(KEYS.batch)).toBeUndefined()
    expect(s.ctx.state.get(KEYS.notified('T1'))).toBeUndefined()
    expect(s.ctx.state.get(KEYS.health('github'))).toBeUndefined()
  })

  it('posts no question, block or failure while notifyTickets is off, but still the digests with notifyProgress', () => {
    const s = setup()
    const off = SignalConfigSchema.parse({ ...config, notifyTickets: false })
    s.round(T0, off)
    s.put(ticket('T1', { updatedAt: iso(5) }), working)
    s.round(at(5), off)
    s.put(ticket('T1', { attention: { id: 'a1', question: 'q' }, updatedAt: iso(10) }), question)
    s.put(ticket('T2', { assignments: [report('No access', iso(11))], updatedAt: iso(11) }), blocked)
    s.round(at(200), off)
    s.put(ticket('T1', { assignments: [report('Tests crash', iso(300))], updatedAt: iso(300) }), failed)
    s.round(at(300), off)
    s.round(at(400), off)
    expect(s.sent.map(m => m.text)).toEqual(['Started: 2 tickets\nLinear ENG-12 "Fix login"\nLinear ENG-12 "Fix login"'])
  })

  it('posts questions, blocks and failures but no digest and keeps no batch with notifyProgress off', () => {
    const s = setup()
    s.round(T0, quiet)
    s.put(ticket('T1', { updatedAt: iso(5) }), working)
    s.put(ticket('T2', { updatedAt: iso(6) }), working)
    s.round(at(6), quiet)
    s.put(ticket('T1', { attention: { id: 'a1', question: 'Which repo?' }, updatedAt: iso(10) }), question)
    s.put(ticket('T2', { assignments: [report('No access', iso(11))], updatedAt: iso(11) }), blocked)
    s.round(at(200), quiet)
    s.put(ticket('T1', { assignments: [report('Tests crash', iso(300))], updatedAt: iso(300) }), failed)
    s.round(at(300), quiet)
    s.put(ticket('T1', { ended: endOf('stopped', 400), updatedAt: iso(400) }), ended)
    s.put(ticket('T2', { ended: endOf('completed', 401), updatedAt: iso(401) }), ended)
    s.round(at(401), quiet)
    s.round(at(5 * H), quiet)
    expect(s.sent.map(m => m.id)).toEqual(['signal:notice:T1:attention:a1', `signal:notice:T2:blocked:${iso(11)}`, `signal:notice:T1:failed:${iso(300)}`])
    expect(s.ctx.state.get(KEYS.batch)).toBeUndefined()
    expect(s.ctx.state.get(KEYS.ticketCursor)).toEqual({ at: iso(401), id: 'T2' })
  })

  it('drops a batch stored before the upgrade without posting it, and does not replay it when notifyProgress is turned on later', () => {
    const first = setup()
    started(first)
    first.put(ticket('T1', { updatedAt: iso(5) }), working)
    first.round(at(5))
    expect(first.ctx.state.get(KEYS.batch)).toBeDefined()
    const s = setup(first.ctx.store)
    s.put(ticket('T1', { updatedAt: iso(5) }), working)
    s.round(at(600), quiet)
    s.put(ticket('T1', { ended: endOf('completed', 700), updatedAt: iso(700) }), ended)
    s.round(at(700), quiet)
    s.round(at(1000), quiet)
    expect(s.sent).toEqual([])
    expect(s.ctx.state.get(KEYS.batch)).toBeUndefined()
    s.round(at(1100))
    s.round(at(2000))
    expect(s.sent).toEqual([])
    expect(s.ctx.state.get(KEYS.batch)).toBeUndefined()
    s.put(ticket('T2', { title: 'Fix footer', updatedAt: iso(2100) }), working)
    s.round(at(2100))
    s.round(at(2300))
    expect(s.sent.map(m => m.text)).toEqual(['Started: 1 ticket\nLinear ENG-12 "Fix footer"'])
    expect(s.ctx.state.get(KEYS.progressOff)).toBeUndefined()
  })

  it('skips what the host does not offer', () => {
    const s = setup()
    delete s.ctx.tickets.changed
    delete s.ctx.health
    expect(() => s.round(T0)).not.toThrow()
    expect(s.sent).toEqual([])
  })
})

describe('a question answered elsewhere', () => {
  const asked = (inputs: Ticket['inputs'] = [], seconds = 2, overrides: Partial<Ticket> = {}) => ticket('T1', {
    attention: { id: 'a1', question: 'Which repo?' }, assignments: [{ report: { state: 'waiting', summary: 's', at: iso(2) } }], inputs, updatedAt: iso(seconds), ...overrides })
  const input = (triggerId: string, seconds: number) => ({ kind: 'trigger', triggerId, at: iso(seconds), human: true as const })
  const says = (s: ReturnType<typeof setup>, id: string, source: string, text: string, overrides: Partial<Trigger> = {}) =>
    s.triggers.set(id, { ...linearTrigger(id), source, text, at: iso(7), ...overrides })
  const texts = (s: ReturnType<typeof setup>) => s.sent.slice(1).map(m => m.text)
  const asking = () => {
    const s = setup()
    started(s)
    s.put(asked(), question)
    s.round(at(5), quiet)
    expect(s.sent).toHaveLength(1)
    return s
  }

  it('says once where and what the first answer was, in the thread of the question', () => {
    const s = asking()
    says(s, 'p1', 'linear', 'Use\n\nthe web repo')
    says(s, 'p2', 'linear', 'No, the API repo')
    s.put(asked([input('p1', 6)], 6), question)
    s.round(at(10), quiet)
    s.put(asked([input('p1', 6), input('p2', 12)], 12), question)
    s.round(at(15), quiet)
    s.put(asked([input('p1', 6), input('p2', 12)], 16, { attention: undefined }), working)
    s.round(at(20), quiet)
    expect(texts(s)).toEqual(['Linear ENG-12 "Fix login": the question was answered in Linear:\nUse the web repo'])
    expect(s.sent[1]).toMatchObject({ id: 'signal:notice:T1:answered:a1', channel: s.sent[0]!.channel, ticketId: 'T1' })
  })

  it('says so when the worker already cleared the question', () => {
    const s = asking()
    says(s, 'p1', 'linear', 'web')
    s.put(asked([input('p1', 6)], 7, { attention: undefined }), working)
    s.round(at(10), quiet)
    expect(texts(s)).toHaveLength(1)
  })

  it('says nothing after an answer in Signal, even when a later one comes from Linear', () => {
    const s = asking()
    says(s, 'p1', 'signal', 'web')
    says(s, 'p2', 'linear', 'api')
    s.put(asked([input('p1', 6), input('p2', 7)], 7), question)
    s.round(at(10), quiet)
    s.round(at(15), quiet)
    expect(texts(s)).toEqual([])
  })

  it('does not take earlier messages, stops, bots, context or comments on its pull request for an answer', () => {
    const s = asking()
    says(s, 'early', 'linear', 'x')
    says(s, 'stop', 'linear', 'Stop requested in Linear.', { meta: { signal: 'stop' } })
    says(s, 'pull', 'github', 'nit', { threads: [{ source: 'github', id: '12' }] })
    says(s, 'bot', 'github', 'CI')
    says(s, 'context', 'linear', 'x')
    const { human: _, ...bot } = input('bot', 7)
    s.put(asked([input('early', 1), input('stop', 6), input('pull', 6), bot, { ...input('context', 8), context: true }], 8,
      { follows: [{ thread: 'github:12', own: true }] }), question)
    s.round(at(10), quiet)
    expect(texts(s)).toEqual([])
  })

  it('takes a comment on the pull request for the answer when the question was raised there', () => {
    const s = setup()
    started(s)
    const threads = [{ source: 'github', id: '12' }]
    says(s, 'review', 'github', 'why?', { threads })
    says(s, 'pull', 'github', 'Because', { threads })
    const raised = { attention: { id: 'a1', question: 'Which?', triggerId: 'review' }, follows: [{ thread: 'github:12', own: true }] }
    s.put(asked([], 2, raised), question)
    s.round(at(5), quiet)
    s.put(asked([input('pull', 6)], 6, raised), question)
    s.round(at(10), quiet)
    expect(texts(s)).toEqual([expect.stringMatching(/answered in GitHub:\nBecause$/)])
  })

  it('does not take a message written before the question, or within 5 seconds of it, for an answer', () => {
    const s = asking()
    says(s, 'before', 'linear', 'x', { at: iso(1) })
    says(s, 'close', 'linear', 'y', { at: iso(6.9) })
    s.put(asked([input('before', 8), input('close', 8)], 8), question)
    s.round(at(10), quiet)
    expect(texts(s)).toEqual([])
    says(s, 'p1', 'linear', 'web')
    s.put(asked([input('before', 8), input('close', 8), input('p1', 9)], 9), question)
    s.round(at(15), quiet)
    expect(texts(s)).toEqual([expect.stringMatching(/:\nweb$/)])
  })

  it('shows the comment of a new Linear session, and takes neither a delegation nor an empty message for an answer', () => {
    const s = asking()
    const text = 'Parent: ENG-1 https://linear.app/x\n\nUse web\n\n(ENG-12: Fix login)'
    says(s, 'delegated', 'linear', 'ENG-12: Fix login', { meta: { kind: 'session' } })
    says(s, 'chain', 'linear', 'ENG-12: Fix login', { meta: { kind: 'chain' } })
    says(s, 'empty', 'linear', ' ', { meta: { kind: 'prompt' } })
    says(s, 'comment', 'linear', text, { meta: { kind: 'session', comment: 'Use web' } })
    const none = [input('delegated', 8), input('chain', 8), input('empty', 8)]
    s.put(asked(none, 8), question)
    s.round(at(10), quiet)
    expect(texts(s)).toEqual([])
    s.put(asked([...none, input('comment', 9)], 9), question)
    s.round(at(15), quiet)
    expect(texts(s)).toEqual([expect.stringMatching(/:\nUse web$/)])
  })

  it('posts the question and its answer when both are there in one round', () => {
    const s = setup()
    started(s)
    says(s, 'p1', 'linear', 'web')
    s.put(asked([input('p1', 8)], 8), question)
    s.round(at(10), quiet)
    expect(s.sent.map(m => m.id)).toEqual(['signal:notice:T1:attention:a1', 'signal:notice:T1:answered:a1'])
  })

  it('cuts a long answer and forgets a question the worker withdrew', () => {
    const s = asking()
    says(s, 'p1', 'linear', 'x'.repeat(500))
    s.put(asked([input('p1', 6)], 6), question)
    s.round(at(10), quiet)
    expect(texts(s)[0]!.split('\n')[1]).toHaveLength(200)
    const other = asking()
    other.put(asked([], 6, { attention: undefined }), working)
    other.round(at(10), quiet)
    says(other, 'p1', 'linear', 'later', { at: iso(12) })
    other.put(asked([input('p1', 12)], 12, { attention: undefined }), working)
    other.round(at(15), quiet)
    expect(texts(other)).toEqual([])
  })
})

describe('a question still open after a reply', () => {
  const says = (s: ReturnType<typeof setup>, id: string, source: string, seconds: number) =>
    s.triggers.set(id, { ...linearTrigger(id), source, text: 'By the way', at: iso(seconds) })
  const input = (triggerId: string, seconds: number, read?: number | null) => ({ kind: 'trigger', triggerId, at: iso(seconds), human: true as const,
    ...read === undefined ? {} : { readAt: read === null ? null : iso(read) } })
  const open = (inputs: Ticket['inputs'], seconds: number, assignment: Partial<Ticket['assignments'][number]> = {}, overrides: Partial<Ticket> = {}) => ticket('T1', {
    attention: { id: 'a1', question: 'Which repo?' }, assignments: [{ report: { state: 'progress', summary: 's', at: iso(2) }, ...assignment }], inputs, updatedAt: iso(seconds), ...overrides })
  const asking = () => {
    const s = setup()
    started(s)
    s.put(open([], 2), question)
    s.round(at(5), quiet)
    expect(s.sent).toHaveLength(1)
    return s
  }
  const AGAIN = 'Question on Linear ENG-12 "Fix login" is still open:\nWhich repo?\n\nQuote this message to answer.'
  const keys = (s: ReturnType<typeof setup>) => s.sent.slice(1).map(m => m.id.replace('signal:notice:T1:', ''))

  it('shows it once more when the turn that read the reply ended, though no change is listed for that', () => {
    const s = asking()
    says(s, 'p1', 'signal', 10)
    s.put(open([input('p1', 10)], 10), question)
    s.round(at(10), quiet)
    s.put(open([input('p1', 10, null)], 11), question)
    s.round(at(11), quiet)
    s.put(open([input('p1', 10, 12)], 15, { report: { state: 'progress', summary: 'Noted', at: iso(15) }, idleAt: iso(3) }), question)
    s.round(at(15), quiet)
    expect(keys(s)).toEqual([])
    s.ctx.ticketStore.get('T1')!.assignments[0]!.idleAt = iso(20)
    s.round(at(20), quiet)
    expect(s.sent[1]).toEqual({ id: `signal:notice:T1:attention:a1:again:${iso(10)}`, channel: s.sent[0]!.channel, text: AGAIN, kind: 'notice', ticketId: 'T1' })
    s.round(at(25), quiet)
    s.put(open([input('p1', 10, 12)], 30, { idleAt: iso(29) }), question)
    s.round(at(30), quiet)
    expect(s.sent).toHaveLength(2)
    expect(s.counts.posted).toBe(2)
  })

  it('shows a question with a default again only once the worker waits', () => {
    const s = asking()
    says(s, 'p1', 'signal', 10)
    s.put(open([input('p1', 10, 11)], 12, { report: { state: 'progress', summary: 's', at: iso(12) } }), working)
    s.round(at(12), quiet)
    expect(keys(s)).toEqual([])
    s.put(open([input('p1', 10, 11)], 20, { report: { state: 'waiting', summary: 's', at: iso(20) } }), question)
    s.round(at(20), quiet)
    expect(keys(s)).toEqual([`attention:a1:again:${iso(10)}`])
  })

  it('waits for the last of several replies and repeats the question once for them, then again after a later one', () => {
    const s = asking()
    says(s, 'p1', 'linear', 10); says(s, 'p2', 'signal', 14); says(s, 'p3', 'linear', 31)
    s.put(open([input('p1', 10, 11), input('p2', 14, null)], 15, { idleAt: iso(15) }), question)
    s.round(at(15), quiet)
    expect(keys(s)).toEqual(['answered:a1'])
    s.put(open([input('p1', 10, 11), input('p2', 14, 16)], 20, { idleAt: iso(20) }), question)
    s.round(at(20), quiet)
    expect(keys(s)).toEqual(['answered:a1', `attention:a1:again:${iso(14)}`])
    s.put(open([input('p1', 10, 11), input('p2', 14, 16), input('p3', 31, 32)], 40, { idleAt: iso(40) }), question)
    s.round(at(40), quiet)
    expect(keys(s).slice(2)).toEqual([`answered:a1:${iso(14)}`, `attention:a1:again:${iso(31)}`])
  })

  it('does not repeat one the worker cleared or replaced, or whose ticket is gone', () => {
    const replied = [input('p1', 10, 11)]
    const cases: [(s: ReturnType<typeof setup>) => void, string[]][] = [
      [s => s.put(open(replied, 20, { idleAt: iso(20) }, { attention: undefined }), working), []],
      [s => s.put(open(replied, 20, { report: { state: 'progress', summary: 's', at: iso(19) }, idleAt: iso(20) }, { attention: { id: 'a2', question: 'Which branch?' } }), question), ['attention:a2']],
      [s => { s.ctx.ticketStore.clear() }, []],
    ]
    for (const [change, sent] of cases) {
      const s = asking()
      says(s, 'p1', 'signal', 10)
      s.put(open(replied, 12), question)
      s.round(at(12), quiet)
      change(s)
      s.round(at(20), quiet); s.round(at(25), quiet)
      expect(keys(s)).toEqual(sent)
      expect(s.ctx.state.get(KEYS.replied)).toBeUndefined()
    }
  })

  it('keeps quiet without a reply, and while notifyTickets is off', () => {
    const s = asking()
    s.put(open([], 20, { idleAt: iso(20) }), question)
    s.round(at(20), quiet)
    says(s, 'p1', 'signal', 21)
    s.put(open([input('p1', 21, 22)], 23), question)
    s.round(at(23), quiet)
    s.put(open([input('p1', 21, 22)], 30, { idleAt: iso(30) }), question)
    s.round(at(30), { ...quiet, notifyTickets: false })
    expect(keys(s)).toEqual([])
  })
})
