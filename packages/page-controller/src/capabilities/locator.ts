/**
 * Copyright (c) 2026 EqualByte
 * All rights reserved.
 *
 * Durable element locators for generated capabilities.
 *
 * @remarks
 * The agent's normal `[index]` addressing is only valid for the current DOM tree —
 * `updateTree()` reassigns every index. A generated capability, by contrast, is
 * registered once and may be called many steps later, after re-renders and
 * navigations. So generated tools address elements by a resolvable locator with
 * ordered fallbacks, and re-resolve on every call.
 */

/** How to find an element again, in order of preference. */
export interface Locator {
	/** `#id` / `[name=...]` / `[data-testid=...]` — cheap and stable when present. */
	selector?: string
	/**
	 * Structural CSS path (`body > div:nth-of-type(2) > form > input`), always
	 * computed. Survives attribute churn, not restructuring.
	 *
	 * @remarks
	 * A CSS path rather than an XPath because it resolves through the same
	 * `querySelector` as every other strategy, and because `document.evaluate` is not
	 * universally available — happy-dom, which this package's own tests run on, does
	 * not implement it, so an XPath-only fallback would be silently dead code here.
	 */
	path?: string
	/**
	 * XPath captured by the caller, when it has one (the DOM-tree extractor does).
	 * Tried before {@link path} since a caller-supplied expression is better
	 * informed, and skipped entirely in environments without `document.evaluate`.
	 */
	xpath?: string
	/** Visible label/text used as a last-resort anchor. */
	text?: string
	/** Tag name, used to validate that a fallback match is the right kind of element. */
	tagName?: string
}

/** Escape a value for use inside an attribute selector. */
function cssEscapeValue(value: string): string {
	if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(value)
	return value.replace(/["\\]/g, '\\$&')
}

/**
 * Positional CSS path for an element, used as the fallback anchor.
 *
 * @remarks
 * Deliberately below `selector` in the preference order: it survives attribute
 * churn (a regenerated class name, a dropped `id`) but not restructuring, and after
 * a re-render it can resolve to a *different* element in the same position. That is
 * why {@link resolveLocator} verifies containment when a scope is supplied.
 */
function computePath(element: HTMLElement): string {
	const parts: string[] = []
	let node: HTMLElement | null = element

	while (node && node !== node.ownerDocument?.body) {
		const tag = node.tagName.toLowerCase()
		const parent: HTMLElement | null = node.parentElement

		if (!parent) break

		const twins = Array.from(parent.children).filter((child) => child.tagName === node!.tagName)
		parts.unshift(twins.length > 1 ? `${tag}:nth-of-type(${twins.indexOf(node) + 1})` : tag)
		node = parent
	}

	return ['body', ...parts].join(' > ')
}

/**
 * Build the most stable locator we can for an element.
 *
 * Preference order reflects what actually survives a redesign: explicit test hooks
 * and form field names outlive generated class names and DOM position.
 */
export function buildLocator(element: HTMLElement, xpath?: string): Locator {
	// `path` is always populated. Every caller omitted the optional `xpath`
	// argument, which left the only structural anchor undefined and silently reduced
	// the "ordered fallbacks" below to selector-then-text — so an input with no
	// id/name/testid/aria-label produced `{ tagName: 'input' }`, which resolves to
	// nothing and broke the capability on its first call.
	const locator: Locator = {
		path: computePath(element),
		xpath,
		tagName: element.tagName.toLowerCase(),
	}

	const testId =
		element.getAttribute('data-testid') ??
		element.getAttribute('data-test-id') ??
		element.getAttribute('data-test') ??
		element.getAttribute('data-cy')

	if (testId) {
		locator.selector = `[data-testid="${cssEscapeValue(testId)}"]`
		// Keep the exact attribute we matched on, since sites use several spellings.
		if (!element.hasAttribute('data-testid')) {
			const attr = element.hasAttribute('data-test-id')
				? 'data-test-id'
				: element.hasAttribute('data-test')
					? 'data-test'
					: 'data-cy'
			locator.selector = `[${attr}="${cssEscapeValue(testId)}"]`
		}
		return locator
	}

	const id = element.getAttribute('id')
	// Framework-generated ids (`:r3:`, `radix-123`) change every render — useless as anchors.
	if (id && !looksGenerated(id)) {
		locator.selector = `#${cssEscapeValue(id)}`
		return locator
	}

	const name = element.getAttribute('name')
	if (name) {
		locator.selector = `${locator.tagName}[name="${cssEscapeValue(name)}"]`
		return locator
	}

	const ariaLabel = element.getAttribute('aria-label')
	if (ariaLabel) {
		locator.selector = `${locator.tagName}[aria-label="${cssEscapeValue(ariaLabel)}"]`
		return locator
	}

	const text = (element.textContent ?? '').trim()
	if (text && text.length <= 60) locator.text = text

	return locator
}

/** Heuristic for framework-generated ids that are not stable across renders. */
function looksGenerated(id: string): boolean {
	return (
		/^:.*:$/.test(id) || // React useId
		/^(radix|headlessui|mui|mantine|chakra)-/i.test(id) ||
		/^[a-f0-9]{8,}$/i.test(id) ||
		/\d{6,}/.test(id)
	)
}

/**
 * Resolve an XPath, tolerating malformed expressions and DOM implementations that
 * do not support XPath at all (happy-dom has no `document.evaluate`).
 */
function resolveXPath(xpath: string, doc: Document): HTMLElement | null {
	if (typeof doc.evaluate !== 'function' || typeof XPathResult === 'undefined') return null

	try {
		const result = doc.evaluate(xpath, doc, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null)
		const node = result.singleNodeValue
		return node instanceof HTMLElement ? node : null
	} catch {
		return null
	}
}

/** Where a locator is allowed to match: a whole document, or one subtree. */
export type LocatorRoot = Document | HTMLElement

function ownerDocumentOf(root: LocatorRoot): Document {
	return root instanceof Document ? root : (root.ownerDocument ?? document)
}

/** Whether a candidate is inside the search root. A Document contains everything. */
function withinRoot(candidate: HTMLElement, root: LocatorRoot): boolean {
	return root instanceof Document ? true : root.contains(candidate)
}

/**
 * Find the element a locator points at, trying each strategy in turn.
 *
 * @param root
 * Restricts the search to one subtree. **Pass the capability's container** when
 * resolving its fields: a page with two similar forms has two `input[name="q"]`,
 * and a document-wide `querySelector` silently returns the first one — so a
 * capability generated for the second form drives the first. Returns `null` rather
 * than throwing so callers can report which field went missing.
 */
export function resolveLocator(locator: Locator, root: LocatorRoot = document): HTMLElement | null {
	if (locator.selector) {
		try {
			const found = root.querySelector<HTMLElement>(locator.selector)
			if (found) return found
		} catch {
			// Invalid selector — fall through to the next strategy.
		}
	}

	if (locator.xpath) {
		// Absolute, so it is evaluated against the document and then checked against
		// the root rather than being evaluated inside it.
		const found = resolveXPath(locator.xpath, ownerDocumentOf(root))
		if (found && withinRoot(found, root)) return found
	}

	if (locator.path) {
		try {
			// Also document-absolute (it starts at `body`), so the same containment
			// check applies — this is what keeps a scoped lookup from escaping.
			const found = ownerDocumentOf(root).querySelector<HTMLElement>(locator.path)
			if (found && withinRoot(found, root)) return found
		} catch {
			// Fall through to the text anchor.
		}
	}

	if (locator.text) {
		const tag = locator.tagName ?? '*'
		const candidates = Array.from(root.querySelectorAll<HTMLElement>(tag))
		const exact = candidates.find((el) => (el.textContent ?? '').trim() === locator.text)
		if (exact) return exact
	}

	return null
}

/** True when the locator still points at a live, attached element. */
export function isResolvable(locator: Locator, root: LocatorRoot = document): boolean {
	const element = resolveLocator(locator, root)
	return Boolean(element && element.isConnected)
}
