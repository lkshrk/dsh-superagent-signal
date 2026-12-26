/** The parts of dsh-superagent's Source interface (src/sources/kind.ts, host.ts) this package uses, written out structurally. */
import type { z } from 'zod'

export type Localized = { zh: string; en: string }
export interface ThreadRef { source: string; id: string }
export interface ChannelRef { source: string; thread: string; address: Record<string, string> }
export interface Trigger {
  id: string
  source: string
  threads: ThreadRef[]
  actor: { source: string; id: string }
  human: boolean
  addressed?: 'mention' | 'direct'
  at: string
  text: string
  channel?: ChannelRef
  url?: string
  meta: Record<string, unknown>
}
export interface OutboundMessage { id: string; channel: ChannelRef; text: string; kind: 'acknowledgement' | 'reply' | 'notice'; ticketId?: string }
export type ReceiveResult = 'stored' | 'duplicate' | 'filtered'
export type ScopeResult = { listened: true; observed: boolean; row?: string } | { listened: false; reason: string }
export type Health = { state: 'starting' | 'ready' | 'paused' | 'error'; detail: string; at?: string }

export type TicketStage = { stage: 'person'; action: 'delivery' | 'answer' | 'review' | 'blocked' | 'failed' }
  | { stage: 'working'; action?: 'queued' } | { stage: 'idle' } | { stage: 'ended' }
export interface Follow { thread: string; own: boolean; closed?: { at: string; outcome: 'merged' | 'closed' } }
export interface Ticket {
  id: string
  title: string
  channels: ChannelRef[]
  origin: { triggerId: string; triggerIds: string[] }
  attention?: { id: string; question: string; triggerId?: string }
  inputs?: { kind: string; triggerId?: string; at: string; human?: true; context?: true; readAt?: string | null }[]
  ended?: { at: string; by: 'executor' | 'human'; outcome: 'completed' | 'merged' | 'closed' | 'dropped' | 'stopped'; reason?: string }
  assignments: { report?: { state: string; summary: string; at: string }; idleAt?: string }[]
  follows?: Follow[]
  updatedAt: string
}
export interface TicketCursor { at: string; id: string }
export interface TicketChange { ticket: Ticket; stage: TicketStage }
export interface Thread { meta: Record<string, unknown> }

type FieldBase = { key: string; label: Localized; hint?: Localized; advanced?: true; optional?: boolean }
export type FieldSpec =
  | FieldBase & { type: 'switch' }
  | FieldBase & { type: 'number'; min: number; max: number }
  | FieldBase & { type: 'text'; pattern?: string; readonly?: boolean }
  | FieldBase & { type: 'rows'; columns: { key: string; label: Localized; type: 'text'; pattern?: string; optional?: boolean }[] }
export interface AdmissionRowView { id: string; label: Localized | string; note: Localized; cells: { listedUnaddressed: boolean; unlistedAddressed: boolean; unlistedUnaddressed: boolean } }

export interface SourceContext {
  readonly deployment: { repository: string; repositories?: string[] }
  readonly ready: Promise<void>
  configured(): boolean
  config<C extends Record<string, unknown>>(kind: string): C | undefined
  receive(trigger: Trigger): ReceiveResult | Promise<ReceiveResult>
  /** Hosts before 0.3.0 have none. */
  admits?(actor: { id: string; human: boolean }): boolean
  state: {
    get<V>(key: string): V | undefined
    set<V>(key: string, value: V | undefined): void
    keys(prefix: string | { prefix: string }): string[]
  }
  threads: { get(id: string): Thread | undefined; describe(key: string, description: { label?: string; url?: string }): void }
  tickets: {
    get(id: string): Ticket | undefined
    open(): Ticket[]
    /** Hosts before 0.3.0 have none. */
    changed?(after: TicketCursor, limit: number): { items: TicketChange[]; next: TicketCursor }
    /** Hosts before 0.3.0 have none. */
    attachThread?(id: string, thread: ThreadRef): void
  }
  triggers: { get(id: string): Trigger | undefined }
  notify(message: OutboundMessage): void
  /** Hosts before 0.3.0 have none. */
  health?(): Readonly<Record<string, Readonly<Health>>>
  report(entry: string, health: Health): void
}
export interface SourceKind<C extends Record<string, unknown>> {
  kind: string
  title: Localized
  description: Localized
  schema: z.ZodType<C>
  accountFields?: readonly string[]
  fields: FieldSpec[]
  health: string[]
  scope?(input: { meta: Record<string, unknown> }, config: C): ScopeResult
  channel?: {
    allowed?(address: Record<string, string>, config: C): boolean
    send(host: unknown, message: OutboundMessage): Promise<'sent' | 'gone'>
    link(address: Record<string, string>): { url: string; label: Localized }
  }
  threadContext?: ThreadContext<C>
  find?(query: string): { threads: string[]; terms: string[] }
  policy?: {
    schema: z.ZodType<Record<string, unknown> & { allowed: { id: string; name?: string }[] }>
    fields: FieldSpec[]
    explicit: Localized
    unnamed?: { person: Localized; bot: Localized }
    rows?(config: Record<string, unknown>): AdmissionRowView[]
  }
}
/** dsh-superagent's `orchestrator` service, as a Source plugin uses it. */
export interface SourceHost {
  sources: { register(kind: object): () => void }
  context(kind: { kind: string; health: readonly string[] }): SourceContext
}

export type ImageMediaType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'
export interface ImageAttachmentRef { [key: string]: unknown }
/** The parts of dsh-agent's Agent that reading an image touches. */
export interface Agent {
  ctx: {
    get(name: 'attachments'): {
      imageLimits: { maxImageBytes: number; maxMessageImageBytes: number }
      saveImage(input: { data: Uint8Array; mediaType: ImageMediaType; name: string }): Promise<ImageAttachmentRef>
    } | undefined
    get(name: 'llm'): { resolveModelInfo(provider: string, model: string, signal?: AbortSignal): Promise<{ inputModalities?: string[] }> } | undefined
  }
  session: { requestHeader(): { config?: { provider?: string; model?: string } } | undefined }
  options: { provider?: string; model?: string }
}
export interface ContextMessage { id: string; from: string; at: string; text: string; bot?: true; deleted?: true; reply_to?: string }
export type ContextPartName = 'thread' | 'root' | 'parent'
export interface ContextPart { messages: ContextMessage[]; next?: string | undefined; body: Record<string, unknown>; status?: string }
export interface ThreadContext<C> {
  messageId(trigger: Trigger): string
  read(commands: unknown, trigger: Trigger, part: ContextPartName, cursor: string | undefined, config: C): Promise<ContextPart>
  images?(text: string): string[]
  image?(agent: Agent, commands: unknown, trigger: Trigger, message: { id: string; text: string }, key: string, stateDir: string,
    signal: AbortSignal): Promise<unknown>
}
