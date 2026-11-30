/**
 * Run with Bun by browser-service.test.ts: the daemon runs on Bun, while vitest runs on Node, so
 * this proves the Playwright launcher works under the daemon's own runtime. Prints one JSON line.
 *
 *   bun drive-browser-under-bun.ts <browsersPath> <profileDir> <url>
 */
import { DEFAULT_BROWSER_VIEWPORT, makePlaywrightLauncher } from '../../../src/browser/browser-launcher'

const [browsersPath, profileDir, url] = process.argv.slice(2)
if (!browsersPath || !profileDir || !url) throw new Error('usage: <browsersPath> <profileDir> <url>')

const launcher = makePlaywrightLauncher(browsersPath)
await launcher.install()
const browser = await launcher.launchPersistentContext(profileDir, {
	proxy: null,
	viewport: DEFAULT_BROWSER_VIEWPORT,
	ignoreHTTPSErrors: true,
})
try {
	const navigation = await browser.page.goto(url, 30_000)
	const title = await browser.page.title()
	const snapshot = await browser.page.snapshot(15_000)
	process.stdout.write(
		`${JSON.stringify({ runtime: typeof Bun === 'undefined' ? 'node' : 'bun', navigation, title, snapshot })}\n`,
	)
} finally {
	await browser.close()
}
