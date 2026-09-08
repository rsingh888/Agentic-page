/**
 * Copyright (c) 2026 EqualByte
 * All rights reserved.
 *
 * API discovery (§18) — infer capabilities from the application's own network calls.
 *
 * @remarks
 * When the app itself issues `POST /api/customers` with `{name, email}`, that is a
 * far better implementation of `create_customer` than driving its form: faster,
 * more reliable, structured output, no UI coupling.
 *
 * Three rules make this safe rather than reckless, per §18's own warning not to
 * bypass application security controls:
 *
 * 1. **Same-origin only.** Cross-origin traffic is never recorded or replayed.
 * 2. **Replay, never forge.** A capability re-sends the request the application
 *    already made, with the headers it used — CSRF tokens included — and the
 *    browser's own cookies. We never mint credentials or skip an auth step.
 * 3. **Observation is opt-in** and only records shapes it can model.
 * 4. **Credentials are borrowed, never stored.** Authorization-style headers are
 *    kept out of every persisted structure and read live at call time, so a token
 *    never reaches the registry, the review dashboard or the audit trail.
 */
import type { Locator } from './locator'

/** One observed request, reduced to what a capability needs. */
export interface ApiCallRecord {
	method: string
	/** Absolute URL, query string stripped into `query`. */
	url: string
	path: string
	query: Record<string, string>
	/** Header names/values the app sent that we must reproduce (e.g. CSRF tokens). */
	headers: Record<string, string>
	/**
	 * Names of credential headers the application sent. The values are deliberately
	 * not stored here — see {@link CREDENTIAL_HEADER}.
	 */
	deferredHeaders: string[]
	/** Parsed JSON request body, when there was one. */
	body?: Record<string, unknown>
	status: number
	/** Whether the response parsed as JSON. */
	jsonResponse: boolean
	observedAt: number
}

/** A capability inferred from one or more observed calls. */
export interface ApiCapabilityDescriptor {
	name: string
	description: string
	method: string
	/** URL template with `{param}` placeholders for path segments that vary. */
	urlTemplate: string
	/** Body field names the app sent, in the order first seen. */
	bodyFields: string[]
	queryFields: string[]
	/** Path placeholder names, e.g. `id` for `/api/orders/{id}`. */
	pathParams: string[]
	headers: Record<string, string>
	/** Credential header names this endpoint needs, resolved live at call time. */
	deferredHeaders: string[]
	risk: 'read' | 'reversible' | 'consequential'
	confidence: number
	page: string
	/** Never set for API capabilities — present so the shape matches DOM descriptors. */
	container?: Locator
}

/**
 * Headers worth reproducing on replay. Everything else (Content-Length, Origin,
 * cookies) is set by the browser and must not be spoofed by us.
 */
const REPLAYABLE_HEADER = /^(x-|content-type$|accept$)/i

/**
 * Credential-bearing headers: observed, but their values never enter an
 * {@link ApiCallRecord} or an {@link ApiCapabilityDescriptor}.
 *
 * @remarks
 * A descriptor is long-lived state — it sits in the capability registry and is
 * surfaced through `inventory()` to the review dashboard and through the audit
 * trail. A bearer token snapshotted at scan time would be both a leak into all of
 * those surfaces and *stale* by the time the capability is actually called, an
 * hour and a token refresh later. So the value is read live at execution time from
 * {@link getLiveCredentialHeaders} instead, and only the header *name* is stored.
 *
 * Checked before {@link REPLAYABLE_HEADER}, since `x-api-key` matches both.
 */
const CREDENTIAL_HEADER = /^(authorization|proxy-authorization|x-api-key|x-auth-token)$/i

/** Headers we deliberately never capture or replay. */
const FORBIDDEN_HEADER = /^(cookie|set-cookie|host|content-length|origin|referer)$/i

/**
 * Header names whose values must never be rendered to a human surface, even when
 * we do replay them. A CSRF token is required for replay to work, but it has no
 * business appearing in a dashboard or an audit log.
 */
const SECRET_HEADER =
	/^(authorization|proxy-authorization|.*api[-_]?key.*|.*auth.*|.*token.*|.*secret.*|.*session.*)$/i

const MAX_RECORDS = 100

/**
 * How many live callers have asked for observation.
 *
 * @remarks
 * The patches are process-global — there is one `window.fetch` — but callers are
 * not: two agent instances on the same page each start and stop their own
 * observation. Refcounting is what keeps the first agent's `dispose()` from
 * unpatching networking out from under the second, and what gives the second a
 * real disposer instead of a silent no-op.
 */
let installed = 0
/** Removes the patches. Set while `installed > 0`. */
let uninstall: (() => void) | null = null
let records: ApiCallRecord[] = []

/**
 * The most recent credential headers seen per origin. Module-scoped and never
 * serialized: {@link getApiCalls}, the descriptors and the registry all exclude it.
 */
const liveCredentials = new Map<string, Record<string, string>>()

/**
 * Redact credential values for any human-facing surface (review dashboard, audit
 * trail, prompt). Call this at the boundary rather than trusting each caller.
 */
export function redactHeaders(headers: Record<string, string>): Record<string, string> {
	return Object.fromEntries(
		Object.entries(headers).map(([key, value]) => [
			key,
			SECRET_HEADER.test(key) ? '« redacted »' : value,
		])
	)
}

/**
 * The live credential headers for an origin, read at call time by the API
 * executor. Returns an empty object when the application never sent one — in that
 * case the request rides on cookies alone, which is the common case.
 */
export function getLiveCredentialHeaders(origin: string): Record<string, string> {
	return { ...(liveCredentials.get(origin) ?? {}) }
}

/** Record a credential header's live value without ever persisting it. */
function rememberCredentials(url: string, credentials: Record<string, string>): void {
	if (Object.keys(credentials).length === 0) return
	try {
		const { origin } = new URL(url, window.location.href)
		liveCredentials.set(origin, { ...liveCredentials.get(origin), ...credentials })
	} catch {
		// Unparseable URL — nothing to key the credentials on. Drop them.
	}
}

function sameOrigin(url: string): boolean {
	try {
		return new URL(url, window.location.href).origin === window.location.origin
	} catch {
		return false
	}
}

/** Split observed headers into what we store, what we defer, and what we drop. */
interface ClassifiedHeaders {
	/** Safe to persist in a record and a descriptor. */
	headers: Record<string, string>
	/** Credential values, for the live store only — never persisted. */
	credentials: Record<string, string>
	/** Credential header names, safe to persist. */
	deferred: string[]
}

export function classifyHeader(
	name: string
): 'forbidden' | 'credential' | 'replayable' | 'ignored' {
	if (FORBIDDEN_HEADER.test(name)) return 'forbidden'
	// Checked before `replayable`: `x-api-key` matches both patterns.
	if (CREDENTIAL_HEADER.test(name)) return 'credential'
	if (REPLAYABLE_HEADER.test(name)) return 'replayable'
	return 'ignored'
}

function pickHeaders(headers: Headers | Record<string, string> | undefined): ClassifiedHeaders {
	const result: ClassifiedHeaders = { headers: {}, credentials: {}, deferred: [] }
	if (!headers) return result

	const entries: [string, string][] =
		headers instanceof Headers
			? Array.from(headers.entries())
			: Object.entries(headers).map(([key, value]) => [key, value])

	for (const [key, value] of entries) {
		switch (classifyHeader(key)) {
			case 'credential':
				result.credentials[key] = value
				result.deferred.push(key)
				break
			case 'replayable':
				result.headers[key] = value
				break
			default:
				break
		}
	}

	return result
}

function parseBody(body: unknown): Record<string, unknown> | undefined {
	if (typeof body !== 'string' || !body.trim()) return undefined
	try {
		const parsed: unknown = JSON.parse(body)
		return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: undefined
	} catch {
		return undefined
	}
}

function record(entry: ApiCallRecord): void {
	records.push(entry)
	if (records.length > MAX_RECORDS) records = records.slice(-MAX_RECORDS)
}

/**
 * Patch `fetch` and `XMLHttpRequest` to record same-origin JSON calls.
 * Idempotent, and the patches delegate to the originals unconditionally — a
 * failure in our bookkeeping must never break the host application's networking.
 */
export function observeApiCalls(): () => void {
	if (typeof window === 'undefined') return () => undefined

	if (installed > 0) {
		installed++
		return makeDisposer()
	}

	installed = 1

	// Two references on purpose: `originalFetch` is the exact value to restore, and
	// `callFetch` is the bound form we invoke (a bare `fetch()` call would lose its
	// receiver). Restoring the bound copy instead would leave a wrapper behind and
	// stack another `bind` on every install/uninstall cycle — which is what capturing
	// only the bound form used to do.
	// eslint-disable-next-line @typescript-eslint/unbound-method -- captured to restore, not to call
	const originalFetch = window.fetch
	const callFetch = originalFetch.bind(window)
	// Intentionally unbound: these are re-invoked with `.call(this, …)` so the
	// original methods still see the real XHR instance as their receiver.
	/* eslint-disable @typescript-eslint/unbound-method */
	const originalOpen = XMLHttpRequest.prototype.open
	const originalSend = XMLHttpRequest.prototype.send
	const originalSetHeader = XMLHttpRequest.prototype.setRequestHeader
	/* eslint-enable @typescript-eslint/unbound-method */

	window.fetch = async function patchedFetch(input: RequestInfo | URL, init?: RequestInit) {
		const response = await callFetch(input as RequestInfo, init)

		try {
			const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
			if (sameOrigin(url)) {
				const method = (
					init?.method ?? (input instanceof Request ? input.method : 'GET')
				).toUpperCase()
				const parsed = new URL(url, window.location.href)
				const classified = pickHeaders(
					init?.headers instanceof Headers
						? init.headers
						: (init?.headers as Record<string, string> | undefined)
				)
				rememberCredentials(parsed.href, classified.credentials)

				record({
					method,
					url: parsed.href,
					path: parsed.pathname,
					query: Object.fromEntries(parsed.searchParams.entries()),
					headers: classified.headers,
					deferredHeaders: classified.deferred,
					body: parseBody(init?.body),
					status: response.status,
					jsonResponse: (response.headers.get('content-type') ?? '').includes('json'),
					observedAt: Date.now(),
				})
			}
		} catch (error) {
			console.debug('[api-observer] failed to record fetch', error)
		}

		return response
	} as typeof window.fetch

	interface TrackedXHR extends XMLHttpRequest {
		__ebMethod?: string
		__ebUrl?: string
		__ebHeaders?: Record<string, string>
		/** Credential values for this request, moved to the live store on send. */
		__ebCredentials?: Record<string, string>
		__ebDeferred?: string[]
	}

	XMLHttpRequest.prototype.open = function (
		this: TrackedXHR,
		method: string,
		url: string | URL,
		...rest: unknown[]
	) {
		this.__ebMethod = method?.toUpperCase()
		this.__ebUrl = typeof url === 'string' ? url : url.href
		this.__ebHeaders = {}
		this.__ebCredentials = {}
		this.__ebDeferred = []
		return (originalOpen as (...args: unknown[]) => void).apply(this, [method, url, ...rest])
	} as typeof XMLHttpRequest.prototype.open

	XMLHttpRequest.prototype.setRequestHeader = function (
		this: TrackedXHR,
		name: string,
		value: string
	) {
		if (this.__ebHeaders) {
			const kind = classifyHeader(name)
			if (kind === 'replayable') this.__ebHeaders[name] = value
			else if (kind === 'credential') {
				this.__ebCredentials![name] = value
				this.__ebDeferred!.push(name)
			}
		}
		return originalSetHeader.call(this, name, value)
	}

	XMLHttpRequest.prototype.send = function (
		this: TrackedXHR,
		body?: Document | XMLHttpRequestBodyInit | null
	) {
		// `once`: a reused XHR calls `send()` again, and without this every previous
		// send's listener would still be attached and would re-record on each
		// subsequent completion.
		this.addEventListener(
			'loadend',
			() => {
				try {
					const url = this.__ebUrl
					if (!url || !sameOrigin(url)) return
					const parsed = new URL(url, window.location.href)

					rememberCredentials(parsed.href, this.__ebCredentials ?? {})

					record({
						method: this.__ebMethod ?? 'GET',
						url: parsed.href,
						path: parsed.pathname,
						query: Object.fromEntries(parsed.searchParams.entries()),
						headers: this.__ebHeaders ?? {},
						deferredHeaders: this.__ebDeferred ?? [],
						body: parseBody(body),
						status: this.status,
						jsonResponse: (this.getResponseHeader('content-type') ?? '').includes('json'),
						observedAt: Date.now(),
					})
				} catch (error) {
					console.debug('[api-observer] failed to record xhr', error)
				}
			},
			{ once: true }
		)

		return originalSend.call(this, body ?? null)
	}

	uninstall = () => {
		window.fetch = originalFetch
		XMLHttpRequest.prototype.open = originalOpen
		XMLHttpRequest.prototype.send = originalSend
		XMLHttpRequest.prototype.setRequestHeader = originalSetHeader
	}

	return makeDisposer()
}

/**
 * One caller's release handle. Idempotent: calling it twice must not drop the
 * refcount below what other callers still hold.
 */
function makeDisposer(): () => void {
	let released = false

	return () => {
		if (released) return
		released = true

		installed = Math.max(0, installed - 1)
		if (installed === 0) {
			uninstall?.()
			uninstall = null
		}
	}
}

/** Everything recorded so far. */
export function getApiCalls(): ApiCallRecord[] {
	return [...records]
}

export function clearApiCalls(): void {
	records = []
	// Credentials are session state, not observations — drop them on the same reset
	// so a disposed agent leaves no token behind in module memory.
	liveCredentials.clear()
}

/** Path segments that look like identifiers rather than resource names. */
function isIdentifierSegment(segment: string): boolean {
	return (
		/^\d+$/.test(segment) ||
		/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(segment) ||
		/^[0-9a-f]{16,}$/i.test(segment)
	)
}

/**
 * Endpoints whose path names a money- or account-moving action.
 *
 * @remarks
 * `domScanner`'s ACTION_VERBS already classifies these as consequential from button
 * text; without the same rule here, risk is inferred from the HTTP verb alone and
 * an observed `POST /api/orders` reaches the planner as a `reversible` — that is,
 * auto-approved — `create_order` that spends the user's money. The method tells you
 * the shape of a request, never its consequence.
 */
const CONSEQUENTIAL_PATH =
	/(^|\/|_|-)(pay|payment|payments|checkout|charge|charges|order|orders|purchase|purchases|refund|refunds|transfer|transfers|payout|payouts|withdraw|withdrawal|subscribe|subscription|subscriptions|invoice|invoices|billing)(s?)($|\/|_|-|\{)/i

const METHOD_VERBS: Record<string, { verb: string; risk: ApiCapabilityDescriptor['risk'] }> = {
	GET: { verb: 'get', risk: 'read' },
	POST: { verb: 'create', risk: 'reversible' },
	PUT: { verb: 'update', risk: 'reversible' },
	PATCH: { verb: 'update', risk: 'reversible' },
	DELETE: { verb: 'delete', risk: 'consequential' },
}

function toSnakeCase(text: string): string {
	return text
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '_')
		.replace(/_{2,}/g, '_')
		.replace(/^_+|_+$/g, '')
}

function singularize(word: string): string {
	if (word.length > 3 && word.endsWith('ies')) return word.slice(0, -3) + 'y'
	if (word.length > 2 && word.endsWith('s') && !word.endsWith('ss')) return word.slice(0, -1)
	return word
}

/**
 * Turn observed calls into capability descriptors.
 *
 * Calls are grouped by method + templated path, so `GET /api/orders/1` and
 * `GET /api/orders/2` become one `get_order(id)` rather than two capabilities.
 */
export function inferApiCapabilities(
	calls: ApiCallRecord[] = getApiCalls()
): ApiCapabilityDescriptor[] {
	const page = typeof window !== 'undefined' ? window.location.href : ''
	const groups = new Map<string, { calls: ApiCallRecord[]; template: string; params: string[] }>()

	for (const call of calls) {
		// Only model calls that succeeded and returned JSON — an HTML page response
		// is a navigation, not an API.
		if (call.status < 200 || call.status >= 300) continue
		if (!call.jsonResponse) continue
		if (!METHOD_VERBS[call.method]) continue

		const segments = call.path.split('/').filter(Boolean)
		if (segments.length === 0) continue

		const params: string[] = []
		const templated = segments.map((segment, index) => {
			if (!isIdentifierSegment(segment)) return segment
			// Name the placeholder after the resource it follows: /orders/123 → {order_id}
			const previous = segments[index - 1]
			const name = previous ? `${singularize(toSnakeCase(previous))}_id` : 'id'
			params.push(name)
			return `{${name}}`
		})

		const template = '/' + templated.join('/')
		const key = `${call.method} ${template}`

		const existing = groups.get(key)
		if (existing) existing.calls.push(call)
		else groups.set(key, { calls: [call], template, params })
	}

	const descriptors: ApiCapabilityDescriptor[] = []

	for (const [, group] of groups) {
		const [first] = group.calls
		const { verb, risk: methodRisk } = METHOD_VERBS[first.method]

		// Reading an invoice is not consequential; creating one is. Only escalate
		// methods that already change something.
		const risk: ApiCapabilityDescriptor['risk'] =
			methodRisk !== 'read' && CONSEQUENTIAL_PATH.test(group.template)
				? 'consequential'
				: methodRisk

		const resourceSegments = group.template
			.split('/')
			.filter((segment) => segment && !segment.startsWith('{'))
			// Drop routing noise so `/api/v2/customers` names itself `customer`.
			.filter((segment) => !/^(api|v\d+|rest|graphql)$/i.test(segment))

		const resource = singularize(toSnakeCase(resourceSegments.at(-1) ?? 'resource'))
		if (!resource) continue

		// Merge body/query field names seen across every call in the group.
		const bodyFields: string[] = []
		const queryFields: string[] = []
		const deferredHeaders: string[] = []
		for (const call of group.calls) {
			for (const name of call.deferredHeaders) {
				if (!deferredHeaders.includes(name)) deferredHeaders.push(name)
			}
			for (const field of Object.keys(call.body ?? {})) {
				if (!bodyFields.includes(field)) bodyFields.push(field)
			}
			for (const field of Object.keys(call.query)) {
				if (!queryFields.includes(field)) queryFields.push(field)
			}
		}

		// Seeing the same endpoint several times is evidence it is a real, stable API.
		const confidence = Math.min(0.9, 0.55 + Math.min(group.calls.length, 4) * 0.05)

		descriptors.push({
			name: `${verb}_${resource}`,
			description:
				`${verb === 'get' ? 'Read' : verb[0].toUpperCase() + verb.slice(1)} ${resource.replace(/_/g, ' ')} ` +
				`via the application's own ${first.method} ${group.template} endpoint.`,
			method: first.method,
			urlTemplate: group.template,
			bodyFields,
			queryFields,
			pathParams: group.params,
			headers: first.headers,
			deferredHeaders,
			risk,
			confidence: Number(confidence.toFixed(2)),
			page,
		})
	}

	return descriptors
}
