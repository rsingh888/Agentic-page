/**
 * Tests for the MAIN-world half of the WebMCP bridge.
 *
 * @remarks
 * Deliberately **not** co-located with `entrypoints/webmcp-world.ts`, which is the
 * repo's usual convention: WXT treats every file under `entrypoints/` as an
 * entrypoint, so a `webmcp-world.test.ts` sitting next to it fails the build with
 * "Multiple entrypoints with the same name detected". It lives beside the content
 * script half instead, which is the other end of the same protocol.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import worldScript from '../entrypoints/webmcp-world'

const REQUEST = 'EB_AGENT_WEBMCP_REQUEST'
const RESPONSE = 'EB_AGENT_WEBMCP_RESPONSE'

interface Sent {
	message: any
	targetOrigin: string
}

/**
 * Capture what the script posts. `window.postMessage` is replaced rather than
 * listened to, because the target origin is the thing under test and a listener
 * never sees it.
 */
function capturePostMessage(): Sent[] {
	const sent: Sent[] = []
	vi.spyOn(window, 'postMessage').mockImplementation(((message: unknown, targetOrigin: string) => {
		sent.push({ message, targetOrigin })
	}) as typeof window.postMessage)
	return sent
}

/** Deliver a request the way the content script would. */
function request(action: string, id: number, payload?: unknown): void {
	window.dispatchEvent(
		new MessageEvent('message', {
			data: { channel: REQUEST, id, action, payload },
			source: window,
		})
	)
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

function setModelContext(value: unknown): void {
	Object.defineProperty(document, 'modelContext', {
		configurable: true,
		writable: true,
		value,
	})
}

afterEach(() => {
	vi.restoreAllMocks()
	vi.useRealTimers()
	setModelContext(undefined)
})

describe('webmcp-world postMessage target origin', () => {
	beforeEach(() => setModelContext(undefined))

	it('pins every message to this document origin instead of "*"', async () => {
		const sent = capturePostMessage()

		worldScript.main!()
		request('is_supported', 1)
		await flush()

		expect(sent.length).toBeGreaterThan(0)
		// '*' would still deliver into whatever document is there after a navigation.
		for (const { targetOrigin } of sent) {
			expect(targetOrigin).toBe(window.location.origin)
			expect(targetOrigin).not.toBe('*')
		}
	})

	it('announces readiness on startup', async () => {
		const sent = capturePostMessage()

		worldScript.main!()
		await flush()

		const ready = sent.find((entry) => entry.message?.payload?.ready)
		expect(ready).toBeDefined()
		expect(ready!.message.channel).toBe(RESPONSE)
	})
})

describe('webmcp-world request handling', () => {
	it('reports no support when the page declares no modelContext', async () => {
		setModelContext(undefined)
		const sent = capturePostMessage()

		worldScript.main!()
		request('is_supported', 7)
		await flush()

		const reply = sent.find((entry) => entry.message?.id === 7)!
		expect(reply.message.payload).toEqual({ supported: false, canDiscover: false })
	})

	it('returns only the metadata fields a tool descriptor needs', async () => {
		setModelContext({
			addEventListener: () => undefined,
			getTools: async () => [
				{
					name: 'add_todo',
					description: 'Add a todo',
					inputSchema: { type: 'object', properties: {} },
					annotations: { readOnlyHint: false },
					extra: 'should not survive the structured clone',
				},
			],
		})
		const sent = capturePostMessage()

		worldScript.main!()
		request('get_tools', 2)
		await flush()

		const reply = sent.find((entry) => entry.message?.id === 2)!
		expect(reply.message.payload).toHaveLength(1)
		expect(reply.message.payload[0].name).toBe('add_todo')
		expect(reply.message.payload[0]).not.toHaveProperty('extra')
	})

	it('reports an execution failure as an error rather than a silent empty result', async () => {
		setModelContext({
			addEventListener: () => undefined,
			getTools: async () => [],
			executeTool: async () => {
				throw new Error('tool blew up')
			},
		})
		const sent = capturePostMessage()

		worldScript.main!()
		request('execute_tool', 3, { name: 'add_todo', args: {} })
		await flush()

		const reply = sent.find((entry) => entry.message?.id === 3)!
		expect(reply.message.error).toContain('tool blew up')
	})

	it('reports a navigation-causing tool call distinctly from a null result', async () => {
		setModelContext({
			addEventListener: () => undefined,
			executeTool: async () => null,
		})
		const sent = capturePostMessage()

		worldScript.main!()
		request('execute_tool', 4, { name: 'checkout', args: {} })
		await flush()

		const reply = sent.find((entry) => entry.message?.id === 4)!
		expect(reply.message.payload).toEqual({ navigated: true })
	})

	it('ignores messages that did not originate in this window', async () => {
		const sent = capturePostMessage()
		worldScript.main!()
		const before = sent.length

		window.dispatchEvent(
			new MessageEvent('message', {
				data: { channel: REQUEST, id: 99, action: 'is_supported' },
				source: null,
			})
		)
		await flush()

		expect(sent.length).toBe(before)
	})
})

describe('webmcp-world toolchange listener', () => {
	it('attaches when modelContext is present at injection', async () => {
		const listeners: string[] = []
		setModelContext({
			addEventListener: (name: string) => listeners.push(name),
			getTools: async () => [],
		})
		capturePostMessage()

		worldScript.main!()
		await flush()

		expect(listeners).toContain('toolchange')
	})

	it('keeps trying when the origin trial activates after injection', async () => {
		vi.useFakeTimers()
		setModelContext(undefined)
		capturePostMessage()

		worldScript.main!()

		// Nothing to attach to yet — this is the case that used to be given up on
		// permanently, silently losing every later tool change.
		await vi.advanceTimersByTimeAsync(600)

		const listeners: string[] = []
		setModelContext({
			addEventListener: (name: string) => listeners.push(name),
			getTools: async () => [],
		})

		await vi.advanceTimersByTimeAsync(600)

		expect(listeners).toContain('toolchange')
	})

	it('gives up eventually rather than polling the page forever', async () => {
		vi.useFakeTimers()
		setModelContext(undefined)
		capturePostMessage()

		worldScript.main!()
		await vi.advanceTimersByTimeAsync(30_000)

		const listeners: string[] = []
		setModelContext({
			addEventListener: (name: string) => listeners.push(name),
			getTools: async () => [],
		})
		await vi.advanceTimersByTimeAsync(30_000)

		expect(listeners).toEqual([])
	})

	it('forwards a toolchange event to the content script', async () => {
		let fire: (() => void) | undefined
		setModelContext({
			addEventListener: (name: string, handler: () => void) => {
				if (name === 'toolchange') fire = handler
			},
			getTools: async () => [],
		})
		const sent = capturePostMessage()

		worldScript.main!()
		await flush()
		fire!()

		const notice = sent.find((entry) => entry.message?.payload?.toolchange === true)
		expect(notice).toBeDefined()
		expect(notice!.targetOrigin).toBe(window.location.origin)
	})
})
