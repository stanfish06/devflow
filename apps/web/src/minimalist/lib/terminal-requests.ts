import { useLayoutEffect, useRef } from 'react'

import { useMountEffect } from '@/hooks/useMountEffect'

const TERMINAL_REQUEST = 'minimalist:terminal-request'

/**
 * Ask the open task page for its terminal (the ⌃` shortcut). The page owns the pane: it opens it
 * when it's closed, and otherwise moves focus between the terminal and the composer. Off a task
 * page nothing listens, so the request does nothing.
 */
export function requestTerminal() {
	window.dispatchEvent(new CustomEvent(TERMINAL_REQUEST))
}

/** Calls `onRequest` for terminal requests while the caller is mounted and `enabled`. */
export function useTerminalRequests(onRequest: () => void, enabled = true) {
	const handle = useRef(onRequest)
	const enabledRef = useRef(enabled)
	useLayoutEffect(() => {
		handle.current = onRequest
		enabledRef.current = enabled
	}, [onRequest, enabled])
	useMountEffect(() => {
		const onEvent = () => {
			if (enabledRef.current) handle.current()
		}
		window.addEventListener(TERMINAL_REQUEST, onEvent)
		return () => window.removeEventListener(TERMINAL_REQUEST, onEvent)
	})
}

const TERMINAL_INPUT = '.task-term .term-input'
const COMPOSER_INPUT = [
	'.task-thread:not([hidden]) .composer textarea:not([disabled])',
	'.task-thread:not([hidden]) .composer [contenteditable="true"]',
].join(', ')

/** Move focus from the terminal to the composer, or from anywhere else to the terminal. */
export function toggleTerminalFocus(root: ParentNode = document) {
	const terminal = root.querySelector<HTMLElement>(TERMINAL_INPUT)
	const inTerminal = Boolean(terminal && document.activeElement?.closest('.task-term'))
	const target = inTerminal ? root.querySelector<HTMLElement>(COMPOSER_INPUT) : terminal
	target?.focus({ preventScroll: true })
}
