/**
 * The turn seam for the background-task notice: the one thing z1 pushes.
 *
 * `@z1/node-host` owns the line and the claim, and deliberately splits them:
 * `drainBackgroundNotices` never marks anything, so the caller can put the text
 * in the seed first and claim it second. This module is that caller — the only
 * one that matters — and it keeps the three steps in one function because their
 * order is not optional: drain, hand the text to the turn, claim. A claim
 * written before the hand-over swallows the notice of a turn that threw before
 * the model ever saw it.
 *
 * The hand-over inside a run is a **run-scoped system message**: the first model
 * request the run makes carries the lines in front of whatever the graph built,
 * so a conversation that assembles its own message list from graph state cannot
 * lose them, and a run with nothing due adds no message at all — its llm service
 * is then the very same object it was.
 *
 * The drain happens when that first request is built, not when the run begins: a
 * run that never calls the model has no turn to deliver into, and claiming there
 * would lose the notice for good.
 *
 * What is **not** here is the console half (§C.7): the wake, the visible
 * `◷ background task finished · reporting back` row, and the join into the
 * auto-delivery queue belong to whoever owns the prompt. That caller needs the
 * same text and the same claim, so {@link takeBackgroundNotices} takes the
 * delivery as a callback instead of assuming a model, and is exported from
 * `@z1/bootstrap` for exactly that reason.
 *
 * @module @z1/bootstrap/background-notice
 */

import { backgroundTasksDir, drainBackgroundNotices, markBackgroundNotified } from '@z1/node-host'
import type { BackgroundNotice } from '@z1/node-host'
import type { ChatDelta, ChatRequest, ChatResult } from '@z1/node'
import type { LlmService } from '@z1/runtime'

/** What one turn is due: the lines in the documented format, and what they name. */
export interface BackgroundNote {
  /**
   * The body of the one message: every line, `\n`-joined, with the omitted-count
   * line last. Empty when no task is due, so a caller can insert nothing and
   * wake nobody.
   */
  readonly text: string
  /** One entry per line, each with the id of the task it is about. */
  readonly notices: readonly BackgroundNotice[]
  /** Every id in `notices`. */
  readonly ids: readonly string[]
  /** How many finished tasks were left for a later turn. */
  readonly omitted: number
}

/**
 * Drain the tasks that finished, hand the note to the turn, and claim it.
 *
 * `deliver` is the hand-over: the caller puts `text` where the model will read
 * it, and the claim is written **after** it returns — the order §C.6 fixes,
 * because a turn that throws before the model sees the line must not swallow it.
 * A record deleted or pruned in between is skipped silently by the claim.
 *
 * Returns what was delivered, so a caller can render a row or an assertion from
 * the same object it handed over. Nothing is delivered when nothing is due: an
 * empty message would be a wake for nothing.
 */
export async function takeBackgroundNotices(options: {
  /** The workspace whose `/.z1/bg` holds the records, absolute like the runtime's `cwd`. */
  readonly workspace: string
  /** Put the note in front of the model. Called at most once, only when it is not empty. */
  readonly deliver: (note: BackgroundNote) => void | Promise<void>
  /** Defaults to `MAX_NOTICES_PER_TURN` (8). */
  readonly limit?: number
}): Promise<BackgroundNote> {
  const drained = drainBackgroundNotices({
    dir: backgroundTasksDir(options.workspace),
    ...(options.limit === undefined ? {} : { limit: options.limit }),
  })
  const note: BackgroundNote = {
    text: drained.text,
    notices: drained.notices,
    ids: drained.ids,
    omitted: drained.omitted,
  }
  if (note.text === '') return note
  await options.deliver(note)
  markBackgroundNotified(backgroundTasksDir(options.workspace), note.ids)
  return note
}

/**
 * The run's model service, with the turn's notice in front of its first request.
 *
 * The note is a `system` message of its own rather than a rewritten first
 * message: it is host-authored and must read as an aside about the background,
 * never as the person's words, and a provider accepts several system messages in
 * one request. Only the first request carries it — a later step's messages
 * already hold what the model did about the notice, and repeating it would spend
 * context on every step of a long run.
 */
export function withBackgroundNotices(options: {
  /** The run's recording service; the note goes outside it, so the journal holds what the model read. */
  readonly inner: LlmService
  /** The workspace whose `/.z1/bg` holds the records. */
  readonly workspace: string
  readonly limit?: number
}): LlmService {
  let taken = false
  return {
    chat: async (
      request: ChatRequest,
      onDelta?: (delta: ChatDelta) => void,
    ): Promise<ChatResult> => {
      if (taken) return await options.inner.chat(request, onDelta)
      let carried = request
      try {
        await takeBackgroundNotices({
          workspace: options.workspace,
          ...(options.limit === undefined ? {} : { limit: options.limit }),
          deliver: (note) => {
            carried = withSystemNote(request, note.text)
          },
        })
      } catch {
        // A store this run cannot read or cannot claim is not a turn it cannot
        // run. The note still rides along when it was delivered before the
        // failure, and when it was not, the next turn is handed it again.
      }
      taken = true
      return await options.inner.chat(carried, onDelta)
    },
    ...(options.inner.get === undefined
      ? {}
      : { get: (request, signal) => options.inner.get!(request, signal) }),
  }
}

/** The request with the note in front of everything the graph built. */
function withSystemNote(request: ChatRequest, text: string): ChatRequest {
  return { ...request, messages: [{ role: 'system', content: text }, ...request.messages] }
}
