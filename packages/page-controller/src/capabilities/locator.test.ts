import { beforeEach, describe, expect, it } from 'vitest'

import { buildLocator, isResolvable, resolveLocator } from './locator'

beforeEach(() => {
	document.body.innerHTML = ''
})

describe('buildLocator', () => {
	it('always captures an xpath, even when a strong selector exists', () => {
		document.body.innerHTML = `<form><input id="email" /></form>`
		const locator = buildLocator(document.querySelector('input')!)

		expect(locator.selector).toBe('#email')
		// The documented "ordered fallbacks" only exist if the fallback is populated.
		expect(locator.path).toBeTruthy()
	})

	it('gives an otherwise unanchorable element something to resolve by', () => {
		// No id, name, testid, aria-label or text: the selector strategy has nothing.
		document.body.innerHTML = `<div><span></span><input /></div>`
		const locator = buildLocator(document.querySelector('input')!)

		expect(locator.selector).toBeUndefined()
		expect(locator.text).toBeUndefined()
		expect(resolveLocator(locator)).toBe(document.querySelector('input'))
	})

	it('indexes a path step only when siblings share the tag', () => {
		document.body.innerHTML = `<div><p>a</p><p>b</p></div>`
		const first = buildLocator(document.querySelectorAll('p')[0] as HTMLElement)
		const second = buildLocator(document.querySelectorAll('p')[1] as HTMLElement)

		// The wrapping div is unique, so it needs no index; the paragraphs are not.
		expect(second.path).toBe('body > div > p:nth-of-type(2)')
		expect(resolveLocator(first)?.textContent).toBe('a')
		expect(resolveLocator(second)?.textContent).toBe('b')
	})
})

describe('resolveLocator scoping', () => {
	const TWO_FORMS = `
		<form id="first"><input name="q" value="first" /><button>Go</button></form>
		<form id="second"><input name="q" value="second" /><button>Go</button></form>
	`

	it('returns the first document-wide match when unscoped', () => {
		document.body.innerHTML = TWO_FORMS
		const found = resolveLocator({ selector: 'input[name="q"]', tagName: 'input' })

		expect((found as HTMLInputElement).value).toBe('first')
	})

	it('resolves within the supplied scope, not the whole document', () => {
		document.body.innerHTML = TWO_FORMS
		const second = document.querySelector<HTMLElement>('#second')!

		// The bug this guards: an ambiguous selector silently driving form #1.
		const found = resolveLocator({ selector: 'input[name="q"]', tagName: 'input' }, second)

		expect((found as HTMLInputElement).value).toBe('second')
	})

	it('rejects a structural match that falls outside the scope', () => {
		// No name/id anywhere: the selector strategy has nothing, so the positional
		// path is what resolves — and containment is the only thing separating them.
		document.body.innerHTML = `
			<div id="first"><input /></div>
			<div id="second"><input /></div>
		`
		const first = document.querySelector<HTMLElement>('#first')!
		const second = document.querySelector<HTMLElement>('#second')!
		const secondInput = second.querySelector<HTMLElement>('input')!

		const locator = buildLocator(secondInput)

		expect(locator.selector).toBeUndefined()
		expect(resolveLocator(locator, second)).toBe(secondInput)
		expect(resolveLocator(locator, first)).toBeNull()
	})

	it('falls back through selector, xpath and text in that order', () => {
		document.body.innerHTML = `<div id="box"><button>Submit</button></div>`
		const button = document.querySelector<HTMLElement>('button')!
		const locator = buildLocator(button)

		expect(locator.selector).toBeUndefined()
		expect(locator.text).toBe('Submit')
		expect(resolveLocator(locator)).toBe(button)

		// Restructure so the positional path goes stale; the text anchor must still find it.
		document.body.innerHTML = `<section><div><div id="box"><button>Submit</button></div></div></section>`
		expect(resolveLocator(locator)?.textContent).toBe('Submit')
	})

	it('reports an unresolvable locator rather than guessing', () => {
		document.body.innerHTML = `<div></div>`

		expect(resolveLocator({ selector: '#gone', tagName: 'input' })).toBeNull()
		expect(isResolvable({ selector: '#gone', tagName: 'input' })).toBe(false)
	})

	it('survives a malformed selector by falling through', () => {
		document.body.innerHTML = `<div id="box"><input /></div>`
		const input = document.querySelector<HTMLElement>('input')!
		const locator = { ...buildLocator(input), selector: '<<not a selector>>' }

		expect(resolveLocator(locator)).toBe(input)
	})
})
