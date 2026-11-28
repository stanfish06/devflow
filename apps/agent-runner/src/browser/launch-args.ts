/**
 * How Chromium is pointed at a sandbox's SOCKS bridge. Playwright turns the proxy option into
 * `--proxy-server=socks5://127.0.0.1:<port>` and `--proxy-bypass-list=<-loopback>`.
 *
 * `<-loopback>` removes Chromium's built-in bypass for localhost, 127.0.0.1 and [::1], so those go
 * through the proxy too and reach the agent's own loopback. Playwright adds it by default, but the
 * default can be turned off from the environment, so it is passed explicitly.
 */
import type { BrowserProxy } from './browser-launcher'

export const PROXY_LOOPBACK = '<-loopback>'

/** The proxy for a SOCKS5 bridge listening on the daemon host's loopback at `port`. */
export function socksProxy(port: number): BrowserProxy {
	return { server: `socks5://127.0.0.1:${port}`, bypass: PROXY_LOOPBACK }
}
