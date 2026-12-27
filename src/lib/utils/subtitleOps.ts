/**
 * Pure subtitle manipulation helpers: shifting, linear drift sync, FPS scaling,
 * overlap repair, tag cleanup, smart wrap, merge/split, find & replace, and QA diagnostics.
 */
import type {
	CueIssue,
	CueStats,
	FindReplaceOptions,
	FindReplaceResult,
	FpsPreset,
	LinearSyncParams,
	QualityThresholds,
	SubtitleCue
} from '../types/subtitle';
import { formatDuration } from './timecode';

export const DEFAULT_THRESHOLDS: QualityThresholds = {
	minDurationMs: 800,
	maxDurationMs: 7000,
	maxCps: 20,
	maxCharsPerLine: 42,
	maxLines: 2
};

export const FPS_PRESETS: readonly FpsPreset[] = [
	{ id: '23976-25', label: '23.976 → 25 fps (PAL speedup)', srcFps: 24000 / 1001, dstFps: 25 },
	{ id: '25-23976', label: '25 → 23.976 fps (NTSC slowdown)', srcFps: 25, dstFps: 24000 / 1001 },
	{ id: '23976-24', label: '23.976 → 24 fps', srcFps: 24000 / 1001, dstFps: 24 },
	{ id: '24-23976', label: '24 → 23.976 fps', srcFps: 24, dstFps: 24000 / 1001 },
	{ id: '24-25', label: '24 → 25 fps', srcFps: 24, dstFps: 25 },
	{ id: '25-24', label: '25 → 24 fps', srcFps: 25, dstFps: 24 },
	{ id: '25-2997', label: '25 → 29.97 fps', srcFps: 25, dstFps: 30000 / 1001 },
	{ id: '2997-25', label: '29.97 → 25 fps', srcFps: 30000 / 1001, dstFps: 25 }
];

const MARKUP_TAG_RE = /<\/?(?:i|b|u|s|font|c|v|lang|ruby|rt)(?:\.[^>\s]*)?(?:\s[^>]*)?>/gi;
const ASS_TAG_RE = /\{\\[^}]*\}/g;

export function makeCueId(): string {
	if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
		return crypto.randomUUID();
	}
	return `cue-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

export function cloneCues(cues: SubtitleCue[]): SubtitleCue[] {
	return cues.map((cue) => ({ ...cue }));
}

export function stripFormattingTags(text: string): string {
	return text.replace(ASS_TAG_RE, '').replace(MARKUP_TAG_RE, '');
}

export function shiftAllCues(cues: SubtitleCue[], offsetMs: number): SubtitleCue[] {
	const rounded = Math.round(offsetMs);
	if (rounded === 0) return cues;

	return cues.map((cue) => {
		const startMs = Math.max(0, cue.startMs + rounded);
		const endMs = Math.max(startMs, cue.endMs + rounded);
		return { ...cue, startMs, endMs };
	});
}

export function computeLinearSyncScale(
	params: LinearSyncParams
): { scale: number; offsetMs: number } | { error: string } {
	const origSpan = params.orig2Ms - params.orig1Ms;
	const targetSpan = params.target2Ms - params.target1Ms;

	if (Math.abs(origSpan) < 500) {
		return { error: 'Pick two reference cues that are at least 0.5 seconds apart.' };
	}
	if (origSpan < 0) {
		return { error: 'Point B original time must be after Point A original time.' };
	}
	if (targetSpan <= 0) {
		return { error: 'Point B target time must be after Point A target time.' };
	}

	const scale = targetSpan / origSpan;
	if (!Number.isFinite(scale) || scale < 0.2 || scale > 5) {
		return {
			error: `Calculated speed ratio (${scale.toFixed(3)}×) is outside safe bounds (0.2×–5×).`
		};
	}

	const offsetMs = params.target1Ms - params.orig1Ms * scale;
	return { scale, offsetMs };
}

export function applyLinearSync(
	cues: SubtitleCue[],
	params: LinearSyncParams
): SubtitleCue[] | null {
	const res = computeLinearSyncScale(params);
	if ('error' in res) return null;

	return cues.map((cue) => {
		const startMs = Math.max(
			0,
			Math.round(params.target1Ms + (cue.startMs - params.orig1Ms) * res.scale)
		);
		const endMs = Math.max(
			startMs,
			Math.round(params.target1Ms + (cue.endMs - params.orig1Ms) * res.scale)
		);
		return { ...cue, startMs, endMs };
	});
}

export function applySpeedFactor(cues: SubtitleCue[], factor: number): SubtitleCue[] {
	return cues.map((cue) => {
		const startMs = Math.max(0, Math.round(cue.startMs * factor));
		const endMs = Math.max(startMs, Math.round(cue.endMs * factor));
		return { ...cue, startMs, endMs };
	});
}

export function sortCuesByTime(cues: SubtitleCue[]): SubtitleCue[] {
	return [...cues].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
}

export function fixCueOverlaps(
	cues: SubtitleCue[],
	gapMs = 50
): { cues: SubtitleCue[]; fixedCount: number; remainingCount: number } {
	const sorted = sortCuesByTime(cloneCues(cues));
	let fixedCount = 0;
	let remainingCount = 0;

	for (let i = 0; i < sorted.length - 1; i++) {
		const current = sorted[i];
		const next = sorted[i + 1];

		if (current.endMs > next.startMs) {
			const withGap = next.startMs - gapMs;
			if (withGap >= current.startMs + 100) {
				current.endMs = withGap;
				fixedCount++;
			} else if (next.startMs > current.startMs) {
				current.endMs = next.startMs;
				fixedCount++;
			} else {
				remainingCount++;
			}
		}
	}

	return { cues: sorted, fixedCount, remainingCount };
}

export function stripAllTags(cues: SubtitleCue[]): { cues: SubtitleCue[]; changedCount: number } {
	let changedCount = 0;
	const updated = cues.map((cue) => {
		const cleaned = stripFormattingTags(cue.text);
		if (cleaned !== cue.text) changedCount++;
		return cleaned !== cue.text ? { ...cue, text: cleaned } : cue;
	});
	return { cues: updated, changedCount };
}

export function balanceCueText(text: string, maxCharsPerLine: number): string {
	// Skip cues containing ASS override tags so positioning/styling codes stay intact
	if (ASS_TAG_RE.test(text)) {
		ASS_TAG_RE.lastIndex = 0;
		return text;
	}

	const singleLine = text
		.replace(/\s*\n\s*/g, ' ')
		.replace(/[ \t]{2,}/g, ' ')
		.trim();
	if (!singleLine) return text;

	if (stripFormattingTags(singleLine).length <= maxCharsPerLine) {
		return singleLine;
	}

	const words = singleLine.split(' ');
	if (words.length < 2) return singleLine;

	let bestIndex = 1;
	let bestScore = Number.POSITIVE_INFINITY;
	let bestFits = false;

	for (let i = 1; i < words.length; i++) {
		const l1 = stripFormattingTags(words.slice(0, i).join(' ')).length;
		const l2 = stripFormattingTags(words.slice(i).join(' ')).length;
		const fits = l1 <= maxCharsPerLine && l2 <= maxCharsPerLine;
		const diff = Math.abs(l1 - l2);

		if (fits && !bestFits) {
			bestFits = true;
			bestScore = diff;
			bestIndex = i;
		} else if (fits === bestFits && diff < bestScore) {
			bestScore = diff;
			bestIndex = i;
		}
	}

	return `${words.slice(0, bestIndex).join(' ')}\n${words.slice(bestIndex).join(' ')}`;
}

export function autoBalanceAllCues(
	cues: SubtitleCue[],
	maxCharsPerLine: number
): { cues: SubtitleCue[]; changedCount: number } {
	let changedCount = 0;
	const updated = cues.map((cue) => {
		const visibleLines = stripFormattingTags(cue.text).split('\n');
		const needsBalance =
			visibleLines.length > 2 || visibleLines.some((line) => line.trim().length > maxCharsPerLine);

		if (!needsBalance) return cue;

		const balanced = balanceCueText(cue.text, maxCharsPerLine);
		if (balanced !== cue.text) {
			changedCount++;
			return { ...cue, text: balanced };
		}
		return cue;
	});
	return { cues: updated, changedCount };
}

export function extendShortCues(
	cues: SubtitleCue[],
	minDurationMs: number,
	gapMs = 50
): { cues: SubtitleCue[]; changedCount: number } {
	let changedCount = 0;
	const updated = cloneCues(cues);

	for (let i = 0; i < updated.length; i++) {
		const current = updated[i];
		const duration = current.endMs - current.startMs;
		if (duration <= 0 || duration >= minDurationMs) continue;

		const desiredEnd = current.startMs + minDurationMs;
		let targetEnd = desiredEnd;

		if (i < updated.length - 1) {
			const next = updated[i + 1];
			if (next.startMs <= current.startMs) continue;
			targetEnd = Math.min(desiredEnd, next.startMs - gapMs);
		}

		if (targetEnd > current.endMs) {
			current.endMs = targetEnd;
			changedCount++;
		}
	}

	return { cues: updated, changedCount };
}

export function mergeTwoCues(first: SubtitleCue, second: SubtitleCue): SubtitleCue {
	const t1 = first.text.trim();
	const t2 = second.text.trim();
	const mergedText = t1 && t2 ? `${t1}\n${t2}` : t1 || t2;
	const settings = first.settings ?? second.settings;

	return {
		id: first.id,
		startMs: Math.min(first.startMs, second.startMs),
		endMs: Math.max(first.endMs, second.endMs),
		text: mergedText,
		...(settings ? { settings } : {})
	};
}

export function splitCue(cue: SubtitleCue): [SubtitleCue, SubtitleCue] {
	const duration = Math.max(0, cue.endMs - cue.startMs);
	const midMs = Math.round(cue.startMs + duration / 2);

	const lines = cue.text.split('\n');
	let firstText: string;
	let secondText: string;

	if (lines.length >= 2) {
		const splitIdx = Math.ceil(lines.length / 2);
		firstText = lines.slice(0, splitIdx).join('\n');
		secondText = lines.slice(splitIdx).join('\n');
	} else {
		const trimmed = cue.text.trim();
		const target = Math.floor(trimmed.length / 2);
		let bestSpace = -1;
		let bestDist = Number.POSITIVE_INFINITY;

		for (let i = 0; i < trimmed.length; i++) {
			if (trimmed[i] === ' ') {
				const dist = Math.abs(i - target);
				if (dist < bestDist) {
					bestDist = dist;
					bestSpace = i;
				}
			}
		}

		if (bestSpace > 0) {
			firstText = trimmed.slice(0, bestSpace).trim();
			secondText = trimmed.slice(bestSpace + 1).trim();
		} else {
			firstText = trimmed;
			secondText = '';
		}
	}

	const first: SubtitleCue = {
		...cue,
		endMs: midMs,
		text: firstText
	};
	const second: SubtitleCue = {
		id: makeCueId(),
		startMs: midMs,
		endMs: cue.endMs,
		text: secondText,
		...(cue.settings ? { settings: cue.settings } : {})
	};

	return [first, second];
}

export function compileSearchRegex(
	find: string,
	caseSensitive: boolean,
	useRegex: boolean
): { regex: RegExp } | { error: string } {
	if (!find) return { error: '' };
	const pattern = useRegex ? find : find.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const flags = caseSensitive ? 'g' : 'gi';
	try {
		return { regex: new RegExp(pattern, flags) };
	} catch (err) {
		return {
			error: err instanceof Error ? err.message : 'Invalid regular expression.'
		};
	}
}

export function countMatchesInCues(
	cues: SubtitleCue[],
	options: Pick<FindReplaceOptions, 'find' | 'caseSensitive' | 'useRegex' | 'targetIds'>
): { matchCount: number; affectedCues: number; error?: string } {
	if (!options.find) return { matchCount: 0, affectedCues: 0 };

	const compiled = compileSearchRegex(options.find, options.caseSensitive, options.useRegex);
	if ('error' in compiled) {
		return { matchCount: 0, affectedCues: 0, error: compiled.error || undefined };
	}

	const scope = options.targetIds ? new Set(options.targetIds) : null;
	let matchCount = 0;
	let affectedCues = 0;

	for (const cue of cues) {
		if (scope && !scope.has(cue.id)) continue;
		const re = new RegExp(compiled.regex.source, compiled.regex.flags);
		let cueHits = 0;
		let match: RegExpExecArray | null;

		while ((match = re.exec(cue.text)) !== null) {
			cueHits++;
			if (match[0].length === 0) {
				if (re.lastIndex >= cue.text.length) break;
				re.lastIndex++;
			}
		}

		if (cueHits > 0) {
			matchCount += cueHits;
			affectedCues++;
		}
	}

	return { matchCount, affectedCues };
}

export function findAndReplaceCues(
	cues: SubtitleCue[],
	options: FindReplaceOptions
): FindReplaceResult {
	if (!options.find) return { cues, matchCount: 0, affectedCues: 0 };

	const compiled = compileSearchRegex(options.find, options.caseSensitive, options.useRegex);
	if ('error' in compiled) {
		return { cues, matchCount: 0, affectedCues: 0, error: compiled.error || undefined };
	}

	const scope = options.targetIds ? new Set(options.targetIds) : null;
	let matchCount = 0;
	let affectedCues = 0;

	const updated = cues.map((cue) => {
		if (scope && !scope.has(cue.id)) return cue;
		const re = new RegExp(compiled.regex.source, compiled.regex.flags);
		let cueHits = 0;

		const nextText = options.useRegex
			? cue.text.replace(re, (...args) => {
					cueHits++;
					// Preserve standard $&, $1, $$ replacement syntax in regex mode
					const captures = args.slice(1, -2) as (string | undefined)[];
					return options.replace.replace(/\$(\$|&|[1-9]\d?)/g, (_, token: string) => {
						if (token === '$') return '$';
						const idx = Number(token) - 1;
						return captures[idx] ?? '';
					});
				})
			: cue.text.replace(re, () => {
					cueHits++;
					return options.replace;
				});

		if (cueHits > 0) {
			matchCount += cueHits;
			if (nextText !== cue.text) {
				affectedCues++;
				return { ...cue, text: nextText };
			}
		}

		return cue;
	});

	return { cues: updated, matchCount, affectedCues };
}

export function analyzeCueQuality(
	cues: SubtitleCue[],
	thresholds: QualityThresholds = DEFAULT_THRESHOLDS
): Map<string, CueStats> {
	const map = new Map<string, CueStats>();

	for (let i = 0; i < cues.length; i++) {
		const cue = cues[i];
		const prev = i > 0 ? cues[i - 1] : null;
		const issues: CueIssue[] = [];

		const durationMs = cue.endMs - cue.startMs;
		const visible = stripFormattingTags(cue.text);
		const lines = visible.split('\n');
		const lineCount = lines.length;
		const maxLineLength = lines.reduce((max, line) => Math.max(max, line.trim().length), 0);
		const charCount = lines.reduce((sum, line) => sum + line.trim().length, 0);
		const cps = durationMs > 0 ? charCount / (durationMs / 1000) : charCount > 0 ? 999 : 0;

		if (durationMs <= 0) {
			issues.push({
				kind: 'invalid-time',
				severity: 'error',
				message: 'End time must be after start time'
			});
		} else if (durationMs < thresholds.minDurationMs) {
			issues.push({
				kind: 'too-short',
				severity: 'warning',
				message: `Too short (${formatDuration(durationMs)})`
			});
		} else if (durationMs > thresholds.maxDurationMs) {
			issues.push({
				kind: 'too-long',
				severity: 'warning',
				message: `Too long (${formatDuration(durationMs)})`
			});
		}

		if (prev && cue.startMs < prev.endMs) {
			const overlapMs = prev.endMs - cue.startMs;
			issues.push({
				kind: 'overlap',
				severity: 'error',
				message: `Overlaps previous by ${overlapMs} ms`
			});
		}

		if (durationMs > 0 && cps > thresholds.maxCps) {
			issues.push({
				kind: 'high-cps',
				severity: 'warning',
				message: `Fast reading (${cps.toFixed(1)} CPS)`
			});
		}

		if (maxLineLength > thresholds.maxCharsPerLine) {
			issues.push({
				kind: 'long-line',
				severity: 'warning',
				message: `Line too wide (${maxLineLength} chars)`
			});
		}

		if (lineCount > thresholds.maxLines) {
			issues.push({
				kind: 'too-many-lines',
				severity: 'warning',
				message: `${lineCount} lines (max ${thresholds.maxLines})`
			});
		}

		map.set(cue.id, {
			durationMs,
			charCount,
			cps,
			lineCount,
			maxLineLength,
			issues
		});
	}

	return map;
}
