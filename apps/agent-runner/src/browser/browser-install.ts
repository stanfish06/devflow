/**
 * Installs the pinned Playwright Chromium into DEVFLOW_HOME/browsers on first use.
 *
 * Playwright reads PLAYWRIGHT_BROWSERS_PATH once, when its bundle first loads, so the daemon loads
 * playwright-core only through `loadPlaywright`, after pointing that variable at DEVFLOW_HOME.
 * Loading it lazily also keeps the 3 MB bundle off the daemon's startup path.
 */
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'

import logger from '@/logger'

/** The full Chromium build (not the headless shell): one download serves headless runs and screencasts. */
export const CHROMIUM_EXECUTABLE = 'chromium'

type PlaywrightModule = typeof import('playwright-core')

// playwright-core exports its browser registry (the code behind `playwright install`) from this
// subpath without type declarations. Only the members used here are declared.
interface PlaywrightExecutable {
	readonly name: string
	readonly directory: string | undefined
	executablePath(): string | undefined
}

interface PlaywrightCoreBundle {
	getPlaywrightVersion(): string
	readonly registry: {
		readonly registry: {
			findExecutable(name: string): PlaywrightExecutable | undefined
			install(executables: PlaywrightExecutable[], options?: { force?: boolean }): Promise<void>
		}
		readonly registryDirectory: string
		browserDirectoryToMarkerFilePath(browserDirectory: string): string
	}
}

// A literal specifier, so `bun build --compile` bundles the subpath into the daemon binary.
const importCoreBundle = (): Promise<PlaywrightCoreBundle> =>
	// @ts-expect-error - playwright-core ships lib/coreBundle without type declarations
	import('playwright-core/lib/coreBundle')

/**
 * Whether this is a `bun build --compile` binary. Playwright downloads browsers in a forked child
 * running one of its own scripts; a compiled binary cannot run that script and would start a second
 * copy of itself instead, so it must never download.
 */
function isCompiledBinary(): boolean {
	return typeof Bun !== 'undefined' && (Bun.main.startsWith('/$bunfs/') || /^[A-Z]:[\\/]~BUN[\\/]/i.test(Bun.main))
}

let loaded: { readonly browsersPath: string; readonly playwright: Promise<PlaywrightModule> } | undefined
const installs = new Map<string, Promise<string>>()

async function importPlaywright(browsersPath: string): Promise<PlaywrightModule> {
	process.env.PLAYWRIGHT_BROWSERS_PATH = browsersPath
	const [playwright, bundle] = await Promise.all([import('playwright-core'), importCoreBundle()])
	if (resolve(bundle.registry.registryDirectory) !== resolve(browsersPath)) {
		throw new Error(
			`Playwright was already loaded with browsers in ${bundle.registry.registryDirectory}, not ${browsersPath}`,
		)
	}
	return playwright
}

/** playwright-core, loaded with its browser registry at `browsersPath`. */
export function loadPlaywright(browsersPath: string): Promise<PlaywrightModule> {
	if (loaded && loaded.browsersPath !== browsersPath) {
		return Promise.reject(
			new Error(`Playwright is already loaded with browsers in ${loaded.browsersPath}, not ${browsersPath}`),
		)
	}
	if (!loaded) {
		const playwright = importPlaywright(browsersPath)
		loaded = { browsersPath, playwright }
		// A failed load (a broken bundle) may be retried by the next start.
		playwright.catch(() => {
			if (loaded?.playwright === playwright) loaded = undefined
		})
	}
	return loaded.playwright
}

async function installChromium(browsersPath: string): Promise<string> {
	await loadPlaywright(browsersPath)
	const bundle = await importCoreBundle()
	const { registry } = bundle
	const executable = registry.registry.findExecutable(CHROMIUM_EXECUTABLE)
	if (!executable?.directory) throw new Error('This Playwright build has no Chromium for this platform')
	const executablePath = executable.executablePath()
	if (!executablePath) throw new Error('This Playwright build has no Chromium executable for this platform')
	const marker = registry.browserDirectoryToMarkerFilePath(executable.directory)
	if (existsSync(marker) && existsSync(executablePath)) return executablePath
	if (isCompiledBinary()) {
		throw new Error(
			`Chromium is not installed in ${browsersPath}, and this devflow build cannot download it. Run \`PLAYWRIGHT_BROWSERS_PATH=${browsersPath} bunx playwright-core@${bundle.getPlaywrightVersion()} install chromium\`, then start the browser again.`,
		)
	}

	logger.info({ browsersPath, directory: executable.directory }, 'Downloading Chromium for the task browser')
	// Playwright's installer sets process.exitCode = 1 when a download fails. That is right for its
	// CLI and wrong for a daemon, which must not exit non-zero later because one download failed.
	const exitCode = process.exitCode
	try {
		await registry.registry.install([executable], { force: false })
	} finally {
		process.exitCode = exitCode
	}
	if (!existsSync(executablePath)) throw new Error(`Chromium was not installed at ${executablePath}`)
	logger.info({ executablePath }, 'Chromium for the task browser is installed')
	return executablePath
}

/**
 * The Chromium executable in `browsersPath`, downloading it first when missing. Concurrent callers
 * share one download.
 */
export function ensureChromium(browsersPath: string): Promise<string> {
	const running = installs.get(browsersPath)
	if (running) return running
	const install = installChromium(browsersPath).finally(() => installs.delete(browsersPath))
	installs.set(browsersPath, install)
	return install
}
