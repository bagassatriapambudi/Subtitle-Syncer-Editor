/**
 * Pure SRT & WebVTT parser and serializer with BOM, CRLF, and VTT settings support.
 */
import type { ExportOptions, ParseResult, SubtitleCue, SubtitleFormat } from '../types/subtitle';
import { formatTimecode, parseTimecode } from './timecode';

function createCueId(): string {
	if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
		return crypto.randomUUID();
	}
	return `cue-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

export function detectFormat(rawText: string, filename?: string): SubtitleFormat {
	const ext = filename?.toLowerCase() ?? '';
	if (ext.endsWith('.vtt')) return 'vtt';
	const trimmed = rawText.replace(/^\uFEFF/, '').trimStart();
	if (/^WEBVTT(?:[ \t\r\n]|$)/.test(trimmed)) return 'vtt';
	return 'srt';
}

export function parseSubtitle(rawText: string, filename?: string): ParseResult {
	const hadBom = rawText.startsWith('\uFEFF');
	const normalized = rawText
		.replace(/^\uFEFF/, '')
		.replace(/\r\n/g, '\n')
		.replace(/\r/g, '\n')
		.replace(/^[ \t]+$/gm, '');

	const format = detectFormat(normalized, filename);
	const blocks = normalized
		.split(/\n{2,}/)
		.map((b) => b.trim())
		.filter((b) => b.length > 0);

	const cues: SubtitleCue[] = [];
	let skippedBlocks = 0;

	for (let i = 0; i < blocks.length; i++) {
		const block = blocks[i];

		if (format === 'vtt') {
			if (i === 0 && /^WEBVTT(?:[ \t\n]|$)/.test(block)) {
				continue;
			}
			if (/^(?:NOTE|STYLE|REGION)(?:[ \t\n]|$)/.test(block)) {
				continue;
			}
		}

		const lines = block.split('\n');
		const arrowIdx = lines.findIndex((line) => line.includes('-->'));
		if (arrowIdx === -1) {
			skippedBlocks++;
			continue;
		}

		const timingLine = lines[arrowIdx];
		const parts = timingLine.split('-->');
		if (parts.length !== 2) {
			skippedBlocks++;
			continue;
		}

		const startMs = parseTimecode(parts[0]);
		const rightTokens = parts[1].trim().split(/\s+/).filter(Boolean);
		if (rightTokens.length === 0) {
			skippedBlocks++;
			continue;
		}

		const endMs = parseTimecode(rightTokens[0]);
		if (startMs === null || endMs === null) {
			skippedBlocks++;
			continue;
		}

		const settings = rightTokens.slice(1).join(' ');
		const text = lines
			.slice(arrowIdx + 1)
			.join('\n')
			.trimEnd();

		const cue: SubtitleCue = settings
			? { id: createCueId(), startMs, endMs, text, settings }
			: { id: createCueId(), startMs, endMs, text };

		cues.push(cue);
	}

	return { format, cues, skippedBlocks, hadBom };
}

export function serializeSubtitle(cues: SubtitleCue[], options: ExportOptions): string {
	const newline = options.useCrlf ? '\r\n' : '\n';
	const bodyBlocks: string[] = [];

	for (let i = 0; i < cues.length; i++) {
		const cue = cues[i];
		const start = formatTimecode(cue.startMs, options.format);
		const end = formatTimecode(cue.endMs, options.format);
		const text = cue.text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n/g, newline);

		if (options.format === 'srt') {
			bodyBlocks.push(`${i + 1}${newline}${start} --> ${end}${newline}${text}`);
		} else {
			const settingsSuffix = cue.settings ? ` ${cue.settings.trim()}` : '';
			bodyBlocks.push(`${start} --> ${end}${settingsSuffix}${newline}${text}`);
		}
	}

	const header = options.format === 'vtt' ? `WEBVTT${newline}${newline}` : '';
	const content = `${header}${bodyBlocks.join(`${newline}${newline}`)}${bodyBlocks.length > 0 ? newline : ''}`;
	return options.includeBom ? `\uFEFF${content}` : content;
}

export const SAMPLE_SRT = `1
00:00:01,000 --> 00:00:03,800
<i>Selamat datang!</i> Ini contoh subtitle
untuk menguji fitur sync dan editor lokal.

2
00:00:03,400 --> 00:00:06,200
Baris ini sengaja overlap 400 ms dengan cue sebelumnya supaya Quality Checker langsung terdeteksi.

3
00:00:06,500 --> 00:00:07,050
Terlalu singkat!

4
00:00:08,000 --> 00:00:16,500
Baris pertama sangat panjang sekali sehingga melebihi batas empat puluh dua karakter
Baris kedua normal
Baris ketiga berlebih

5
00:00:18,000 --> 00:00:21,500
Coba geser semua waktu, pakai Drift Sync dua titik,
atau ekspor ulang ke format .srt dan .vtt.
`;
