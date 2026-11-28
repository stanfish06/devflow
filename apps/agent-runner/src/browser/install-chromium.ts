/**
 * Downloads the task browser's Chromium into DEVFLOW_HOME/browsers ahead of its first start, with
 * the same pinned Playwright and the same check as the daemon: an installed Chromium is left as
 * is. `bun run devflow up` runs it when DEVFLOW_PREFETCH_CHROMIUM=1.
 *
 *   bun --bun src/browser/install-chromium.ts
 */
import { ensureChromium } from './browser-install'
import { browsersDir, devflowHome } from './browser-paths'

if (import.meta.main) {
	const browsersPath = browsersDir(devflowHome())
	try {
		const executable = await ensureChromium(browsersPath)
		console.log(`Chromium for the task browser is ready: ${executable}`)
	} catch (error) {
		console.error(`Could not install Chromium for the task browser into ${browsersPath}:`, error)
		process.exitCode = 1
	}
}
