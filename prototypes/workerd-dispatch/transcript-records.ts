// A native transcript can end mid-write at the kill and receive further lines after reopening.
type TranscriptRow = {
	type?: string
	isMeta?: boolean
	message?: { content?: unknown }
	payload?: { role?: string; content?: unknown }
}

export function* transcriptRecords(text: string): Generator<TranscriptRow> {
	let interrupted = false
	for (const [index, line] of text.split(/\r?\n/).entries()) {
		if (!line.trim()) continue
		try {
			yield JSON.parse(line)
		} catch (error) {
			if (
				!interrupted &&
				error instanceof SyntaxError &&
				/unexpected (?:eof|end)|unterminated string/i.test(error.message)
			) {
				interrupted = true
				continue
			}
			throw new Error('Invalid native transcript record on line ' + (index + 1), { cause: error })
		}
	}
}

if (import.meta.main) {
	for (const row of transcriptRecords(await Bun.file(process.argv[2]).text())) console.log(JSON.stringify(row))
}
