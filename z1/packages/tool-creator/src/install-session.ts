import { randomUUID } from 'node:crypto'

import type { Json, ToolSchema } from '@z1/node'

import { ToolCreatorError } from './errors.ts'
import type { ToolProposalSummary } from './types.ts'

export const TOOL_INSTALL_NAME = 'tool.install'

export const toolInstallSchema: ToolSchema = {
  name: TOOL_INSTALL_NAME,
  description:
    'Install a proposal returned by tool.create in this chat. Call it when the user wants the tool installed. Z1 shows the tool and its permissions in a confirmation prompt. On approval, a successful install automatically restarts Z1 and reopens the chat. Ask for no separate confirmation in chat. Never use the shell or reboot for this workflow.',
  parameters: {
    type: 'object',
    required: ['proposalId'],
    additionalProperties: false,
    properties: { proposalId: { type: 'string', description: 'The proposalId from tool.create.' } },
  },
}

type Installed = { name: string; version: string; path: string }
type Pending = { proposal: ToolProposalSummary; install: () => Promise<Installed> }

export interface ToolInstallSession {
  register(proposal: ToolProposalSummary, install: Pending['install']): string
  call(args: Json): Promise<Json>
}

/** The console owns this state and provides a human-only confirmation channel. */
export function createToolInstallSession(options: {
  confirm: (proposal: Readonly<ToolProposalSummary>) => Promise<boolean>
  onInstalled: (installed: Installed) => void
}): ToolInstallSession {
  const pending = new Map<string, Pending>()
  let installing = false
  return {
    register(proposal, install) {
      const id = randomUUID()
      pending.set(id, { proposal, install })
      return id
    },
    async call(args) {
      const id = args !== null && typeof args === 'object' && !Array.isArray(args)
        && Object.keys(args).length === 1 ? args['proposalId'] : undefined
      if (typeof id !== 'string') {
        throw new ToolCreatorError('invalid_request', 'tool.install requires only a proposalId from tool.create')
      }
      const selected = pending.get(id)
      if (selected === undefined) {
        throw new ToolCreatorError('install_failed', 'no pending proposal with that ID in this chat')
      }
      if (installing) return { status: 'busy', text: 'An installation is already in progress.' }
      installing = true
      pending.delete(id)
      try {
        if (!(await options.confirm(selected.proposal))) {
          return { status: 'declined', text: 'The user did not approve installation. Ask again only if the user requests it.' }
        }
        const installed = await selected.install()
        options.onInstalled(installed)
        return { status: 'installed', ...installed, text: 'Installed. Z1 will save this chat and restart.' }
      } finally {
        installing = false
      }
    },
  }
}
