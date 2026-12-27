/**
 * Integer-millisecond timecode formatting, parsing, and safe filename helpers.
 */
import type { SubtitleFormat } from '../types/subtitle';

export function formatTimecode(ms: number, format: SubtitleFormat = 'srt'): string {
	const clamped = Math.max(0, Math.round(Number.isFinite(ms) ? ms : 0));
	const hours = Math.floor(clamped / 3_600_000);
	const mins = Math.floor((clamped % 3_600_000) / 60_000);
	const secs = Math.floor((clamped % 60_000) / 1000);
	const millis = clamped % 1000;
	const sep = format === 'srt' ? ',' : '.';

	return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}${sep}${String(millis).padStart(3, '0')}`;
}

export function formatShortTime(ms: number): string {
	const clamped = Math.max(0, Math.round(Number.isFinite(ms) ? ms : 0));
	const hours = Math.floor(clamped / 3_600_000);
	const mins = Math.floor((clamped % 3_600_000) / 60_000);
	const secs = Math.floor((clamped % 60_000) / 1000);
	const tenths = Math.floor((clamped % 1000) / 100);

	const mm = String(mins).padStart(2, '0');
	const ss = String(secs).padStart(2, '0');
	if (hours > 0) {
		return `${String(hours).padStart(2, '0')}:${mm}:${ss}.${tenths}`;
	}
	return `${mm}:${ss}.${tenths}`;
}

export function formatDuration(ms: number): string {
	if (!Number.isFinite(ms)) return '0.00s';
	return `${(ms / 1000).toFixed(2)}s`;
}

export function parseTimecode(raw: string): number | null {
	const normalized = raw.trim().replace(',', '.');
	if (!normalized) return null;

	const parts = normalized.split(':');
	if (parts.length > 3) return null;

	const secRegex = /^\d+(?:\.\d+)?$/;
	const intRegex = /^\d+$/;

	if (parts.length === 1) {
		if (!secRegex.test(parts[0])) return null;
		const secs = Number(parts[0]);
		return Number.isFinite(secs) && secs >= 0 ? Math.round(secs * 1000) : null;
	}

	if (parts.length === 2) {
		if (!intRegex.test(parts[0]) || !secRegex.test(parts[1])) return null;
		const mins = Number(parts[0]);
		const secs = Number(parts[1]);
		if (secs >= 60) return null;
		return Math.round((mins * 60 + secs) * 1000);
	}

	if (!intRegex.test(parts[0]) || !intRegex.test(parts[1]) || !secRegex.test(parts[2])) {
		return null;
	}

	const hours = Number(parts[0]);
	const mins = Number(parts[1]);
	const secs = Number(parts[2]);
	if (mins >= 60 || secs >= 60) return null;

	return Math.round((hours * 3600 + mins * 60 + secs) * 1000);
}

export function stripExtension(filename: string): string {
	const dot = filename.lastIndexOf('.');
	if (dot <= 0) return filename;
	return filename.slice(0, dot);
}

export function sanitizeFilename(rawName: string, fallback = 'subtitles'): string {
	let cleaned = '';
	for (const char of rawName) {
		const code = char.charCodeAt(0);
		if (code <= 0x1f || code === 0x7f) continue;

		if (char === '\\' || char === '/') {
			cleaned += '_';
		} else if (!'<>:"|?*'.includes(char)) {
			cleaned += char;
		}
	}

	cleaned = cleaned.trim().slice(0, 160);
	if (!cleaned || cleaned === '.' || cleaned === '..') {
		return fallback;
	}
	return cleaned;
}

export function ensureExtension(name: string, format: SubtitleFormat): string {
	const cleanExt = `.${format}`;
	const safe = sanitizeFilename(name, `subtitles${cleanExt}`);
	return safe.toLowerCase().endsWith(cleanExt) ? safe : `${safe}${cleanExt}`;
}
