import { describe, expect, test } from 'vitest'
import type { GraphDocument } from '@z1/graph'
import { skillsSectionText, type SkillLine } from '@z1/prompt'
import { buildAgentGraph } from '../src/index.ts'

const MODEL = { provider: 'mock', model: 'mock-1' } as const

const ONE: SkillLine = {
  name: 'frontend-design',
  description:
    'Guidance for distinctive, intentional visual design when building new UI or reshaping an existing one. Helps with aesthetic direction, typography, and making choices that don\'t read as templated defaults.',
}

function sectionNodes(graph: GraphDocument, id: string): Record<string, unknown>[] {
  return graph.nodes
    .filter((item) => item.type === 'z1.prompt.section')
    .map((item) => item.config as unknown as Record<string, unknown>)
    .filter((config) => config['id'] === id)
}

describe('promptChain skills section', () => {
  test('buildAgentGraph({ skills: [one] }) carries one literal core.skills section node', () => {
    const graph = buildAgentGraph({ model: MODEL, skills: [ONE] })
    const found = sectionNodes(graph, 'core.skills')
    expect(found).toHaveLength(1)
    const config = found[0] ?? {}
    expect(config['literal']).toBe(true)
    expect(config['slot']).toBe('core')
    expect(config['priority']).toBe(33)
    expect(config['required']).toBe(false)
    expect(config['body']).toBe(skillsSectionText([ONE]))
    expect(String(config['body'])).toContain(
      '- frontend-design: Guidance for distinctive, intentional visual design when building new UI or reshaping an existing one.',
    )
  })

  test('buildAgentGraph({}) carries no core.skills node at all', () => {
    const graph = buildAgentGraph({ model: MODEL })
    expect(sectionNodes(graph, 'core.skills')).toHaveLength(0)
    expect(
      graph.nodes.some((item) => item.type === 'z1.prompt.section' && item.config['id'] === 'core.skills'),
    ).toBe(false)
  })

  test('a description containing {{x}} reaches the node body unsubstituted', () => {
    const graph = buildAgentGraph({
      model: MODEL,
      skills: [{ name: 'templating', description: 'Keeps `{{x}}` literally.' }],
    })
    const config = sectionNodes(graph, 'core.skills')[0] ?? {}
    expect(String(config['body'])).toContain('- templating: Keeps `{{x}}` literally.')
    expect(config['literal']).toBe(true)
  })
})
