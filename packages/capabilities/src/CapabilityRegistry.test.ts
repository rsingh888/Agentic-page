import { describe, expect, it } from 'vitest'

import { CapabilityRegistry } from './CapabilityRegistry'
import type { CapabilityInput, CapabilitySource } from './types'

function makeCapability(
	name: string,
	source: CapabilitySource,
	overrides: Partial<CapabilityInput> = {}
): CapabilityInput {
	return {
		name,
		description: `Does ${name}`,
		inputSchema: { type: 'object', properties: {} },
		source,
		executionType: source === 'native_webmcp' ? 'webmcp' : 'dom',
		risk: 'read',
		execute: async () => ({ content: `${name} ran` }),
		...overrides,
	}
}

describe('CapabilityRegistry', () => {
	it('normalizes names and fills in defaults', () => {
		const registry = new CapabilityRegistry()

		const capability = registry.register(makeCapability('Search Customers!', 'dom'))

		expect(capability.name).toBe('search_customers')
		expect(capability.id).toBe('dom:search_customers')
		expect(capability.confidence).toBe(1)
	})

	it('caps site-authored descriptions at the documented budget', () => {
		const registry = new CapabilityRegistry()

		const capability = registry.register(
			makeCapability('search', 'native_webmcp', { description: 'x'.repeat(900) })
		)

		expect(capability.description.length).toBeLessThanOrEqual(503) // 500 + '...'
	})

	it('prefers a natively declared tool over an equivalent generated one', () => {
		const registry = new CapabilityRegistry()

		registry.register(makeCapability('add_customer', 'dom', { confidence: 0.9 }))
		registry.register(makeCapability('create_customer', 'native_webmcp'))

		const exposed = registry.list()

		expect(exposed).toHaveLength(1)
		expect(exposed[0].source).toBe('native_webmcp')
		expect(exposed[0].name).toBe('create_customer')
	})

	it('keeps genuinely different actions on the same object', () => {
		const registry = new CapabilityRegistry()

		registry.register(makeCapability('create_customer', 'dom'))
		registry.register(makeCapability('delete_customer', 'dom'))
		registry.register(makeCapability('search_customer', 'dom'))

		expect(
			registry
				.list()
				.map((capability) => capability.name)
				.sort()
		).toEqual(['create_customer', 'delete_customer', 'search_customer'])
	})

	it('reports what deduplication hid, and why', () => {
		const registry = new CapabilityRegistry()

		registry.register(makeCapability('add_customer', 'dom'))
		registry.register(makeCapability('create_customer', 'native_webmcp'))

		const shadowed = registry.shadowed()

		expect(shadowed).toHaveLength(1)
		expect(shadowed[0].capability.name).toBe('add_customer')
		expect(shadowed[0].shadowedBy.name).toBe('create_customer')
	})

	it('hides capabilities below the confidence floor', () => {
		const registry = new CapabilityRegistry()

		registry.register(makeCapability('search_orders', 'dom', { confidence: 0.4 }))
		registry.register(makeCapability('list_invoices', 'dom', { confidence: 0.8 }))

		const exposed = registry.list({ minConfidence: 0.6 })

		expect(exposed.map((capability) => capability.name)).toEqual(['list_invoices'])
	})

	it('scopes capabilities to the page they were found on', () => {
		const registry = new CapabilityRegistry()

		registry.register(makeCapability('search_orders', 'dom', { page: 'https://a.example/orders' }))
		registry.register(makeCapability('list_invoices', 'dom', { page: 'https://a.example/billing' }))

		const exposed = registry.list({ page: 'https://a.example/orders' })

		expect(exposed.map((capability) => capability.name)).toEqual(['search_orders'])
	})

	it('refreshes one source without disturbing developer-defined tools', () => {
		const registry = new CapabilityRegistry()

		registry.register(makeCapability('cancel_order', 'developer_defined'))
		registry.register(makeCapability('search_products', 'dom'))

		registry.unregisterBySource('dom')

		expect(registry.all().map((capability) => capability.name)).toEqual(['cancel_order'])
	})

	it('emits a change event when the exposed set changes', () => {
		const registry = new CapabilityRegistry()
		let changes = 0
		registry.addEventListener('change', () => changes++)

		registry.register(makeCapability('search_products', 'dom'))
		registry.unregister('dom:search_products')

		expect(changes).toBe(2)
	})
})

describe('page scoping', () => {
	function scoped(page: string | undefined) {
		const registry = new CapabilityRegistry()
		registry.register({
			name: 'checkout',
			description: 'Checkout on the cart page',
			inputSchema: { type: 'object', properties: {} },
			source: 'dom',
			executionType: 'dom',
			risk: 'reversible',
			confidence: 1,
			page: 'https://shop.example/cart',
			execute: async () => ({ content: '' }),
		})
		registry.register({
			name: 'global_search',
			description: 'Available anywhere',
			inputSchema: { type: 'object', properties: {} },
			source: 'developer_defined',
			executionType: 'javascript',
			risk: 'read',
			confidence: 1,
			execute: async () => ({ content: '' }),
		})
		return registry.list({ page }).map((capability) => capability.name)
	}

	it('returns everything when no page is given', () => {
		expect(scoped(undefined).sort()).toEqual(['checkout', 'global_search'])
	})

	it('returns page-scoped capabilities on their own page', () => {
		expect(scoped('https://shop.example/cart').sort()).toEqual(['checkout', 'global_search'])
	})

	it('withholds capabilities scoped to another route', () => {
		expect(scoped('https://shop.example/account')).toEqual(['global_search'])
	})

	it('withholds page-scoped capabilities when the page is unknown', () => {
		// Empty string means "scope me, but I don't know where I am" — pre-navigation
		// or about:blank. It used to skip the filter entirely and leak every route's
		// capabilities into one toolset.
		expect(scoped('')).toEqual(['global_search'])
	})
})

describe('registerAll', () => {
	const inputs = [
		{
			name: 'Search Customers',
			description: 'one',
			inputSchema: { type: 'object' as const, properties: {} },
			source: 'dom' as const,
			executionType: 'dom' as const,
			risk: 'read' as const,
			confidence: 1,
			execute: async () => ({ content: '' }),
		},
		{
			name: 'create pull request review comment for repository',
			description: 'two',
			inputSchema: { type: 'object' as const, properties: {} },
			source: 'dom' as const,
			executionType: 'dom' as const,
			risk: 'read' as const,
			confidence: 1,
			execute: async () => ({ content: '' }),
		},
	]

	it('normalizes exactly as register does', () => {
		const batched = new CapabilityRegistry()
		const singly = new CapabilityRegistry()

		const fromBatch = batched.registerAll(inputs)
		const fromSingle = inputs.map((input) => singly.register(input))

		// The two code paths were duplicated; this pins them together.
		expect(fromBatch.map((c) => c.name)).toEqual(fromSingle.map((c) => c.name))
		expect(fromBatch.map((c) => c.id)).toEqual(fromSingle.map((c) => c.id))
		expect(fromBatch[1].name.length).toBeLessThanOrEqual(30)
		expect(fromBatch[1].name).toMatch(/^[a-z0-9_-]+$/)
	})

	it('emits a single change event for the whole batch', () => {
		const registry = new CapabilityRegistry()
		let changes = 0
		registry.addEventListener('change', () => changes++)

		registry.registerAll(inputs)

		expect(changes).toBe(1)
	})

	it('emits nothing for an empty batch', () => {
		const registry = new CapabilityRegistry()
		let changes = 0
		registry.addEventListener('change', () => changes++)

		registry.registerAll([])

		expect(changes).toBe(0)
	})
})
