import { beforeEach, describe, expect, it } from 'vitest'

import { executeDomCapability } from './domExecutor'
import { scanDomCapabilities } from './domScanner'

/** happy-dom reports zero-size rects, which the scanner's visibility check rejects. */
beforeEach(() => {
	document.body.innerHTML = ''
	Object.defineProperty(HTMLElement.prototype, 'getBoundingClientRect', {
		configurable: true,
		value: () => ({ width: 200, height: 30, top: 0, left: 0, right: 200, bottom: 30 }),
	})
})

/**
 * Two structurally identical search forms with *colliding* locators — no unique id
 * anywhere, so `buildLocator` falls through to `input[name="name"]`, which matches
 * in both. Unique ids would make every strategy unambiguous and hide the bug.
 */
const TWO_SEARCH_FORMS = `
	<section>
		<form>
			<h2>Customer Search</h2>
			<label>Name <input name="name" data-which="customer" /></label>
			<button type="submit">Search</button>
		</form>
	</section>
	<section>
		<form>
			<h2>Supplier Search</h2>
			<label>Name <input name="name" data-which="supplier" /></label>
			<button type="submit">Search</button>
		</form>
	</section>
`

const valueOf = (which: string): string =>
	document.querySelector<HTMLInputElement>(`input[data-which="${which}"]`)!.value

describe('executeDomCapability', () => {
	it('drives the form its capability was generated from, not a lookalike', async () => {
		document.body.innerHTML = TWO_SEARCH_FORMS

		const [customers, suppliers] = scanDomCapabilities()
		expect(customers).toBeDefined()
		expect(suppliers).toBeDefined()

		const result = await executeDomCapability(suppliers, { name: 'Acme' })

		expect(result.success).toBe(true)
		// The bug: both forms expose `input[name="name"]`, and a document-wide
		// querySelector returns the first one, so the supplier capability filled the
		// customer form and reported success.
		expect(valueOf('supplier')).toBe('Acme')
		expect(valueOf('customer')).toBe('')
	})

	it('refuses to act when its container is gone rather than guessing', async () => {
		document.body.innerHTML = TWO_SEARCH_FORMS
		const [, suppliers] = scanDomCapabilities()

		// The supplier form is replaced; only the lookalike remains.
		document.body.innerHTML = `
			<section>
				<form>
					<h2>Customer Search</h2>
					<label>Name <input name="name" data-which="customer" /></label>
					<button type="submit">Search</button>
				</form>
			</section>
		`

		const result = await executeDomCapability(suppliers, { name: 'Acme' })

		expect(result.success).toBe(false)
		expect(result.message).toMatch(/no longer/i)
		// Silently driving the surviving lookalike would be the worst outcome.
		expect(valueOf('customer')).toBe('')
	})

	it('fails loudly when a required field is missing', async () => {
		document.body.innerHTML = `
			<form>
				<h2>Customer Search</h2>
				<label>Name <input name="name" required /></label>
				<button type="submit">Search</button>
			</form>
		`
		const [capability] = scanDomCapabilities()

		const result = await executeDomCapability(capability, {})

		expect(result.success).toBe(false)
		expect(result.message).toContain('name')
	})
})
