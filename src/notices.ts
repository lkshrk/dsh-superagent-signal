import { type Batch, flushBatch, loadBatch, observe } from './batch.ts'
import { HEALTH, SOURCE, groupInternalId, type SignalConfig } from './config.ts'
import { ticketThreadId } from './intake.ts'
import { originLabel, sourceName, subject } from './labels.ts'
import { KEYS, type NotifiedRecord } from './state.ts'
import type { ChannelRef, SourceContext, Ticket, TicketChange, TicketCursor, Trigger } from './types.ts'

export const NOTICE_INTERVAL_MS = 5000
export const HOST_HEALTH_ENTRIES: readonly string[] = ['reply', 'relay', 'assessment', 'notice', 'runtime', 'evals', 'models', 'worker', 'launch', 'delivery', 'archive', HEALTH]
const DETAIL_MAX = 300
const ANSWER_MAX = 200
/** Someone who saw the question writes later than this; less can be a message from before it, by a clock that is ahead. */
const ANSWER_AFTER_MS = 5000
const HOW_TO_ANSWER = '\n\nQuote this message to answer.'
const PAGE = 100
const KEPT_KEYS = 20

export interface NoticeCounts { posted: number }
export type NoticeKind = 'question' | 'blocked' | 'failed'
type HealthRecord = { state: 'error'; since: string; notified: boolean } | { state: 'ok' }

function latestReport(ticket: Ticket) {
  let latest: { summary: string; at: string } | undefined
  for (const { report } of ticket.assignments) if (report && (!latest || report.at > latest.at)) latest = report
  return latest
}

export function transitionOf(change: TicketChange): { key: string; kind: NoticeKind } | undefined {
  const { ticket, stage } = change
  if (stage.stage === 'person' && stage.action === 'answer') return ticket.attention ? { key: `attention:${ticket.attention.id}`, kind: 'question' } : undefined
  if (stage.stage === 'person' && (stage.action === 'blocked' || stage.action === 'failed')) {
    const report = latestReport(ticket)
    return report ? { key: `${stage.action}:${report.at}`, kind: stage.action } : undefined
  }
  return undefined
}

export function noticeText(kind: NoticeKind, ticket: Ticket, origin: string): string {
  const about = subject(ticket.title, origin)
  switch (kind) {
    case 'question': return `Question on ${about}:\n${ticket.attention?.question ?? ''}${HOW_TO_ANSWER}`
    case 'blocked': return `${about} is blocked:\n${latestReport(ticket)?.summary ?? ''}${HOW_TO_ANSWER}`
    case 'failed': return `${about} failed:\n${latestReport(ticket)?.summary ?? ''}${HOW_TO_ANSWER}`
  }
}

/** What a person wrote in a message; a delegated Linear Issue brings its description but no comment. */
function wrote({ source, meta, text }: Trigger): string {
  const opens = source === 'linear' && (meta.kind === 'session' || meta.kind === 'chain')
  const said = typeof meta.comment === 'string' ? meta.comment : opens ? '' : text
  return said.replace(/\s+/g, ' ').trim()
}
type Question = NonNullable<NotifiedRecord['question']>
interface Reply { source: string; text: string; at: string; readAt?: string | null }
/** The messages people sent the ticket after its question, or after the last one it was repeated for. One on a pull request it follows counts only when the question came from there. */
export function repliesTo(ctx: SourceContext, ticket: Ticket, question: Question): Reply[] {
  const replies: Reply[] = []
  const keysOf = (trigger: Trigger | undefined) => trigger?.threads.map(thread => `${thread.source}:${thread.id}`) ?? []
  const raisedOn = keysOf(ctx.triggers.get(question.raisedBy))
  const followed = (ticket.follows ?? []).map(follow => follow.thread).filter(thread => !raisedOn.includes(thread))
  for (const input of ticket.inputs ?? []) {
    if (input.kind !== 'trigger' || !input.human || input.context || input.at <= (question.repeatedFor ?? question.at)) continue
    const trigger = ctx.triggers.get(input.triggerId ?? '')
    if (!trigger || Date.parse(trigger.at) - Date.parse(question.at) < ANSWER_AFTER_MS || trigger.meta.signal === 'stop') continue
    const text = wrote(trigger)
    if (text && !keysOf(trigger).some(thread => followed.includes(thread))) replies.push({ source: trigger.source, text, at: input.at, readAt: input.readAt })
  }
  return replies
}

/** Whether a turn of the ticket's worker ended after it read a message. */
const turnEndedAfter = (ticket: Ticket, readAt: string | null | undefined) => !!readAt && ticket.assignments.some(({ idleAt, report }) =>
  (idleAt !== undefined && idleAt > readAt) || (report?.state === 'waiting' && report.at > readAt))

export function noticeRound(ctx: SourceContext, config: SignalConfig, now: Date, counts: NoticeCounts): void {
  const group = groupInternalId(config.groupId)
  if (group === undefined) return
  if (ctx.tickets.changed && ticketRound(ctx, ctx.tickets.changed, config, group, now, counts)) {
    if (config.notifyTickets) repeatQuestions(ctx, group, counts)
    if (config.notifyProgress) counts.posted += flushBatch(ctx, config, group, now)
  }
  if (config.notifyHealth && ctx.health) healthRound(ctx, ctx.health(), group, config.healthGraceSeconds, now, counts)
}

type Changed = NonNullable<SourceContext['tickets']['changed']>

function ticketRound(ctx: SourceContext, changed: Changed, config: SignalConfig, group: string, now: Date, counts: NoticeCounts): boolean {
  const stored = ctx.state.get<TicketCursor>(KEYS.ticketCursor)
  if (!stored) {
    ctx.state.set<TicketCursor>(KEYS.ticketCursor, { at: now.toISOString(), id: '' })
    return false
  }
  const offUntil = ctx.state.get<string>(KEYS.progressOff)
  let batch: Batch | undefined
  if (config.notifyProgress) batch = loadBatch(ctx)
  else if (ctx.state.get(KEYS.batch) !== undefined) ctx.state.set(KEYS.batch, undefined)
  // Re-read the whole last millisecond: a ticket with a smaller id may have been written there after the last read.
  let cursor: TicketCursor = { at: stored.at, id: '' }
  for (;;) {
    const page = changed(cursor, PAGE)
    for (const change of page.items) {
      if (config.notifyTickets) announce(ctx, change, group, counts)
      // Changes up to offUntil were read with digests off and must not start a batch.
      if (!config.notifyProgress) markEnded(ctx, change)
      else if (!(offUntil !== undefined && change.ticket.updatedAt <= offUntil)) batch = observe(ctx, batch, change, now)
    }
    if (batch) ctx.state.set(KEYS.batch, batch)
    cursor = page.next
    ctx.state.set(KEYS.ticketCursor, cursor)
    if (page.items.length < PAGE) {
      const until = config.notifyProgress ? (offUntil !== undefined && cursor.at > offUntil ? undefined : offUntil) : cursor.at
      if (until !== offUntil) ctx.state.set(KEYS.progressOff, until)
      return true
    }
  }
}

// Without digests no summary records the end, which prune needs to drop the record.
function markEnded(ctx: SourceContext, { ticket, stage }: TicketChange): void {
  if (stage.stage !== 'ended' || !ticket.ended) return
  const record = ctx.state.get<NotifiedRecord>(KEYS.notified(ticket.id))
  if (record && record.ended !== ticket.ended.at) ctx.state.set<NotifiedRecord>(KEYS.notified(ticket.id), { ...record, ended: ticket.ended.at })
}

function poster(ctx: SourceContext, ticket: Ticket, group: string, counts: NoticeCounts) {
  const trigger = ctx.triggers.get(ticket.origin.triggerId)
  const channel: ChannelRef = trigger?.source === SOURCE && trigger.channel
    ? trigger.channel
    : { source: SOURCE, thread: `${SOURCE}:${ticketThreadId(group, ticket.id)}`, address: { group } }
  const post = (key: string, text: string) => {
    ctx.notify({ id: `signal:notice:${ticket.id}:${key}`, channel, text, kind: 'notice', ticketId: ticket.id })
    counts.posted++
  }
  return { origin: originLabel(trigger), post }
}

const repliedTickets = (ctx: SourceContext) => ctx.state.get<string[]>(KEYS.replied) ?? []
function setReplied(ctx: SourceContext, id: string, replied: boolean): void {
  const others = repliedTickets(ctx).filter(other => other !== id)
  ctx.state.set(KEYS.replied, replied ? [...others, id] : others.length ? others : undefined)
}

/** Reads the tickets themselves, as dsh-superagent lists no change when a turn ends without a new report. */
function repeatQuestions(ctx: SourceContext, group: string, counts: NoticeCounts): void {
  for (const id of repliedTickets(ctx)) {
    const ticket = ctx.tickets.get(id)
    const record = ctx.state.get<NotifiedRecord>(KEYS.notified(id))
    const question = record?.question
    if (!ticket?.attention || !question || ticket.attention.id !== question.id) { setReplied(ctx, id, false); continue }
    const reply = repliesTo(ctx, ticket, question).at(-1)
    if (!reply || !turnEndedAfter(ticket, reply.readAt)) continue
    const { origin, post } = poster(ctx, ticket, group, counts)
    post(`attention:${question.id}:again:${reply.at}`, `Question on ${subject(ticket.title, origin)} is still open:\n${ticket.attention.question}${HOW_TO_ANSWER}`)
    ctx.state.set<NotifiedRecord>(KEYS.notified(id), { ...record, question: { ...question, repeatedFor: reply.at } })
    setReplied(ctx, id, false)
  }
}

function announce(ctx: SourceContext, change: TicketChange, group: string, counts: NoticeCounts): void {
  const { ticket } = change
  const transition = transitionOf(change)
  let record = ctx.state.get<NotifiedRecord>(KEYS.notified(ticket.id)) ?? { keys: [] }
  const fresh = transition && !record.keys.includes(transition.key) ? transition : undefined
  if (!fresh && !record.question) return
  const { origin, post } = poster(ctx, ticket, group, counts)
  const settle = () => {
    const { question, ...rest } = record
    if (!question) return
    const answer = repliedTickets(ctx).includes(ticket.id) ? undefined : repliesTo(ctx, ticket, question)[0]
    if (answer && answer.source !== SOURCE) {
      post(`answered:${question.id}${question.repeatedFor ? `:${question.repeatedFor}` : ''}`,
        `${subject(ticket.title, origin)}: the question was answered in ${sourceName(answer.source)}:\n${capped(answer.text, ANSWER_MAX)}`)
    }
    if (ticket.attention?.id !== question.id) {
      record = rest
      setReplied(ctx, ticket.id, false)
    } else if (answer) setReplied(ctx, ticket.id, true)
  }
  settle()
  if (fresh) {
    post(fresh.key, noticeText(fresh.kind, ticket, origin))
    record = { ...record, keys: [...record.keys, fresh.key].slice(-KEPT_KEYS) }
    const asked = latestReport(ticket)
    if (fresh.kind === 'question' && ticket.attention && asked) {
      record.question = { id: ticket.attention.id, at: asked.at, raisedBy: ticket.attention.triggerId ?? ticket.origin.triggerId }
      settle()
    }
  }
  ctx.state.set<NotifiedRecord>(KEYS.notified(ticket.id), record)
}

function capped(detail: string, max = DETAIL_MAX): string {
  const points = [...detail]
  return points.length > max ? `${points.slice(0, max - 1).join('')}…` : detail
}

function healthRound(ctx: SourceContext, entries: ReturnType<NonNullable<SourceContext['health']>>, group: string, graceSeconds: number, now: Date, counts: NoticeCounts): void {
  const channel: ChannelRef = { source: SOURCE, thread: `${SOURCE}:${group}:health`, address: { group } }
  const post = (id: string, text: string) => { ctx.notify({ id, channel, text, kind: 'notice' }); counts.posted++ }
  for (const [entry, health] of Object.entries(entries)) {
    if (HOST_HEALTH_ENTRIES.includes(entry)) continue
    const key = KEYS.health(entry)
    let record = ctx.state.get<HealthRecord>(key)
    if (health.state === 'error') {
      if (record?.state !== 'error') {
        record = { state: 'error', since: now.toISOString(), notified: false }
        ctx.state.set(key, record)
      }
      if (!record.notified && now.getTime() - Date.parse(record.since) >= graceSeconds * 1000) {
        post(`signal:health:${entry}:error:${record.since}`, `dsh: ${entry} is failing: ${capped(health.detail)}`)
        ctx.state.set<HealthRecord>(key, { ...record, notified: true })
      }
    } else if (health.state === 'ready' && record?.state === 'error') {
      if (record.notified) post(`signal:health:${entry}:ok:${record.since}`, `dsh: ${entry} works again.`)
      ctx.state.set<HealthRecord>(key, { state: 'ok' })
    }
  }
}
