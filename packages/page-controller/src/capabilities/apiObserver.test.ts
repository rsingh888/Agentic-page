import { beforeEach, describe, expect, it } from 'vitest'

import {
	type ApiCallRecord,
	classifyHeader,
	clearApiCalls,
	getApiCalls,
	inferApiCapabilities,
	observeApiCalls,
	redactHeaders,
} from './apiObserver'

function call(overrides: Partial<ApiCallRecord> = {}): ApiCallRecord {
	return {
		method: 'GET',
		url: 'https://app.example/api/customers',
		path: '/api/customers',
		query: {},
		headers: {},
		deferredHeaders: [],
		status: 200,
		jsonResponse: true,
		observedAt: Date.now(),
		...overrides,
	}
}

describe('inferApiCapabilities', () => {
	beforeEach(() => {
		// happy-dom serves pages from localhost; the descriptors only carry the URL.
	})

	it('names a capability after the resource and HTTP verb', () => {
		const [capability] = inferApiCapabilities([
			call({ method: 'POST', path: '/api/customers', body: { name: 'A', email: 'a@b.c' } }),
		])

		expect(capability.name).toBe('create_customer')
		expect(capability.risk).toBe('reversible')
		expect(capability.bodyFields).toEqual(['name', 'email'])
	})

	it('classifies DELETE as consequential and GET as read', () => {
		const capabilities = inferApiCapabilities([
			call({ method: 'DELETE', path: '/api/customers/42' }),
			call({ method: 'GET', path: '/api/orders' }),
		])

		const remove = capabilities.find((capability) => capability.name.startsWith('delete'))!
		const read = capabilities.find((capability) => capability.name.startsWith('get'))!

		expect(remove.risk).toBe('consequential')
		expect(read.risk).toBe('read')
	})

	it('collapses identifier path segments into one templated capability', () => {
		const capabilities = inferApiCapabilities([
			call({ path: '/api/orders/1' }),
			call({ path: '/api/orders/2' }),
			call({ path: '/api/orders/3' }),
		])

		expect(capabilities).toHaveLength(1)
		expect(capabilities[0].urlTemplate).toBe('/api/orders/{order_id}')
		expect(capabilities[0].pathParams).toEqual(['order_id'])
	})

	it('strips routing noise from the resource name', () => {
		const [capability] = inferApiCapabilities([call({ path: '/api/v2/invoices' })])

		expect(capability.name).toBe('get_invoice')
	})

	it('ignores failed responses and non-JSON responses', () => {
		const capabilities = inferApiCapabilities([
			call({ status: 500 }),
			call({ path: '/page', jsonResponse: false }),
		])

		expect(capabilities).toHaveLength(0)
	})

	it('grows confidence with repeated observations, but never to certainty', () => {
		const once = inferApiCapabilities([call({ path: '/api/customers' })])[0]
		const often = inferApiCapabilities([
			call({ path: '/api/tickets' }),
			call({ path: '/api/tickets' }),
			call({ path: '/api/tickets' }),
			call({ path: '/api/tickets' }),
		])[0]

		expect(often.confidence).toBeGreaterThan(once.confidence)
		expect(often.confidence).toBeLessThan(1)
	})

	it('merges body and query fields seen across calls to the same endpoint', () => {
		const [capability] = inferApiCapabilities([
			call({ method: 'POST', path: '/api/customers', body: { name: 'A' } }),
			call({ method: 'POST', path: '/api/customers', body: { name: 'B', phone: '1' } }),
		])

		expect(capability.bodyFields).toEqual(['name', 'phone'])
	})

	it('keeps only replayable headers, never cookies', () => {
		const [capability] = inferApiCapabilities([
			call({
				method: 'POST',
				path: '/api/customers',
				headers: { 'x-csrf-token': 'abc', 'content-type': 'application/json' },
			}),
		])

		expect(capability.headers['x-csrf-token']).toBe('abc')
		expect(capability.headers.cookie).toBeUndefined()
	})
})

describe('risk inference', () => {
	it('escalates a money-moving path above what the HTTP verb implies', () => {
		const [orders] = inferApiCapabilities([call({ method: 'POST', path: '/api/orders' })])
		const [refund] = inferApiCapabilities([call({ method: 'POST', path: '/api/refunds' })])
		const [checkout] = inferApiCapabilities([call({ method: 'PUT', path: '/api/checkout' })])

		// POST alone would say `reversible`, which the policy engine auto-approves.
		expect(orders.risk).toBe('consequential')
		expect(refund.risk).toBe('consequential')
		expect(checkout.risk).toBe('consequential')
	})

	it('leaves reads alone even on a money-moving path', () => {
		const [capability] = inferApiCapabilities([call({ method: 'GET', path: '/api/invoices' })])

		// Reading an invoice is not spending money.
		expect(capability.risk).toBe('read')
	})

	it('does not escalate an unrelated resource that merely contains a keyword', () => {
		const [capability] = inferApiCapabilities([call({ method: 'POST', path: '/api/reorderings' })])

		expect(capability.risk).toBe('reversible')
	})
})

describe('credential handling', () => {
	it('carries forward the names of credential headers, never their values', () => {
		const [capability] = inferApiCapabilities([
			call({
				method: 'POST',
				path: '/api/customers',
				headers: { 'x-csrf-token': 'csrf-123' },
				deferredHeaders: ['authorization'],
			}),
		])

		expect(capability.deferredHeaders).toEqual(['authorization'])
		expect(JSON.stringify(capability)).not.toContain('Bearer')
		expect(Object.keys(capability.headers)).toEqual(['x-csrf-token'])
	})

	it('redacts secret-looking headers for display without touching the rest', () => {
		expect(
			redactHeaders({
				'content-type': 'application/json',
				authorization: 'Bearer sk-live-abc',
				'x-csrf-token': 'csrf-123',
				'x-request-id': 'req-7',
			})
		).toEqual({
			'content-type': 'application/json',
			authorization: '« redacted »',
			'x-csrf-token': '« redacted »',
			'x-request-id': 'req-7',
		})
	})

	it('classifies credential headers ahead of the generic x- rule', () => {
		expect(classifyHeader('authorization')).toBe('credential')
		expect(classifyHeader('x-api-key')).toBe('credential')
		expect(classifyHeader('x-csrf-token')).toBe('replayable')
		expect(classifyHeader('cookie')).toBe('forbidden')
		expect(classifyHeader('user-agent')).toBe('ignored')
	})
})

/*
 * These cases compare `window.fetch` by identity to prove the patches were applied
 * and later restored exactly, so the method is referenced rather than called.
 */
/* eslint-disable @typescript-eslint/unbound-method */
describe('observeApiCalls lifecycle', () => {
	beforeEach(() => clearApiCalls())

	it('keeps observing while a second caller still holds it', () => {
		const originalFetch = window.fetch

		const stopFirst = observeApiCalls()
		const stopSecond = observeApiCalls()

		expect(window.fetch).not.toBe(originalFetch)

		// The first agent disposing must not unpatch networking for the second.
		stopFirst()
		expect(window.fetch).not.toBe(originalFetch)

		stopSecond()
		expect(window.fetch).toBe(originalFetch)
	})

	it('hands the second caller a real disposer, not a no-op', () => {
		const originalFetch = window.fetch

		const stopFirst = observeApiCalls()
		const stopSecond = observeApiCalls()

		// Released in the other order: whoever finishes last does the unpatching.
		stopSecond()
		expect(window.fetch).not.toBe(originalFetch)

		stopFirst()
		expect(window.fetch).toBe(originalFetch)
	})

	it('ignores a disposer called twice rather than stranding the patches', () => {
		const originalFetch = window.fetch

		const stopFirst = observeApiCalls()
		const stopSecond = observeApiCalls()

		stopFirst()
		stopFirst()
		// The double release must not have consumed the second caller's refcount.
		expect(window.fetch).not.toBe(originalFetch)

		stopSecond()
		expect(window.fetch).toBe(originalFetch)
	})

	it('records a reused XMLHttpRequest once per send, not once per send squared', () => {
		// Stub `send` before installing, so the observer patches over a no-op and the
		// test issues no real network traffic. `loadend` is then dispatched by hand.
		const realSend = XMLHttpRequest.prototype.send
		XMLHttpRequest.prototype.send = function () {}

		const stop = observeApiCalls()

		try {
			const xhr = new XMLHttpRequest()
			// Two sends on one object: before `{ once: true }`, send #1's listener was
			// still attached during send #2, so the second completion recorded twice.
			for (const path of ['/api/one', '/api/two']) {
				xhr.open('GET', new URL(path, window.location.origin).href)
				xhr.send()
				xhr.dispatchEvent(new Event('loadend'))
			}

			expect(getApiCalls().map((call) => call.path)).toEqual(['/api/one', '/api/two'])
		} finally {
			stop()
			XMLHttpRequest.prototype.send = realSend
		}
	})
})
/* eslint-enable @typescript-eslint/unbound-method */
