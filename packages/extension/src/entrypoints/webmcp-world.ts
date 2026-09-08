/**
 * Main-world bridge for WebMCP.
 *
 * @remarks
 * Content scripts run in an isolated world, where `document.modelContext` is
 * invisible — the page's WebMCP tools simply do not exist from there. This script
 * is injected into the MAIN world so it can reach the real `modelContext`, and it
 * answers `postMessage` requests from our content script.
 *
 * Kept deliberately tiny and free of imports: it executes inside the customer's
 * page, so every byte and every global it touches is the page's business.
 */

interface WebMCPToolDescriptor {
	name: string
	description: string
	inputSchema: unknown
	annotations?: { readOnlyHint?: boolean; untrustedContentHint?: boolean }
	origin?: string
	title?: string
}

interface ModelContextLike extends EventTarget {
	getTools?: (options?: { fromOrigins?: string[] }) => Promise<WebMCPToolDescriptor[]>
	executeTool?: (
		tool: WebMCPToolDescriptor | string,
		args: unknown,
		options?: { signal?: AbortSignal }
	) => Promise<unknown>
}

const REQUEST = 'EB_AGENT_WEBMCP_REQUEST'
const RESPONSE = 'EB_AGENT_WEBMCP_RESPONSE'

/** How long to keep waiting for a late origin-trial activation. */
const TOOLCHANGE_RETRY_MS = 500
const TOOLCHANGE_MAX_ATTEMPTS = 10

/**
 * Target origin for our own `postMessage` traffic.
 *
 * @remarks
 * `'*'` would still deliver if the document navigated between the send and the
 * dispatch, putting tool names and model-supplied arguments into a document we
 * did not mean to talk to. Pinning the origin makes the browser drop the message
 * instead. Duplicated in `webmcpBridge.content.ts` rather than shared: this script
 * runs inside the customer's page and is deliberately import-free.
 */
function targetOrigin(): string {
	// A sandboxed frame has an opaque origin, where `location.origin` is the string
	// "null" and posting to "null" throws. `'*'` is the only option there.
	const origin = window.location.origin
	return origin && origin !== 'null' ? origin : '*'
}

export default defineUnlistedScript(() => {
	/** Read on every call: the origin trial can activate after this script runs. */
	function getModelContext(): ModelContextLike | null {
		const fromDocument = (document as unknown as { modelContext?: ModelContextLike }).modelContext
		if (fromDocument) return fromDocument
		// Deprecated in Chrome 150, still present in 149.
		const fromNavigator = (navigator as unknown as { modelContext?: ModelContextLike }).modelContext
		return fromNavigator ?? null
	}

	function reply(id: number, payload: unknown, error?: string): void {
		window.postMessage({ channel: RESPONSE, id, payload, error }, targetOrigin())
	}

	window.addEventListener('message', (event: MessageEvent) => {
		if (event.source !== window) return

		const data: unknown = event.data
		if (typeof data !== 'object' || data === null) return

		const message = data as { channel?: string; id?: number; action?: string; payload?: any }
		if (message.channel !== REQUEST || typeof message.id !== 'number') return

		const id = message.id
		const context = getModelContext()

		switch (message.action) {
			case 'is_supported': {
				reply(id, {
					supported: Boolean(context),
					canDiscover: typeof context?.getTools === 'function',
				})
				return
			}

			case 'get_tools': {
				if (typeof context?.getTools !== 'function') {
					reply(id, [])
					return
				}
				context
					.getTools()
					.then((tools) => {
						// Structured-clone the descriptors: functions and exotic objects
						// cannot cross postMessage, and we only need the metadata.
						reply(
							id,
							(Array.isArray(tools) ? tools : []).map((tool) => ({
								name: tool?.name ?? '',
								description: tool?.description ?? '',
								inputSchema: tool?.inputSchema ?? { type: 'object', properties: {} },
								annotations: tool?.annotations,
								origin: tool?.origin,
								title: tool?.title,
							}))
						)
					})
					.catch((error: unknown) => reply(id, null, String(error)))
				return
			}

			case 'execute_tool': {
				if (typeof context?.executeTool !== 'function') {
					reply(id, null, 'WebMCP executeTool is not available on this page.')
					return
				}
				context
					.executeTool(message.payload?.name, message.payload?.args)
					.then((result) => {
						// `executeTool` resolves null when the call caused a navigation.
						reply(id, result === null ? { navigated: true } : result)
					})
					.catch((error: unknown) => reply(id, null, String(error)))
				return
			}

			default:
				return
		}
	})

	// Tools are dynamic; tell the content script when the page's set changes.
	//
	// Retried rather than read once: the origin trial can activate after this script
	// runs, and a listener attached only at injection time would miss every later
	// change for the life of the page. On-demand `get_tools` still works either way,
	// so this is about staying fresh, not about basic function.
	let toolChangeAttached = false

	function attachToolChange(attempt = 0): void {
		if (toolChangeAttached) return

		const current = getModelContext()
		if (current && typeof current.addEventListener === 'function') {
			toolChangeAttached = true
			current.addEventListener('toolchange', () => {
				window.postMessage(
					{ channel: RESPONSE, id: -1, payload: { toolchange: true } },
					targetOrigin()
				)
			})
			return
		}

		if (attempt < TOOLCHANGE_MAX_ATTEMPTS) {
			setTimeout(() => attachToolChange(attempt + 1), TOOLCHANGE_RETRY_MS)
		}
	}

	attachToolChange()

	window.postMessage({ channel: RESPONSE, id: 0, payload: { ready: true } }, targetOrigin())
})
