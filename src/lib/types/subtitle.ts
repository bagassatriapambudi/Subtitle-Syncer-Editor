/**
 * Shared types for subtitle cues, formats, QA diagnostics, sync tools, and waveform data.
 */

export type SubtitleFormat = 'srt' | 'vtt';

export type IssueKind =
	| 'invalid-time'
	| 'overlap'
	| 'too-short'
	| 'too-long'
	| 'high-cps'
	| 'long-line'
	| 'too-many-lines';

export type IssueSeverity = 'error' | 'warning';

export interface SubtitleCue {
	id: string;
	startMs: number;
	endMs: number;
	text: string;
	/** Preserved WebVTT cue settings such as "align:start line:90%". */
	settings?: string;
}

export interface CueIssue {
	kind: IssueKind;
	severity: IssueSeverity;
	message: string;
}

export interface CueStats {
	durationMs: number;
	charCount: number;
	cps: number;
	lineCount: number;
	maxLineLength: number;
	issues: CueIssue[];
}

export interface ParseResult {
	format: SubtitleFormat;
	cues: SubtitleCue[];
	skippedBlocks: number;
	hadBom: boolean;
}

export interface QualityThresholds {
	minDurationMs: number;
	maxDurationMs: number;
	maxCps: number;
	maxCharsPerLine: number;
	maxLines: number;
}

export interface ExportOptions {
	format: SubtitleFormat;
	useCrlf: boolean;
	includeBom: boolean;
}

export interface LinearSyncParams {
	orig1Ms: number;
	target1Ms: number;
	orig2Ms: number;
	target2Ms: number;
}

export interface FpsPreset {
	id: string;
	label: string;
	srcFps: number;
	dstFps: number;
}

export interface FindReplaceOptions {
	find: string;
	replace: string;
	caseSensitive: boolean;
	useRegex: boolean;
	/** Optional subset of cue IDs to restrict search/replace scope. */
	targetIds?: string[];
}

export interface FindReplaceResult {
	cues: SubtitleCue[];
	matchCount: number;
	affectedCues: number;
	error?: string;
}

export interface WaveformData {
	peaks: Float32Array;
	durationMs: number;
	channels: number;
}
