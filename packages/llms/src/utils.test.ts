import { describe, expect, it } from 'vitest'

import { modelPatch, normalizeModelName } from './utils'

describe('normalizeModelName', () => {
	it.each([
		['gpt-5.2', 'gpt-52'],
		['gpt_5_2', 'gpt52'],
		['GPT-52-2026-01-01', 'gpt-52-2026-01-01'],
		['openai/gpt-5.2-chat', 'gpt-52-chat'],
		['claude_sonnet4_5', 'claudesonnet45'],
	])('%s -> %s', (input, expected) => {
		expect(normalizeModelName(input)).toBe(expected)
	})
})

describe('modelPatch: Claude', () => {
	const patch = (model: string, baseURL?: string, extra: Record<string, any> = {}) =>
		modelPatch({ model, tool_choice: 'required', ...extra }, baseURL)

	it('does not send the native `thinking` object to an OpenAI-compatible endpoint', () => {
		const anthropic = patch('claude-haiku-4-5', 'https://api.anthropic.com/v1')
		const openrouter = patch('claude-opus-5', 'https://openrouter.ai/api/v1')

		// `thinking` is not an OpenAI parameter, and `{ type: 'disabled' }` is rejected
		// outright on some current models. Ask for less reasoning the standard way.
		expect(anthropic.thinking).toBeUndefined()
		expect(anthropic.reasoning_effort).toBe('low')
		expect(openrouter.thinking).toBeUndefined()
		expect(openrouter.reasoning_effort).toBe('low')
	})

	it('still disables thinking for a proxy speaking the native Messages API', () => {
		const proxy = patch('claude-sonnet-5', 'https://proxy.internal/v1')

		expect(proxy.thinking).toEqual({ type: 'disabled' })
	})

	it('leaves OpenAI tool_choice shapes alone on compatible endpoints', () => {
		expect(patch('claude-opus-5', 'https://api.anthropic.com/v1').tool_choice).toBe('required')
		expect(patch('claude-opus-5', 'https://openrouter.ai/api/v1').tool_choice).toBe('required')
	})

	it('converts tool_choice to Claude format only for native-API proxies', () => {
		expect(patch('claude-opus-5', 'https://proxy.internal/v1').tool_choice).toEqual({
			type: 'any',
		})
	})

	it('drops tool_choice for models that cannot disable thinking', () => {
		// Fable/Mythos run adaptive thinking always, and reject forced tool use.
		const fable = patch('claude-fable-5-1', 'https://api.anthropic.com/v1')

		expect(fable.tool_choice).toBeUndefined()
		expect(fable.thinking).toBeUndefined()
		expect(fable.reasoning_effort).toBe('low')
	})
})
