// A new selected saved account or auth change reaches every chat of an agent whose sessions share
// host credentials (agy's): idle ones stop now and start on it at their next send; one still
// running a turn finishes that turn on its current setup and says so in the chat, in one note it
// revises as the selection moves and removes once the turn ends or the selection returns.

import type { StructuredAgentSessionHost } from './structured-agent-session-host'
import { releaseIdleChatsOnOtherAccount } from './structured-agent-session-account-switch'
import {
  removeStructuredAgentSessionOrcaNote,
  writeStructuredAgentSessionOrcaNote
} from '../structured-agent-session-orca-note'
import {
  boundPayload,
  PROVIDER_FRAME_PAYLOAD_LIMITS
} from '../../agent-session-journal/item-lifecycle/journal-payload-bounds'
import { AGENT_SESSION_TURN_NOTICE_PRESENTATION } from '../../../../shared/agent-session/journal/agent-session-turn-notice'
import { readAgentJournalTurn } from '../../../../shared/agent-session/lifecycle/records/agent-session-turn-record'
import {
  AGENT_ACCOUNT_SWITCH_FRAME_KIND,
  agentAccountSwitchText,
  type AgentAccountSwitchNotice
} from '../../../../shared/native-chat/transcript/notices/agent-account-switch-notice'
import type { AgentJournalPlainStatusItem } from '../../../../shared/agent-session/journal/agent-session-journal-types'

type SwitchHost = Parameters<typeof releaseIdleChatsOnOtherAccount>[0] &
  Pick<StructuredAgentSessionHost, 'deps' | 'conversation'> &
  Partial<Pick<StructuredAgentSessionHost, 'hasSession'>> & {
    reads: Pick<StructuredAgentSessionHost['reads'], 'childAccountKey'> &
      Partial<
        Pick<StructuredAgentSessionHost['reads'], 'currentWorkAtRest' | 'observeSettledTurns'>
      >
  }

export type SwitchNoteOrigin = { key: string; label: string }

export type BusyChatSwitchNoteAction =
  | { kind: 'clear' }
  | { kind: 'note'; notice: { from: string; to: string }; origin: SwitchNoteOrigin }
  | null

type ActiveSwitchNote = {
  id: string
  origin: SwitchNoteOrigin
  turnItemId: string | null
  release?: () => void
  generation: number
}

export function agentAccountSwitchRow(
  notice: AgentAccountSwitchNotice
): AgentJournalPlainStatusItem {
  return {
    kind: 'status',
    text: agentAccountSwitchText(notice),
    tone: 'notice',
    presentation: AGENT_SESSION_TURN_NOTICE_PRESENTATION,
    providerFrame: {
      provider: 'orca',
      kind: AGENT_ACCOUNT_SWITCH_FRAME_KIND,
      payload: boundPayload(JSON.stringify(notice), PROVIDER_FRAME_PAYLOAD_LIMITS)
    }
  }
}

// Per host, the note each chat's running agent carries: its id, which names that agent's fence.
const runningNotes = new WeakMap<object, Map<string, ActiveSwitchNote>>()

const warn = (error: unknown): void =>
  console.warn('[structured-agent-session] a chat was not told about its account:', error)

function hostNotes(host: object): Map<string, ActiveSwitchNote> {
  let notes = runningNotes.get(host)
  if (!notes) {
    notes = new Map()
    runningNotes.set(host, notes)
  }
  return notes
}

async function clearActiveSwitchNote(
  host: Pick<StructuredAgentSessionHost, 'deps' | 'conversation'> &
    Partial<Pick<StructuredAgentSessionHost, 'hasSession'>>,
  notes: Map<string, ActiveSwitchNote>,
  sessionId: string,
  expectedId: string,
  expectedGeneration?: number
): Promise<void> {
  const entry = notes.get(sessionId)
  if (
    !entry ||
    entry.id !== expectedId ||
    (expectedGeneration !== undefined && entry.generation !== expectedGeneration)
  ) {
    return
  }
  entry.release?.()
  notes.delete(sessionId)
  if (host.hasSession && !host.hasSession(sessionId)) {
    return
  }
  await removeStructuredAgentSessionOrcaNote(host, sessionId, expectedId).catch(warn)
}

async function writeActiveSwitchNote(
  host: SwitchHost,
  notes: Map<string, ActiveSwitchNote>,
  sessionId: string,
  id: string,
  notice: { from: string; to: string },
  origin: SwitchNoteOrigin,
  requireBusy: boolean
): Promise<void> {
  const work = host.reads.currentWorkAtRest
    ? await host.reads.currentWorkAtRest(sessionId).catch(() => null)
    : null
  if (requireBusy && work && !work.working()) {
    return
  }
  const session = await host.conversation(sessionId)
  const turnItemId = work?.activeTurn()?.item.itemId ?? null
  const existing = notes.get(sessionId)
  let entry: ActiveSwitchNote
  if (existing && existing.id === id) {
    existing.generation += 1
    if (existing.turnItemId === null && turnItemId !== null) {
      existing.turnItemId = turnItemId
    }
    entry = existing
  } else {
    existing?.release?.()
    entry = { id, origin, turnItemId, generation: 1 }
    notes.set(sessionId, entry)
  }
  if (!entry.release && typeof host.reads.observeSettledTurns === 'function') {
    entry.release = host.reads.observeSettledTurns(sessionId, session.journal, (turnItemIds) => {
      if (entry.turnItemId === null || turnItemIds.includes(entry.turnItemId)) {
        void clearActiveSwitchNote(host, notes, sessionId, id, entry.generation)
      }
    })
  }
  const generation = entry.generation
  await writeStructuredAgentSessionOrcaNote(
    host,
    sessionId,
    id,
    agentAccountSwitchRow(notice)
  ).catch(warn)
  // If the turn settled while our write was in flight, ensure the note stays tombstoned.
  if (notes.get(sessionId) !== entry) {
    if (!host.hasSession || host.hasSession(sessionId)) {
      await removeStructuredAgentSessionOrcaNote(host, sessionId, id).catch(warn)
    }
    return
  }
  if (entry.generation !== generation) {
    return
  }
  if (entry.turnItemId && typeof session.journal.reads?.itemBody === 'function') {
    const body = await session.journal.reads.itemBody(entry.turnItemId).catch(() => null)
    const turn = readAgentJournalTurn(body ?? undefined)
    if (turn && turn.state !== 'running') {
      await clearActiveSwitchNote(host, notes, sessionId, id, generation)
    }
  }
}

export async function moveChatsToSelectedAccount(
  host: SwitchHost | null,
  agent: string,
  /** The account a running chat should be on now (null: unknown, or moving there fails), and a
   *  key's display label (or email). */
  selection: {
    target(): string | null
    email(key: string): string | null
    label?(key: string): string | null
  },
  committed: () => boolean
): Promise<void> {
  if (!host) {
    return
  }
  await releaseIdleChatsOnOtherAccount(host, agent, committed)
  const to = selection.target()
  if (to === null || !committed()) {
    return
  }
  const notes = hostNotes(host)
  await Promise.all(
    host.loadedSessionIds().map(async (sessionId) => {
      const from = host.sessionAgent(sessionId) === agent && host.reads.childAccountKey(sessionId)
      // No account selected when it launched: it ran on whatever login agy held, so nothing to name.
      if (!from) {
        return
      }
      const fence = host.deps.store.getRecord(sessionId)?.lease.runtimeFence ?? 0
      const id = `account-switch:${fence}`
      if (from === to) {
        await clearActiveSwitchNote(host, notes, sessionId, id)
        return
      }
      const fromLabel = selection.label?.(from) ?? selection.email(from) ?? 'the previous account'
      const toLabel = selection.label?.(to) ?? selection.email(to) ?? 'the selected account'
      const originKey = `${agent === 'antigravity' ? 'oauth-personal' : agent}:${from}`
      await writeActiveSwitchNote(
        host,
        notes,
        sessionId,
        id,
        { from: fromLabel, to: toLabel },
        { key: originKey, label: fromLabel },
        false
      )
    })
  )
}

/** Posts, revises, or clears the in-chat switch note on each busy chat of `agent`, clearing when its turn ends. */
export async function noteBusyChatsAuthSwitch(
  host: SwitchHost | null,
  agent: string,
  resolve: (sessionId: string, origin?: SwitchNoteOrigin) => BusyChatSwitchNoteAction
): Promise<void> {
  if (!host) {
    return
  }
  const notes = hostNotes(host)
  await Promise.all(
    host.loadedSessionIds().map(async (sessionId) => {
      if (host.sessionAgent(sessionId) !== agent) {
        return
      }
      const fence = host.deps.store.getRecord(sessionId)?.lease.runtimeFence ?? 0
      const id = `account-switch:${fence}`
      const existing = notes.get(sessionId)
      const action = resolve(sessionId, existing?.id === id ? existing.origin : undefined)
      if (!action) {
        return
      }
      if (action.kind === 'clear') {
        await clearActiveSwitchNote(host, notes, sessionId, id)
        return
      }
      await writeActiveSwitchNote(host, notes, sessionId, id, action.notice, action.origin, true)
    })
  )
}

/** A chat that started on another account than the selected one it was prepared for says why. */
export async function noteChatNotMovedToAccount(
  host: Pick<StructuredAgentSessionHost, 'deps' | 'conversation'> | null,
  chat: { sessionId: string; to: string; reason: string }
): Promise<void> {
  if (!host) {
    return
  }
  const fence = host.deps.store.getRecord(chat.sessionId)?.lease.runtimeFence ?? 0
  await writeStructuredAgentSessionOrcaNote(
    host,
    chat.sessionId,
    `account-not-moved:${fence}`,
    agentAccountSwitchRow({ to: chat.to, reason: chat.reason })
  ).catch(warn)
}
