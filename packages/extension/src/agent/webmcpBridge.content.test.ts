import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The bridge injects the main-world script on first use. In a DOM test there is
// no extension runtime to serve it, and the world half is covered by its own
// tests, so injection is stubbed and the world is simulated by replying to the
// requests the bridge posts.
vi.mock('wxt/utils/inject-script', () => ({
	injectScript: vi.fn(async () => ({ script: document.createElement('script') })),
}))

const REQUEST = 'EB_AGENT_WEBMCP_REQUEST'
const RESPONSE = 'EB_AGENT_WEBMCP_RESPONSE'

interface Sent {
	message: any
	targetOrigin: string
}

let sent: Sent[]
let bridge: typeof import('./webmcpBridge.content')

/** Replace postMessage so the target origin is observable, and record traffic. */
function capturePostMessage(): void {
	sent = []
	vi.spyOn(window, 'postMessage').mockImplementation(((message: unknown, targetOrigin: string) => {
		sent.push({ message, targetOrigin })
	}) as typeof window.postMessage)
}

/** Stand in for the main world: answer the request the bridge just posted. */
function replyToLast(payload: unknown, error?: string): void {
	const last = sent.at(-1)!
	window.dispatchEvent(
		new MessageEvent('message', {
			data: { channel: RESPONSE, id: last.message.id, payload, error },
			source: window,
		})
	)
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

beforeEach(async () => {
	vi.resetModules()
	capturePostMessage()
	// Re-imported per test: the bridge holds module-level injection and
	// tool-change state that must not leak between cases.
	bridge = await import('./webmcpBridge.content')
})

afterEach(() => {
	vi.restoreAllMocks()
	vi.useRealTimers()
})

describe('webmcpBridge postMessage target origin', () => {
	it('pins the request to this document origin instead of "*"', async () => {
		const pending = bridge.isWebMCPSupported()
		await flush()

		expect(sent).toHaveLength(1)
		expect(sent[0].targetOrigin).toBe(window.location.origin)
		expect(sent[0].targetOrigin).not.toBe('*')
		expect(sent[0].message.channel).toBe(REQUEST)

		replyToLast({ supported: true, canDiscover: true })
		await expect(pending).resolves.toEqual({ supported: true, canDiscover: true })
	})
})

describe('webmcpBridge request/response', () => {
	it('resolves the caller waiting on a matching id', async () => {
		const pending = bridge.getWebMCPTools()
		await flush()

		replyToLast([{ name: 'add_todo', description: 'Add', inputSchema: {} }])

		await expect(pending).resolves.toHaveLength(1)
	})

	it('ignores a reply carrying someone else id', async () => {
		vi.useFakeTimers()
		const pending = bridge.executeWebMCPTool('add_todo', {})
		// Attach the expectation before advancing time: the rejection fires inside
		// `advanceTimersByTimeAsync`, and an unhandled one there fails the suite.
		const settled = expect(pending).rejects.toThrow(/timed out/i)
		await vi.advanceTimersByTimeAsync(0)

		window.dispatchEvent(
			new MessageEvent('message', {
				data: { channel: RESPONSE, id: 9999, payload: 'not yours' },
				source: window,
			})
		)
		// Still outstanding, so it must time out rather than resolve with that value.
		await vi.advanceTimersByTimeAsync(6_000)

		await settled
	})

	it('rejects rather than hanging when the page has no bridge', async () => {
		vi.useFakeTimers()
		const pending = bridge.executeWebMCPTool('add_todo', {})
		const settled = expect(pending).rejects.toThrow(/timed out/i)

		// CSP can block injection outright; the agent must fall back to DOM automation.
		await vi.advanceTimersByTimeAsync(6_000)

		await settled
	})

	it('surfaces a world-side error to the caller', async () => {
		const pending = bridge.executeWebMCPTool('add_todo', {})
		await flush()

		replyToLast(null, 'WebMCP executeTool is not available on this page.')

		await expect(pending).rejects.toThrow(/not available/i)
	})

	it('degrades to an empty tool list instead of throwing', async () => {
		vi.useFakeTimers()
		const pending = bridge.getWebMCPTools()
		await vi.advanceTimersByTimeAsync(0)
		await vi.advanceTimersByTimeAsync(6_000)

		// Discovery failure must not break the agent — it just has no page tools.
		await expect(pending).resolves.toEqual([])
	})

	it('reports no support rather than throwing when the bridge is silent', async () => {
		vi.useFakeTimers()
		const pending = bridge.isWebMCPSupported()
		await vi.advanceTimersByTimeAsync(0)
		await vi.advanceTimersByTimeAsync(6_000)

		await expect(pending).resolves.toEqual({ supported: false, canDiscover: false })
	})
})

describe('webmcpBridge tool-change tracking', () => {
	it('records a toolchange notice and clears it once consumed', async () => {
		const pending = bridge.isWebMCPSupported()
		await flush()
		replyToLast({ supported: true, canDiscover: true })
		await pending

		expect(bridge.consumeToolChange()).toBe(false)

		window.dispatchEvent(
			new MessageEvent('message', {
				data: { channel: RESPONSE, id: -1, payload: { toolchange: true } },
				source: window,
			})
		)

		expect(bridge.consumeToolChange()).toBe(true)
		// Consuming is destructive: the observe phase re-reads tools exactly once.
		expect(bridge.consumeToolChange()).toBe(false)
	})

	it('ignores a toolchange claim from another window', async () => {
		const pending = bridge.isWebMCPSupported()
		await flush()
		replyToLast({ supported: true, canDiscover: true })
		await pending

		window.dispatchEvent(
			new MessageEvent('message', {
				data: { channel: RESPONSE, id: -1, payload: { toolchange: true } },
				source: null,
			})
		)

		expect(bridge.consumeToolChange()).toBe(false)
	})
})
