/**
 * An http(s) URL to open, or why it cannot be opened. A bare `localhost:5173` gets `http://`.
 * Other schemes are refused: the browser runs on the daemon host, so `file:` would read the host's
 * files rather than the sandbox's.
 */
export function normalizeBrowserUrl(input: string): { readonly url: string } | { readonly error: string } {
	const trimmed = input.trim()
	if (trimmed === 'about:blank') return { url: trimmed }
	const hasScheme =
		/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ||
		/^(?:about|data|javascript|file|blob|chrome|view-source):/i.test(trimmed)
	const candidate = hasScheme ? trimmed : `http://${trimmed}`
	let url: URL
	try {
		url = new URL(candidate)
	} catch {
		return { error: `"${input}" is not a valid URL.` }
	}
	if (url.protocol !== 'http:' && url.protocol !== 'https:') {
		return { error: `Only http and https URLs can be opened in the task browser, not ${url.protocol} URLs.` }
	}
	return { url: url.href }
}
