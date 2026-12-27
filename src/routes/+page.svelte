<script lang="ts">
	import { onDestroy, tick } from 'svelte';
	import { beforeNavigate, goto } from '$app/navigation';
	import { page } from '$app/state';
	import WaveformTimeline from '../lib/components/WaveformTimeline.svelte';
	import { parseSubtitle, SAMPLE_SRT, serializeSubtitle } from '../lib/utils/subtitleIO';
	import {
		analyzeCueQuality,
		applyLinearSync,
		applySpeedFactor,
		autoBalanceAllCues,
		cloneCues,
		computeLinearSyncScale,
		countMatchesInCues,
		DEFAULT_THRESHOLDS,
		extendShortCues,
		findAndReplaceCues,
		fixCueOverlaps,
		FPS_PRESETS,
		makeCueId,
		mergeTwoCues,
		shiftAllCues,
		sortCuesByTime,
		splitCue,
		stripAllTags,
		stripFormattingTags
	} from '../lib/utils/subtitleOps';
	import {
		ensureExtension,
		formatDuration,
		formatShortTime,
		formatTimecode,
		parseTimecode,
		stripExtension
	} from '../lib/utils/timecode';
	import {
		extractWaveformPeaks,
		WAVEFORM_AUTO_LIMIT_BYTES,
		WAVEFORM_HARD_LIMIT_BYTES
	} from '../lib/utils/waveform';
	import type { QualityThresholds, SubtitleCue, SubtitleFormat } from '../lib/types/subtitle';

	type ToolTab = 'shift' | 'drift' | 'fps' | 'find' | 'cleanup';
	type FilterMode = 'all' | 'issues' | 'errors' | 'warnings';
	type IssueSeverity = 'error' | 'warning';
	type IssueInspectorTab = 'all' | IssueSeverity;

	interface IssueDetailItem {
		key: string;
		cueId: string;
		cueIndex: number;
		startMs: number;
		endMs: number;
		severity: IssueSeverity;
		kind: string;
		message: string;
		snippet: string;
	}

	const MAX_HISTORY = 50;
	const RENDER_STEP = 200;
	const SPEED_OPTIONS = [0.5, 0.75, 1, 1.25, 1.5, 2];

	let subInputEl: HTMLInputElement | undefined = $state();
	let mediaInputEl: HTMLInputElement | undefined = $state();
	let mediaEl: HTMLMediaElement | undefined = $state();

	// Subtitle state
	let sourceName = $state('');
	let sourceFormat = $state<SubtitleFormat>('srt');
	let cues = $state<SubtitleCue[]>([]);
	let undoStack = $state<SubtitleCue[][]>([]);
	let redoStack = $state<SubtitleCue[][]>([]);
	let editSnapshot: SubtitleCue[] | null = null;
	let selectedCueId = $state<string | null>(null);

	// Optional media preview & waveform state
	let mediaFile = $state<File | null>(null);
	let mediaUrl = $state<string | null>(null);
	let mediaKind = $state<'video' | 'audio'>('video');
	let mediaError = $state(false);
	let mediaDurationMs = $state(0);
	let currentTimeMs = $state(0);
	let isPlaying = $state(false);
	let playbackRate = $state(1);

	let waveformPeaks = $state<Float32Array | null>(null);
	let waveformLoading = $state(false);
	let waveformError = $state<string | null>(null);
	let largeFileNotice = $state<{ sizeLabel: string; canForce: boolean } | null>(null);
	let waveformSeq = 0;

	// Workspace UI state
	let isDragging = $state(false);
	let activeToolTab = $state<ToolTab>('shift');
	let filterMode = $state<FilterMode>('all');
	let searchQuery = $state('');
	let visibleLimit = $state(RENDER_STEP);
	let statusMessage = $state<string | null>(null);
	let errorMessage = $state<string | null>(null);

	// Optional readability checks (default off) & configurable QA thresholds
	let showReadabilityWarnings = $state(false);
	let thresholds = $state<QualityThresholds>({ ...DEFAULT_THRESHOLDS });

	// Sync controls
	let shiftMsInput = $state(500);
	let selectedFpsPreset = $state(FPS_PRESETS[0].id);

	// Two-point linear sync
	let driftCueAId = $state('');
	let driftCueBId = $state('');
	let driftTargetAInput = $state('00:00:01,000');
	let driftTargetBInput = $state('00:00:10,000');

	// Find & Replace controls
	let findQuery = $state('');
	let replaceQuery = $state('');
	let findCaseSensitive = $state(false);
	let findUseRegex = $state(false);
	let findOnlyFiltered = $state(false);

	// Export controls
	let exportFormat = $state<SubtitleFormat>('srt');
	let exportBaseName = $state('');
	let exportCrlf = $state(false);
	let exportBom = $state(false);

	// Leave guard
	let showLeaveModal = $state(false);
	let pendingTarget = $state<URL | null>(null);
	let bypassLeaveGuard = false;

	// Issue inspector modal (close-up view)
	let showIssueModal = $state(false);
	let issueModalTab = $state<IssueInspectorTab>('error');

	let hasData = $derived(cues.length > 0 || mediaFile !== null);

	let statsMap = $derived(analyzeCueQuality(cues, thresholds));

	function getCueIssues(cueId: string) {
		const issues = statsMap.get(cueId)?.issues ?? [];
		return showReadabilityWarnings ? issues : issues.filter((i) => i.severity === 'error');
	}

	let totalErrors = $derived.by(() => {
		let count = 0;
		for (const s of statsMap.values()) {
			count += s.issues.filter((i) => i.severity === 'error').length;
		}
		return count;
	});

	let totalWarnings = $derived.by(() => {
		if (!showReadabilityWarnings) return 0;
		let count = 0;
		for (const s of statsMap.values()) {
			count += s.issues.filter((i) => i.severity === 'warning').length;
		}
		return count;
	});

	let cuesWithIssuesCount = $derived.by(() => {
		let count = 0;
		for (const cue of cues) {
			if (getCueIssues(cue.id).length > 0) count++;
		}
		return count;
	});

	let cuesWithErrorsCount = $derived.by(() => {
		let count = 0;
		for (const s of statsMap.values()) {
			if (s.issues.some((i) => i.severity === 'error')) count++;
		}
		return count;
	});

	let cuesWithWarningsCount = $derived.by(() => {
		if (!showReadabilityWarnings) return 0;
		let count = 0;
		for (const s of statsMap.values()) {
			if (s.issues.some((i) => i.severity === 'warning')) count++;
		}
		return count;
	});

	let issueDetails = $derived.by(() => {
		const items: IssueDetailItem[] = [];
		for (let i = 0; i < cues.length; i++) {
			const cue = cues[i];
			const visibleIssues = getCueIssues(cue.id);
			if (visibleIssues.length === 0) continue;

			const snippet = stripFormattingTags(cue.text).replace(/\n/g, ' ').trim();
			for (const issue of visibleIssues) {
				items.push({
					key: `${cue.id}-${issue.kind}`,
					cueId: cue.id,
					cueIndex: i + 1,
					startMs: cue.startMs,
					endMs: cue.endMs,
					severity: issue.severity,
					kind: issue.kind,
					message: issue.message,
					snippet
				});
			}
		}
		return items;
	});

	let filteredIssueDetails = $derived(
		issueModalTab === 'all'
			? issueDetails
			: issueDetails.filter((item) => item.severity === issueModalTab)
	);

	let issueSummaryByKind = $derived.by(() => {
		const order: { kind: string; label: string; severity: IssueSeverity }[] = [
			{ kind: 'invalid-time', label: 'Invalid time', severity: 'error' },
			{ kind: 'overlap', label: 'Overlap', severity: 'error' },
			{ kind: 'too-short', label: 'Too short', severity: 'warning' },
			{ kind: 'too-long', label: 'Too long', severity: 'warning' },
			{ kind: 'high-cps', label: 'High CPS', severity: 'warning' },
			{ kind: 'long-line', label: 'Long line', severity: 'warning' },
			{ kind: 'too-many-lines', label: 'Too many lines', severity: 'warning' }
		];

		const counts: { kind: string; label: string; severity: IssueSeverity; count: number }[] = order
			.map((meta) => ({
				...meta,
				count: filteredIssueDetails.filter((item) => item.kind === meta.kind).length
			}))
			.filter((entry) => entry.count > 0);

		for (const item of filteredIssueDetails) {
			if (!counts.some((entry) => entry.kind === item.kind)) {
				counts.push({
					kind: item.kind,
					label: item.kind,
					severity: item.severity,
					count: filteredIssueDetails.filter((entry) => entry.kind === item.kind).length
				});
			}
		}

		return counts;
	});

	let projectSummary = $derived.by(() => {
		if (cues.length === 0) return { spanMs: 0, avgCps: 0 };
		let minStart = Number.POSITIVE_INFINITY;
		let maxEnd = 0;
		let cpsSum = 0;
		let cpsCount = 0;
		for (const cue of cues) {
			if (cue.startMs < minStart) minStart = cue.startMs;
			if (cue.endMs > maxEnd) maxEnd = cue.endMs;
			const st = statsMap.get(cue.id);
			if (st && st.durationMs > 0) {
				cpsSum += st.cps;
				cpsCount++;
			}
		}
		return {
			spanMs: Number.isFinite(minStart) ? Math.max(0, maxEnd - minStart) : 0,
			avgCps: cpsCount > 0 ? cpsSum / cpsCount : 0
		};
	});

	let filteredCues = $derived.by(() => {
		const q = searchQuery.trim().toLowerCase();
		return cues.filter((cue) => {
			const visibleIssues = getCueIssues(cue.id);
			if (filterMode === 'issues' && visibleIssues.length === 0) return false;
			if (filterMode === 'errors' && !visibleIssues.some((i) => i.severity === 'error')) {
				return false;
			}
			if (filterMode === 'warnings' && !visibleIssues.some((i) => i.severity === 'warning')) {
				return false;
			}
			if (q && !cue.text.toLowerCase().includes(q)) return false;
			return true;
		});
	});

	let displayedCues = $derived(filteredCues.slice(0, visibleLimit));

	let findPreview = $derived(
		countMatchesInCues(cues, {
			find: findQuery,
			caseSensitive: findCaseSensitive,
			useRegex: findUseRegex,
			targetIds: findOnlyFiltered ? filteredCues.map((c) => c.id) : undefined
		})
	);

	let activeCueText = $derived.by(() => {
		if (cues.length === 0 || !mediaUrl) return '';
		const active = cues.filter((c) => c.startMs <= currentTimeMs && currentTimeMs <= c.endMs);
		if (active.length === 0) return '';
		return active.map((c) => stripFormattingTags(c.text)).join('\n');
	});

	let cueIndexMap = $derived(new Map(cues.map((cue, i) => [cue.id, i + 1])));

	let driftCueA = $derived(cues.find((c) => c.id === driftCueAId) ?? null);
	let driftCueB = $derived(cues.find((c) => c.id === driftCueBId) ?? null);

	let driftPreview = $derived.by(() => {
		if (!driftCueA || !driftCueB) return null;
		const t1 = parseTimecode(driftTargetAInput);
		const t2 = parseTimecode(driftTargetBInput);
		if (t1 === null || t2 === null) {
			return { error: 'Enter valid target timecodes (HH:MM:SS,mmm or MM:SS.mmm).' };
		}
		return computeLinearSyncScale({
			orig1Ms: driftCueA.startMs,
			target1Ms: t1,
			orig2Ms: driftCueB.startMs,
			target2Ms: t2
		});
	});

	let resolvedExportName = $derived(
		ensureExtension(
			exportBaseName.trim() || `${stripExtension(sourceName || 'subtitles') || 'subtitles'}-synced`,
			exportFormat
		)
	);

	// Sync playback rate whenever element or speed selector updates
	$effect(() => {
		if (mediaEl) {
			mediaEl.playbackRate = playbackRate;
		}
	});

	// 60fps playhead tracking strictly while media is actively playing
	$effect(() => {
		if (!isPlaying || !mediaEl) return;
		let rafId = 0;
		const updatePlayhead = () => {
			if (mediaEl) {
				currentTimeMs = Math.round(mediaEl.currentTime * 1000);
			}
			rafId = requestAnimationFrame(updatePlayhead);
		};
		rafId = requestAnimationFrame(updatePlayhead);
		return () => cancelAnimationFrame(rafId);
	});

	// Keep filter & inspector tab valid when error count changes
	$effect(() => {
		if (cuesWithErrorsCount === 0 && filterMode === 'errors') {
			filterMode = 'all';
		}
		if (
			totalErrors === 0 &&
			showReadabilityWarnings &&
			(issueModalTab === 'error' || issueModalTab === 'all')
		) {
			issueModalTab = 'warning';
		}
		if (totalErrors > 0 && !showReadabilityWarnings && issueModalTab !== 'error') {
			issueModalTab = 'error';
		}
	});

	onDestroy(() => {
		waveformSeq++;
		revokeMedia();
	});

	beforeNavigate(({ to, willUnload, cancel }) => {
		if (bypassLeaveGuard || !hasData) return;

		if (willUnload) {
			cancel();
			return;
		}

		if (to && to.url.pathname !== page.url.pathname) {
			cancel();
			pendingTarget = to.url;
			showLeaveModal = true;
		}
	});

	function revokeMedia() {
		if (mediaUrl) {
			URL.revokeObjectURL(mediaUrl);
			mediaUrl = null;
		}
	}

	function pushHistory(snapshot: SubtitleCue[]) {
		const next = undoStack.length >= MAX_HISTORY ? undoStack.slice(1) : undoStack;
		undoStack = [...next, snapshot];
		redoStack = [];
	}

	function commitCues(next: SubtitleCue[], message?: string) {
		pushHistory(cloneCues(cues));
		cues = next;
		if (message) statusMessage = message;
		errorMessage = null;
	}

	function undo() {
		if (undoStack.length === 0) return;
		const prev = undoStack[undoStack.length - 1];
		undoStack = undoStack.slice(0, -1);
		redoStack = [...redoStack, cloneCues(cues)];
		cues = prev;
		statusMessage = 'Undid last change.';
		errorMessage = null;
	}

	function redo() {
		if (redoStack.length === 0) return;
		const next = redoStack[redoStack.length - 1];
		redoStack = redoStack.slice(0, -1);
		undoStack = [...undoStack, cloneCues(cues)];
		cues = next;
		statusMessage = 'Redid change.';
		errorMessage = null;
	}

	function initDriftDefaults(loadedCues: SubtitleCue[], fmt: SubtitleFormat) {
		if (loadedCues.length >= 2) {
			const first = loadedCues[0];
			const last = loadedCues[loadedCues.length - 1];
			driftCueAId = first.id;
			driftCueBId = last.id;
			driftTargetAInput = formatTimecode(first.startMs, fmt);
			driftTargetBInput = formatTimecode(last.startMs, fmt);
		} else {
			driftCueAId = loadedCues[0]?.id ?? '';
			driftCueBId = '';
			driftTargetAInput = formatTimecode(loadedCues[0]?.startMs ?? 0, fmt);
			driftTargetBInput = formatTimecode(loadedCues[0]?.endMs ?? 0, fmt);
		}
	}

	function loadParsedText(text: string, filename: string) {
		const parsed = parseSubtitle(text, filename);
		if (parsed.cues.length === 0) {
			errorMessage = 'No valid subtitle cues found in this file.';
			return;
		}

		sourceName = filename;
		sourceFormat = parsed.format;
		exportFormat = parsed.format;
		exportBaseName = `${stripExtension(filename)}-synced`;
		exportCrlf = parsed.format === 'srt';
		cues = parsed.cues;
		selectedCueId = parsed.cues[0]?.id ?? null;
		undoStack = [];
		redoStack = [];
		visibleLimit = RENDER_STEP;
		filterMode = 'all';
		searchQuery = '';
		errorMessage = null;
		initDriftDefaults(parsed.cues, parsed.format);

		const skippedNote =
			parsed.skippedBlocks > 0 ? ` (${parsed.skippedBlocks} invalid block(s) skipped)` : '';
		statusMessage = `Loaded ${parsed.cues.length} cues as ${parsed.format.toUpperCase()}${skippedNote}.`;
	}

	async function handleSubtitleFiles(fileList: FileList | null) {
		if (!fileList || fileList.length === 0) return;
		const file = fileList[0];
		try {
			const text = await file.text();
			loadParsedText(text, file.name);
		} catch {
			errorMessage = 'Failed to read subtitle file.';
		}
	}

	function handleLoadSample() {
		loadParsedText(SAMPLE_SRT, 'sample-demo.srt');
	}

	function formatSizeMb(bytes: number): string {
		return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
	}

	async function decodeWaveformForFile(file: File) {
		const seq = ++waveformSeq;
		waveformLoading = true;
		waveformError = null;
		waveformPeaks = null;
		largeFileNotice = null;

		try {
			const data = await extractWaveformPeaks(file);
			if (seq !== waveformSeq) return;
			waveformPeaks = data.peaks;
			if (mediaDurationMs === 0 && data.durationMs > 0) {
				mediaDurationMs = data.durationMs;
			}
		} catch (err) {
			if (seq !== waveformSeq) return;
			waveformError =
				err instanceof Error
					? `Waveform unavailable: ${err.message}`
					: 'Could not decode audio track for waveform.';
		} finally {
			if (seq === waveformSeq) {
				waveformLoading = false;
			}
		}
	}

	function handleMediaFiles(fileList: FileList | null) {
		if (!fileList || fileList.length === 0) return;
		const file = fileList[0];
		waveformSeq++;
		revokeMedia();
		mediaError = false;
		isPlaying = false;
		currentTimeMs = 0;
		mediaDurationMs = 0;
		waveformPeaks = null;
		waveformError = null;
		waveformLoading = false;
		largeFileNotice = null;

		mediaFile = file;
		mediaUrl = URL.createObjectURL(file);
		mediaKind = file.type.startsWith('audio/') ? 'audio' : 'video';

		if (file.size <= WAVEFORM_AUTO_LIMIT_BYTES) {
			void decodeWaveformForFile(file);
		} else {
			largeFileNotice = {
				sizeLabel: formatSizeMb(file.size),
				canForce: file.size <= WAVEFORM_HARD_LIMIT_BYTES
			};
		}
	}

	function clearMedia() {
		waveformSeq++;
		revokeMedia();
		mediaFile = null;
		mediaError = false;
		isPlaying = false;
		mediaDurationMs = 0;
		currentTimeMs = 0;
		waveformPeaks = null;
		waveformLoading = false;
		waveformError = null;
		largeFileNotice = null;
	}

	function clearWorkspace() {
		clearMedia();
		sourceName = '';
		cues = [];
		selectedCueId = null;
		undoStack = [];
		redoStack = [];
		statusMessage = null;
		errorMessage = null;
		searchQuery = '';
		findQuery = '';
		replaceQuery = '';
		filterMode = 'all';
		showIssueModal = false;
	}

	function seekToCue(ms: number) {
		const clamped = Math.max(0, ms);
		currentTimeMs = clamped;
		if (mediaEl) {
			mediaEl.currentTime = clamped / 1000;
		}
	}

	function selectCueFromTimeline(cueId: string) {
		selectedCueId = cueId;
		const filteredPos = filteredCues.findIndex((c) => c.id === cueId);
		if (filteredPos >= visibleLimit) {
			visibleLimit = filteredPos + 20;
		}
		requestAnimationFrame(() => {
			document.getElementById(`cue-card-${cueId}`)?.scrollIntoView({
				behavior: 'smooth',
				block: 'nearest'
			});
		});
	}

	function setReadabilityWarnings(enabled: boolean) {
		showReadabilityWarnings = enabled;
		if (!enabled) {
			if (filterMode === 'warnings') {
				filterMode = 'all';
			} else if (filterMode === 'issues') {
				filterMode = cuesWithErrorsCount > 0 ? 'errors' : 'all';
			}
			if (issueModalTab === 'warning' || issueModalTab === 'all') {
				issueModalTab = 'error';
			}
		} else if (totalErrors === 0 && (issueModalTab === 'error' || issueModalTab === 'all')) {
			issueModalTab = 'warning';
		}
	}

	function openIssueInspector(tab: IssueInspectorTab) {
		if (!showReadabilityWarnings && totalErrors === 0) return;
		if (totalErrors === 0 && showReadabilityWarnings) {
			issueModalTab = 'warning';
		} else {
			issueModalTab = !showReadabilityWarnings && tab !== 'error' ? 'error' : tab;
		}
		showIssueModal = true;
	}

	function applyFilterFromInspector() {
		if (issueModalTab === 'error' || !showReadabilityWarnings) {
			filterMode = cuesWithErrorsCount > 0 ? 'errors' : 'all';
		} else if (issueModalTab === 'warning') {
			filterMode = 'warnings';
		} else {
			filterMode = 'issues';
		}
		showIssueModal = false;
	}

	async function jumpToCueFromInspector(cueId: string, startMs: number) {
		showIssueModal = false;
		selectedCueId = cueId;
		if (!filteredCues.some((c) => c.id === cueId)) {
			filterMode = 'all';
			searchQuery = '';
		}
		await tick();
		const filteredPos = filteredCues.findIndex((c) => c.id === cueId);
		if (filteredPos >= visibleLimit) {
			visibleLimit = filteredPos + 20;
			await tick();
		}
		if (mediaUrl) {
			seekToCue(startMs);
		}
		document.getElementById(`cue-card-${cueId}`)?.scrollIntoView({
			behavior: 'smooth',
			block: 'center'
		});
	}

	function handleWaveformCommit(cueId: string, startMs: number, endMs: number) {
		const idx = cues.findIndex((c) => c.id === cueId);
		if (idx === -1) return;
		const next = cues.map((c) => (c.id === cueId ? { ...c, startMs, endMs } : c));
		commitCues(
			next,
			`Adjusted cue #${idx + 1} (${formatShortTime(startMs)} → ${formatShortTime(endMs)}).`
		);
	}

	function applyGlobalShift(deltaMs: number) {
		if (!Number.isFinite(deltaMs) || Math.round(deltaMs) === 0) return;
		const rounded = Math.round(deltaMs);
		const next = shiftAllCues(cues, rounded);
		const label = rounded > 0 ? `+${rounded} ms` : `${rounded} ms`;
		commitCues(next, `Shifted all ${cues.length} cues by ${label}.`);
	}

	function handleApplyDrift() {
		if (!driftCueA || !driftCueB) {
			errorMessage = 'Select both Point A and Point B cues.';
			return;
		}
		const t1 = parseTimecode(driftTargetAInput);
		const t2 = parseTimecode(driftTargetBInput);
		if (t1 === null || t2 === null) {
			errorMessage = 'Target timecodes must be valid (e.g. 00:01:23,456).';
			return;
		}

		const params = {
			orig1Ms: driftCueA.startMs,
			target1Ms: t1,
			orig2Ms: driftCueB.startMs,
			target2Ms: t2
		};
		const check = computeLinearSyncScale(params);
		if ('error' in check) {
			errorMessage = check.error;
			return;
		}

		const synced = applyLinearSync(cues, params);
		if (!synced) return;
		commitCues(
			synced,
			`Applied linear drift sync (scale ${check.scale.toFixed(5)}×, offset ${Math.round(check.offsetMs)} ms).`
		);
	}

	function handleApplyFps() {
		const preset = FPS_PRESETS.find((p) => p.id === selectedFpsPreset);
		if (!preset) return;
		const factor = preset.srcFps / preset.dstFps;
		commitCues(
			applySpeedFactor(cues, factor),
			`Converted timing for ${preset.label} (×${factor.toFixed(5)}).`
		);
	}

	function handleReplaceAll() {
		const res = findAndReplaceCues(cues, {
			find: findQuery,
			replace: replaceQuery,
			caseSensitive: findCaseSensitive,
			useRegex: findUseRegex,
			targetIds: findOnlyFiltered ? filteredCues.map((c) => c.id) : undefined
		});
		if (res.error) {
			errorMessage = `Regex error: ${res.error}`;
			return;
		}
		if (res.affectedCues === 0) {
			statusMessage = 'No text changes to apply.';
			return;
		}
		commitCues(res.cues, `Replaced ${res.matchCount} match(es) across ${res.affectedCues} cue(s).`);
	}

	function handleSortCues() {
		commitCues(sortCuesByTime(cues), 'Sorted all cues chronologically by start time.');
	}

	function handleFixOverlaps() {
		const result = fixCueOverlaps(cues, 50);
		if (result.fixedCount === 0 && result.remainingCount === 0) {
			statusMessage = 'No overlaps found.';
			return;
		}
		const extra =
			result.remainingCount > 0
				? ` (${result.remainingCount} cue(s) share identical start times and need manual review).`
				: '.';
		commitCues(result.cues, `Fixed ${result.fixedCount} overlap(s)${extra}`);
	}

	function handleAutoBalance() {
		const result = autoBalanceAllCues(cues, thresholds.maxCharsPerLine);
		if (result.changedCount === 0) {
			statusMessage = `All cues already fit within ${thresholds.maxCharsPerLine} CPL / 2 lines.`;
			return;
		}
		commitCues(result.cues, `Balanced line breaks in ${result.changedCount} cue(s).`);
	}

	function handleExtendShortCues() {
		const result = extendShortCues(cues, thresholds.minDurationMs, 50);
		if (result.changedCount === 0) {
			statusMessage = `No short cues could be safely extended to ${thresholds.minDurationMs} ms.`;
			return;
		}
		commitCues(result.cues, `Extended duration on ${result.changedCount} short cue(s).`);
	}

	function handleStripTags() {
		const result = stripAllTags(cues);
		if (result.changedCount === 0) {
			statusMessage = 'No formatting tags found.';
			return;
		}
		commitCues(result.cues, `Stripped formatting tags from ${result.changedCount} cue(s).`);
	}

	function resetThresholds() {
		thresholds = { ...DEFAULT_THRESHOLDS };
		statusMessage = 'Reset QA thresholds to defaults.';
	}

	function beginCueEdit(cueId: string) {
		selectedCueId = cueId;
		if (!editSnapshot) {
			editSnapshot = cloneCues(cues);
		}
	}

	function finishCueEdit(cueId: string, field: 'start' | 'end' | 'text', rawVal: string) {
		const before = editSnapshot;
		editSnapshot = null;

		const idx = cues.findIndex((c) => c.id === cueId);
		if (idx === -1) return;

		if (field === 'text') {
			const prevText = before?.[idx]?.text ?? cues[idx].text;
			if (prevText !== rawVal) {
				if (before) pushHistory(before);
				cues = cues.map((c, i) => (i === idx ? { ...c, text: rawVal } : c));
			}
			return;
		}

		const parsed = parseTimecode(rawVal);
		if (parsed === null) {
			errorMessage = 'Invalid timecode format. Use HH:MM:SS,mmm or MM:SS.mmm.';
			return;
		}

		const prevMs = before?.[idx]?.[field === 'start' ? 'startMs' : 'endMs'];
		if (prevMs !== parsed) {
			if (before) pushHistory(before);
			cues = cues.map((c, i) =>
				i === idx ? (field === 'start' ? { ...c, startMs: parsed } : { ...c, endMs: parsed }) : c
			);
			errorMessage = null;
		}
	}

	function setCueTimeFromPlayer(cueId: string, field: 'start' | 'end') {
		if (!mediaEl) return;
		const ms = Math.round(mediaEl.currentTime * 1000);
		const next = cues.map((c) =>
			c.id === cueId ? (field === 'start' ? { ...c, startMs: ms } : { ...c, endMs: ms }) : c
		);
		commitCues(next, `Set cue ${field} time to ${formatTimecode(ms, sourceFormat)}.`);
	}

	function insertCueAfter(cueId: string) {
		const idx = cues.findIndex((c) => c.id === cueId);
		if (idx === -1) return;
		const current = cues[idx];
		const startMs = current.endMs + 100;
		const endMs = startMs + 2000;
		const newCue: SubtitleCue = { id: makeCueId(), startMs, endMs, text: '' };
		const next = [...cues.slice(0, idx + 1), newCue, ...cues.slice(idx + 1)];
		selectedCueId = newCue.id;
		commitCues(next, 'Inserted new cue.');
	}

	function handleSplitCue(cueId: string) {
		const idx = cues.findIndex((c) => c.id === cueId);
		if (idx === -1) return;
		const [first, second] = splitCue(cues[idx]);
		const next = [...cues.slice(0, idx), first, second, ...cues.slice(idx + 1)];
		commitCues(next, 'Split cue into two.');
	}

	function handleMergeWithNext(cueId: string) {
		const idx = cues.findIndex((c) => c.id === cueId);
		if (idx === -1 || idx >= cues.length - 1) return;
		const merged = mergeTwoCues(cues[idx], cues[idx + 1]);
		const removedId = cues[idx + 1].id;
		const next = [...cues.slice(0, idx), merged, ...cues.slice(idx + 2)];
		selectedCueId = merged.id;
		if (driftCueAId === removedId) driftCueAId = merged.id;
		if (driftCueBId === removedId) driftCueBId = merged.id;
		commitCues(next, `Merged cues #${idx + 1} and #${idx + 2}.`);
	}

	function deleteCue(cueId: string) {
		const next = cues.filter((c) => c.id !== cueId);
		commitCues(next, 'Deleted cue.');
		if (selectedCueId === cueId) selectedCueId = next[0]?.id ?? null;
		if (driftCueAId === cueId) driftCueAId = next[0]?.id ?? '';
		if (driftCueBId === cueId) driftCueBId = next[next.length - 1]?.id ?? '';
	}

	function buildExportContent(): string {
		return serializeSubtitle(cues, {
			format: exportFormat,
			useCrlf: exportCrlf,
			includeBom: exportBom
		});
	}

	function handleExport() {
		if (cues.length === 0) return;
		const content = buildExportContent();
		const mime =
			exportFormat === 'vtt' ? 'text/vtt;charset=utf-8' : 'application/x-subrip;charset=utf-8';
		const blob = new Blob([content], { type: mime });
		const url = URL.createObjectURL(blob);

		const a = document.createElement('a');
		a.href = url;
		a.download = resolvedExportName;
		a.click();
		setTimeout(() => URL.revokeObjectURL(url), 1000);

		statusMessage = `Exported ${cues.length} cues as ${resolvedExportName}.`;
	}

	async function handleCopyExport() {
		if (cues.length === 0) return;
		try {
			await navigator.clipboard.writeText(buildExportContent());
			statusMessage = `Copied ${exportFormat.toUpperCase()} output (${cues.length} cues) to clipboard.`;
		} catch {
			errorMessage = 'Clipboard access denied by browser. Use Download instead.';
		}
	}

	function handleWindowKeydown(e: KeyboardEvent) {
		if (showIssueModal) {
			if (e.key === 'Escape') {
				showIssueModal = false;
			}
			return;
		}

		if (showLeaveModal && e.key === 'Escape') {
			cancelLeave();
			return;
		}

		const target = e.target as HTMLElement | null;
		const tag = target?.tagName?.toLowerCase();
		if (tag === 'input' || tag === 'textarea' || tag === 'select' || target?.isContentEditable) {
			return;
		}

		if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
			if (e.shiftKey) {
				if (redoStack.length > 0) {
					e.preventDefault();
					redo();
				}
			} else if (undoStack.length > 0) {
				e.preventDefault();
				undo();
			}
			return;
		}

		if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y' && redoStack.length > 0) {
			e.preventDefault();
			redo();
			return;
		}

		if (!mediaEl || !mediaUrl) return;

		if (e.code === 'Space') {
			e.preventDefault();
			if (mediaEl.paused) {
				void mediaEl.play();
			} else {
				mediaEl.pause();
			}
		} else if (e.key === 'ArrowLeft' && (e.altKey || e.shiftKey)) {
			e.preventDefault();
			const step = e.altKey ? 2000 : 500;
			seekToCue(currentTimeMs - step);
		} else if (e.key === 'ArrowRight' && (e.altKey || e.shiftKey)) {
			e.preventDefault();
			const step = e.altKey ? 2000 : 500;
			seekToCue(currentTimeMs + step);
		} else if (e.key === '[' && selectedCueId) {
			e.preventDefault();
			setCueTimeFromPlayer(selectedCueId, 'start');
		} else if (e.key === ']' && selectedCueId) {
			e.preventDefault();
			setCueTimeFromPlayer(selectedCueId, 'end');
		}
	}

	function cancelLeave() {
		showLeaveModal = false;
		pendingTarget = null;
	}

	async function confirmLeave() {
		const target = pendingTarget;
		showLeaveModal = false;
		pendingTarget = null;
		if (!target) return;

		bypassLeaveGuard = true;
		try {
			// eslint-disable-next-line svelte/no-navigation-without-resolve
			await goto(target);
		} finally {
			bypassLeaveGuard = false;
		}
	}
</script>

<svelte:window onkeydown={handleWindowKeydown} />

<input
	bind:this={subInputEl}
	type="file"
	accept=".srt,.vtt,text/vtt,text/plain"
	class="hidden"
	onchange={(e) => {
		void handleSubtitleFiles(e.currentTarget.files);
		e.currentTarget.value = '';
	}}
/>

<input
	bind:this={mediaInputEl}
	type="file"
	accept="video/*,audio/*,.mkv,.mov,.m4a"
	class="hidden"
	onchange={(e) => {
		handleMediaFiles(e.currentTarget.files);
		e.currentTarget.value = '';
	}}
/>

<div class="mx-auto w-full max-w-6xl px-4 sm:px-6 {cues.length === 0 ? 'py-8' : 'py-5'}">
	{#if cues.length === 0}
		<header class="mb-6 text-center">
			<h1 class="text-3xl font-bold tracking-tight text-slate-900">Subtitle Syncer &amp; Editor</h1>
			<p class="mx-auto mt-2 max-w-2xl text-sm text-balance text-slate-600">
				Shift timings, fix drift, drag cues on a live Web Audio waveform, run regex find &amp;
				replace, validate reading speed, and convert between <code>.srt</code> and
				<code>.vtt</code> right in your browser. Zero uploads.
			</p>
		</header>
	{/if}

	{#if errorMessage}
		<div
			role="alert"
			class="mb-4 flex items-start justify-between gap-3 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800"
		>
			<span>{errorMessage}</span>
			<button
				type="button"
				onclick={() => (errorMessage = null)}
				class="shrink-0 cursor-pointer text-xs font-semibold text-red-600 hover:text-red-800"
			>
				Dismiss
			</button>
		</div>
	{/if}

	{#if statusMessage}
		<div
			class="mb-4 flex items-start justify-between gap-3 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800"
		>
			<span>{statusMessage}</span>
			<button
				type="button"
				onclick={() => (statusMessage = null)}
				class="shrink-0 cursor-pointer text-xs font-semibold text-emerald-700 hover:text-emerald-900"
			>
				Dismiss
			</button>
		</div>
	{/if}

	{#if cues.length === 0}
		<!-- Empty Dropzone -->
		<button
			type="button"
			onclick={() => subInputEl?.click()}
			ondragover={(e) => {
				e.preventDefault();
				isDragging = true;
			}}
			ondragleave={() => (isDragging = false)}
			ondrop={(e) => {
				e.preventDefault();
				isDragging = false;
				void handleSubtitleFiles(e.dataTransfer?.files ?? null);
			}}
			class="flex w-full cursor-pointer flex-col items-center justify-center rounded-2xl border-2 border-dashed px-6 py-16 text-center transition {isDragging
				? 'border-indigo-500 bg-indigo-50'
				: 'border-slate-300 bg-white hover:border-indigo-400 hover:bg-slate-50/80'}"
		>
			<div
				class="mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-indigo-50 text-indigo-600 ring-1 ring-indigo-600/15 ring-inset"
			>
				<svg
					xmlns="http://www.w3.org/2000/svg"
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					stroke-width="2"
					stroke-linecap="round"
					stroke-linejoin="round"
					class="h-7 w-7"
					aria-hidden="true"
				>
					<rect width="18" height="14" x="3" y="5" rx="2" />
					<path d="M7 15h4M15 15h2M7 11h2M13 11h4" />
				</svg>
			</div>
			<p class="text-base font-semibold text-slate-800">Drop an .srt or .vtt file here</p>
			<p class="mt-1.5 text-xs text-slate-500">
				UTF-8 / BOM supported · Integer millisecond timing · Interactive Web Audio waveform timeline
			</p>
		</button>

		<div class="mt-4 flex justify-center">
			<button
				type="button"
				onclick={handleLoadSample}
				class="cursor-pointer rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-700 shadow-sm transition hover:bg-slate-50"
			>
				Load Sample SRT (with test issues)
			</button>
		</div>

		<div class="mt-6 grid grid-cols-1 gap-3 sm:grid-cols-3">
			<div class="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
				<p class="text-xs font-semibold text-slate-900">Shift, Drift &amp; FPS Sync</p>
				<p class="mt-1 text-[11px] leading-relaxed text-slate-500">
					Offset globally, run two-point linear drift correction, or convert between 23.976, 24, 25,
					and 29.97 fps with exact rational ratios.
				</p>
			</div>
			<div class="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
				<p class="text-xs font-semibold text-slate-900">Waveform &amp; Find/Replace</p>
				<p class="mt-1 text-[11px] leading-relaxed text-slate-500">
					Drag and resize cues directly on a pure Web Audio API waveform, plus regex Find &amp;
					Replace, Split/Merge, and Undo/Redo.
				</p>
			</div>
			<div class="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
				<p class="text-xs font-semibold text-slate-900">Custom QA &amp; Clean Fixes</p>
				<p class="mt-1 text-[11px] leading-relaxed text-slate-500">
					Tune CPS, CPL, and duration rules, auto-balance line wraps, fix overlaps, extend short
					cues, and export clean <code>.srt</code> / <code>.vtt</code>.
				</p>
			</div>
		</div>
	{:else}
		<div class="space-y-4">
			<!-- Top Summary Bar -->
			<div
				class="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white p-4 shadow-sm"
			>
				<div class="min-w-0">
					<div class="flex flex-wrap items-center gap-2">
						<span
							class="rounded-full bg-indigo-50 px-2 py-0.5 text-[11px] font-semibold text-indigo-700 uppercase ring-1 ring-indigo-600/20 ring-inset"
						>
							{sourceFormat}
						</span>
						<p class="truncate text-sm font-semibold text-slate-900">{sourceName}</p>
						<span class="text-xs text-slate-500 tabular-nums">{cues.length} cues</span>
						<span class="text-xs text-slate-400 tabular-nums">
							Span {formatShortTime(projectSummary.spanMs)} · Avg {projectSummary.avgCps.toFixed(1)} CPS
						</span>
					</div>

					{#if totalErrors > 0 || showReadabilityWarnings}
						<div class="mt-1.5 flex flex-wrap items-center gap-2 text-[11px] font-medium">
							{#if totalErrors > 0}
								<button
									type="button"
									onclick={() => openIssueInspector('error')}
									title="Click to inspect errors"
									class="inline-flex cursor-pointer items-center gap-1 rounded-full bg-red-50 px-2.5 py-0.5 text-red-700 ring-1 ring-red-600/20 transition ring-inset hover:bg-red-100 hover:ring-red-400/50"
								>
									<span>{totalErrors} error{totalErrors === 1 ? '' : 's'}</span>
									<span aria-hidden="true" class="text-[10px] opacity-75">↗</span>
								</button>
							{/if}

							{#if showReadabilityWarnings}
								<button
									type="button"
									disabled={totalWarnings === 0}
									onclick={() => openIssueInspector('warning')}
									title={totalWarnings > 0 ? 'Click to inspect warnings' : undefined}
									class="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 ring-1 transition ring-inset disabled:cursor-default {totalWarnings >
									0
										? 'cursor-pointer bg-amber-50 text-amber-700 ring-amber-600/20 hover:bg-amber-100 hover:ring-amber-400/50'
										: 'bg-slate-100 text-slate-600 ring-slate-200'}"
								>
									<span>{totalWarnings} warning{totalWarnings === 1 ? '' : 's'}</span>
									{#if totalWarnings > 0}
										<span aria-hidden="true" class="text-[10px] opacity-75">↗</span>
									{/if}
								</button>
							{/if}
						</div>
					{/if}
				</div>

				<div class="flex flex-wrap items-center gap-2">
					<button
						type="button"
						disabled={undoStack.length === 0}
						onclick={undo}
						class="cursor-pointer rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700 transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40"
					>
						Undo ({undoStack.length})
					</button>
					<button
						type="button"
						disabled={redoStack.length === 0}
						onclick={redo}
						class="cursor-pointer rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700 transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40"
					>
						Redo ({redoStack.length})
					</button>
					<button
						type="button"
						onclick={() => mediaInputEl?.click()}
						class="cursor-pointer rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-1.5 text-xs font-semibold text-indigo-700 transition hover:bg-indigo-100"
					>
						{mediaFile ? 'Change Media' : 'Attach Video/Audio'}
					</button>
					<button
						type="button"
						onclick={() => subInputEl?.click()}
						class="cursor-pointer rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 transition hover:bg-slate-50"
					>
						Open New
					</button>
					<button
						type="button"
						onclick={clearWorkspace}
						class="cursor-pointer rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 transition hover:bg-slate-50"
					>
						Clear
					</button>
				</div>
			</div>

			<!-- Optional Media Preview + Interactive Waveform Timeline -->
			{#if mediaUrl}
				<div class="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
					<div class="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs">
						<span class="truncate font-medium text-slate-700">
							Preview: {mediaFile?.name} ·
							<span class="font-mono text-slate-500">{formatShortTime(currentTimeMs)}</span>
						</span>
						<div class="flex items-center gap-3">
							<label class="flex items-center gap-1.5 text-[11px] text-slate-600">
								<span>Speed</span>
								<select
									bind:value={playbackRate}
									class="rounded border border-slate-300 bg-white px-1.5 py-0.5 font-mono text-[11px] text-slate-800"
								>
									{#each SPEED_OPTIONS as spd (spd)}
										<option value={spd}>{spd}×</option>
									{/each}
								</select>
							</label>
							<button
								type="button"
								onclick={clearMedia}
								class="cursor-pointer font-semibold text-slate-500 hover:text-red-600"
							>
								Remove Media
							</button>
						</div>
					</div>

					{#if mediaError}
						<div class="rounded-lg bg-slate-50 px-4 py-6 text-center text-xs text-slate-500">
							Your browser cannot play this video/audio codec directly. Try MP4 (H.264/AAC) or WebM.
						</div>
					{:else if mediaKind === 'video'}
						<div class="relative overflow-hidden rounded-lg bg-slate-950">
							<!-- svelte-ignore a11y_media_has_caption -->
							<video
								bind:this={mediaEl}
								src={mediaUrl}
								controls
								onloadedmetadata={(e) => {
									const dur = e.currentTarget.duration;
									if (Number.isFinite(dur) && dur > 0) mediaDurationMs = Math.round(dur * 1000);
									e.currentTarget.playbackRate = playbackRate;
								}}
								onplay={() => (isPlaying = true)}
								onpause={() => (isPlaying = false)}
								onended={() => (isPlaying = false)}
								ontimeupdate={(e) => {
									currentTimeMs = Math.round(e.currentTarget.currentTime * 1000);
								}}
								onerror={() => (mediaError = true)}
								class="mx-auto max-h-72 w-full object-contain"
							></video>

							{#if activeCueText}
								<div class="pointer-events-none absolute inset-x-4 bottom-12 flex justify-center">
									<p
										class="max-w-xl rounded bg-black/75 px-3 py-1.5 text-center text-sm leading-snug font-medium whitespace-pre-line text-white shadow"
									>
										{activeCueText}
									</p>
								</div>
							{/if}
						</div>
					{:else}
						<audio
							bind:this={mediaEl}
							src={mediaUrl}
							controls
							onloadedmetadata={(e) => {
								const dur = e.currentTarget.duration;
								if (Number.isFinite(dur) && dur > 0) mediaDurationMs = Math.round(dur * 1000);
								e.currentTarget.playbackRate = playbackRate;
							}}
							onplay={() => (isPlaying = true)}
							onpause={() => (isPlaying = false)}
							onended={() => (isPlaying = false)}
							ontimeupdate={(e) => {
								currentTimeMs = Math.round(e.currentTarget.currentTime * 1000);
							}}
							onerror={() => (mediaError = true)}
							class="w-full"
						></audio>
						{#if activeCueText}
							<div class="mt-2 rounded-lg bg-slate-900 px-3 py-2 text-center">
								<p class="text-sm whitespace-pre-line text-white">{activeCueText}</p>
							</div>
						{/if}
					{/if}

					<WaveformTimeline
						{cues}
						peaks={waveformPeaks}
						{waveformLoading}
						{waveformError}
						{largeFileNotice}
						{mediaDurationMs}
						{currentTimeMs}
						{selectedCueId}
						onForceDecode={mediaFile ? () => void decodeWaveformForFile(mediaFile!) : undefined}
						onSeek={seekToCue}
						onSelectCue={selectCueFromTimeline}
						onCueTimingCommit={handleWaveformCommit}
					/>

					<p class="mt-2 text-[10px] text-slate-400">
						Shortcuts (outside text boxes): <code>Space</code> Play/Pause ·
						<code>Shift+←/→</code> ±0.5s · <code>Alt+←/→</code> ±2s · <code>[</code> /
						<code>]</code> Set selected cue In/Out · <code>Ctrl+Z/Y</code> Undo/Redo
					</p>
				</div>
			{/if}

			<!-- Sync & Cleanup Toolbar + Export Panel -->
			<div class="grid grid-cols-1 gap-4 lg:grid-cols-3">
				<div class="rounded-xl border border-slate-200 bg-white p-4 shadow-sm lg:col-span-2">
					<div class="flex flex-wrap gap-1.5 border-b border-slate-100 pb-3">
						<button
							type="button"
							onclick={() => (activeToolTab = 'shift')}
							class="cursor-pointer rounded-lg px-3 py-1.5 text-xs font-semibold transition {activeToolTab ===
							'shift'
								? 'bg-indigo-600 text-white'
								: 'bg-slate-100 text-slate-700 hover:bg-slate-200'}"
						>
							Global Shift
						</button>
						<button
							type="button"
							onclick={() => (activeToolTab = 'drift')}
							class="cursor-pointer rounded-lg px-3 py-1.5 text-xs font-semibold transition {activeToolTab ===
							'drift'
								? 'bg-indigo-600 text-white'
								: 'bg-slate-100 text-slate-700 hover:bg-slate-200'}"
						>
							Two-Point Drift
						</button>
						<button
							type="button"
							onclick={() => (activeToolTab = 'fps')}
							class="cursor-pointer rounded-lg px-3 py-1.5 text-xs font-semibold transition {activeToolTab ===
							'fps'
								? 'bg-indigo-600 text-white'
								: 'bg-slate-100 text-slate-700 hover:bg-slate-200'}"
						>
							FPS Convert
						</button>
						<button
							type="button"
							onclick={() => (activeToolTab = 'find')}
							class="cursor-pointer rounded-lg px-3 py-1.5 text-xs font-semibold transition {activeToolTab ===
							'find'
								? 'bg-indigo-600 text-white'
								: 'bg-slate-100 text-slate-700 hover:bg-slate-200'}"
						>
							Find &amp; Replace
						</button>
						<button
							type="button"
							onclick={() => (activeToolTab = 'cleanup')}
							class="cursor-pointer rounded-lg px-3 py-1.5 text-xs font-semibold transition {activeToolTab ===
							'cleanup'
								? 'bg-indigo-600 text-white'
								: 'bg-slate-100 text-slate-700 hover:bg-slate-200'}"
						>
							Quick Fixes &amp; QA
						</button>
					</div>

					<div class="pt-4">
						{#if activeToolTab === 'shift'}
							<div class="flex flex-wrap items-end gap-2">
								<div>
									<label for="shift-ms" class="mb-1 block text-[11px] font-medium text-slate-600">
										Offset (ms, negative = earlier)
									</label>
									<input
										id="shift-ms"
										type="number"
										step="50"
										bind:value={shiftMsInput}
										class="w-36 rounded-lg border border-slate-300 px-2.5 py-1.5 font-mono text-xs text-slate-900 focus:border-indigo-500 focus:outline-none"
									/>
								</div>
								<button
									type="button"
									onclick={() => applyGlobalShift(shiftMsInput)}
									class="cursor-pointer rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700"
								>
									Apply Shift
								</button>
							</div>

							<div class="mt-3 flex flex-wrap gap-1.5">
								{#each [-1000, -500, -100, 100, 500, 1000] as step (step)}
									<button
										type="button"
										onclick={() => applyGlobalShift(step)}
										class="cursor-pointer rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1 font-mono text-[11px] font-medium text-slate-700 hover:bg-slate-100"
									>
										{step > 0 ? `+${step}` : step}ms
									</button>
								{/each}
							</div>
						{:else if activeToolTab === 'drift'}
							<div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
								<div class="space-y-1.5 rounded-lg border border-slate-100 bg-slate-50/70 p-3">
									<label for="drift-a" class="block text-[11px] font-semibold text-slate-700">
										Point A (early cue)
									</label>
									<select
										id="drift-a"
										bind:value={driftCueAId}
										class="w-full rounded-md border border-slate-300 bg-white px-2 py-1 text-xs text-slate-900"
									>
										{#each cues as cue, idx (cue.id)}
											<option value={cue.id}>
												#{idx + 1} ({formatShortTime(cue.startMs)}) {stripFormattingTags(
													cue.text
												).slice(0, 28)}
											</option>
										{/each}
									</select>
									<div class="flex items-center gap-1.5">
										<input
											aria-label="Point A target timecode"
											type="text"
											bind:value={driftTargetAInput}
											class="w-full rounded-md border border-slate-300 bg-white px-2 py-1 font-mono text-xs text-slate-900"
										/>
										{#if mediaUrl}
											<button
												type="button"
												onclick={() =>
													(driftTargetAInput = formatTimecode(currentTimeMs, sourceFormat))}
												class="shrink-0 cursor-pointer rounded-md bg-slate-200 px-2 py-1 text-[10px] font-semibold text-slate-700 hover:bg-slate-300"
											>
												Use Player
											</button>
										{/if}
									</div>
								</div>

								<div class="space-y-1.5 rounded-lg border border-slate-100 bg-slate-50/70 p-3">
									<label for="drift-b" class="block text-[11px] font-semibold text-slate-700">
										Point B (late cue)
									</label>
									<select
										id="drift-b"
										bind:value={driftCueBId}
										class="w-full rounded-md border border-slate-300 bg-white px-2 py-1 text-xs text-slate-900"
									>
										{#each cues as cue, idx (cue.id)}
											<option value={cue.id}>
												#{idx + 1} ({formatShortTime(cue.startMs)}) {stripFormattingTags(
													cue.text
												).slice(0, 28)}
											</option>
										{/each}
									</select>
									<div class="flex items-center gap-1.5">
										<input
											aria-label="Point B target timecode"
											type="text"
											bind:value={driftTargetBInput}
											class="w-full rounded-md border border-slate-300 bg-white px-2 py-1 font-mono text-xs text-slate-900"
										/>
										{#if mediaUrl}
											<button
												type="button"
												onclick={() =>
													(driftTargetBInput = formatTimecode(currentTimeMs, sourceFormat))}
												class="shrink-0 cursor-pointer rounded-md bg-slate-200 px-2 py-1 text-[10px] font-semibold text-slate-700 hover:bg-slate-300"
											>
												Use Player
											</button>
										{/if}
									</div>
								</div>
							</div>

							<div class="mt-3 flex flex-wrap items-center justify-between gap-2">
								<p class="text-[11px] text-slate-600">
									{#if driftPreview && 'error' in driftPreview}
										<span class="text-red-600">{driftPreview.error}</span>
									{:else if driftPreview}
										Scale:
										<code class="font-semibold text-slate-900">
											{driftPreview.scale.toFixed(5)}×
										</code>
										· Base offset:
										<code class="font-semibold text-slate-900">
											{Math.round(driftPreview.offsetMs)} ms
										</code>
									{/if}
								</p>
								<button
									type="button"
									onclick={handleApplyDrift}
									class="cursor-pointer rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700"
								>
									Apply Drift Sync
								</button>
							</div>
						{:else if activeToolTab === 'fps'}
							<div class="flex flex-wrap items-end gap-2">
								<div class="min-w-60 flex-1">
									<label for="fps-preset" class="mb-1 block text-[11px] font-medium text-slate-600">
										Convert timing from source FPS to video FPS
									</label>
									<select
										id="fps-preset"
										bind:value={selectedFpsPreset}
										class="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900 focus:border-indigo-500 focus:outline-none"
									>
										{#each FPS_PRESETS as preset (preset.id)}
											<option value={preset.id}>{preset.label}</option>
										{/each}
									</select>
								</div>
								<button
									type="button"
									onclick={handleApplyFps}
									class="cursor-pointer rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700"
								>
									Convert FPS
								</button>
							</div>
						{:else if activeToolTab === 'find'}
							<div class="space-y-3">
								<div class="grid grid-cols-1 gap-2 sm:grid-cols-2">
									<div>
										<label
											for="find-input"
											class="mb-1 block text-[11px] font-medium text-slate-600"
										>
											Find
										</label>
										<input
											id="find-input"
											type="text"
											bind:value={findQuery}
											placeholder={findUseRegex ? 'e.g. \\bcolor\\b' : 'Text to find...'}
											class="w-full rounded-lg border border-slate-300 px-2.5 py-1.5 text-xs text-slate-900 focus:border-indigo-500 focus:outline-none"
										/>
									</div>
									<div>
										<label
											for="replace-input"
											class="mb-1 block text-[11px] font-medium text-slate-600"
										>
											Replace with
										</label>
										<input
											id="replace-input"
											type="text"
											bind:value={replaceQuery}
											placeholder={findUseRegex ? 'Supports $1, $&...' : 'Replacement text...'}
											class="w-full rounded-lg border border-slate-300 px-2.5 py-1.5 text-xs text-slate-900 focus:border-indigo-500 focus:outline-none"
										/>
									</div>
								</div>

								<div class="flex flex-wrap items-center justify-between gap-2">
									<div class="flex flex-wrap items-center gap-3 text-[11px] text-slate-600">
										<label class="flex cursor-pointer items-center gap-1.5">
											<input
												type="checkbox"
												bind:checked={findCaseSensitive}
												class="h-3.5 w-3.5 rounded text-indigo-600"
											/>
											<span>Case sensitive</span>
										</label>
										<label class="flex cursor-pointer items-center gap-1.5">
											<input
												type="checkbox"
												bind:checked={findUseRegex}
												class="h-3.5 w-3.5 rounded text-indigo-600"
											/>
											<span>Regex</span>
										</label>
										<label class="flex cursor-pointer items-center gap-1.5">
											<input
												type="checkbox"
												bind:checked={findOnlyFiltered}
												class="h-3.5 w-3.5 rounded text-indigo-600"
											/>
											<span>Filtered cues only</span>
										</label>
									</div>

									<div class="flex items-center gap-2">
										{#if findPreview.error}
											<span class="text-[11px] text-red-600">{findPreview.error}</span>
										{:else if findQuery}
											<span class="text-[11px] font-medium text-slate-600">
												{findPreview.matchCount} match{findPreview.matchCount === 1 ? '' : 'es'} in {findPreview.affectedCues}
												cue{findPreview.affectedCues === 1 ? '' : 's'}
											</span>
										{/if}
										<button
											type="button"
											disabled={!findQuery ||
												Boolean(findPreview.error) ||
												findPreview.matchCount === 0}
											onclick={handleReplaceAll}
											class="cursor-pointer rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-40"
										>
											Replace All
										</button>
									</div>
								</div>
							</div>
						{:else}
							<div class="space-y-3">
								<div class="flex flex-wrap gap-2">
									<button
										type="button"
										onclick={handleSortCues}
										class="cursor-pointer rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
									>
										Sort by Start Time
									</button>
									<button
										type="button"
										onclick={handleFixOverlaps}
										class="cursor-pointer rounded-lg border border-amber-300 bg-amber-50 px-3 py-1.5 text-xs font-semibold text-amber-800 hover:bg-amber-100"
									>
										Fix Overlaps (50 ms gap)
									</button>
									<button
										type="button"
										onclick={handleAutoBalance}
										class="cursor-pointer rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-1.5 text-xs font-semibold text-indigo-700 hover:bg-indigo-100"
									>
										Auto-Balance Lines (≤{thresholds.maxCharsPerLine} CPL)
									</button>
									<button
										type="button"
										onclick={handleExtendShortCues}
										class="cursor-pointer rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-1.5 text-xs font-semibold text-emerald-800 hover:bg-emerald-100"
									>
										Extend Short Cues (&lt;{thresholds.minDurationMs} ms)
									</button>
									<button
										type="button"
										onclick={handleStripTags}
										class="cursor-pointer rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
									>
										Strip Formatting Tags (&lt;i&gt;, &lt;b&gt;, &#123;\...&#125;)
									</button>
								</div>

								<button
									type="button"
									role="switch"
									aria-checked={showReadabilityWarnings}
									onclick={() => setReadabilityWarnings(!showReadabilityWarnings)}
									class="flex w-full cursor-pointer items-center justify-between gap-3 rounded-lg border border-slate-200 bg-slate-50/70 px-3 py-2 text-left text-[11px] font-medium text-slate-700 transition hover:bg-slate-100/70 focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-1 focus-visible:outline-none"
								>
									<span>
										Readability check (Too short/long, CPS, line width &amp; line count)
									</span>
									<span
										class="inline-flex h-4 w-7 shrink-0 items-center rounded-full p-0.5 transition-colors {showReadabilityWarnings
											? 'bg-indigo-600'
											: 'bg-slate-300'}"
										aria-hidden="true"
									>
										<span
											class="h-3 w-3 rounded-full bg-white shadow-sm transition-transform {showReadabilityWarnings
												? 'translate-x-3'
												: 'translate-x-0'}"
										></span>
									</span>
								</button>

								<details class="rounded-lg border border-slate-200 bg-slate-50/70 px-3 py-2">
									<summary class="cursor-pointer text-[11px] font-semibold text-slate-700">
										Customize QA Thresholds
									</summary>
									<div class="mt-2.5 grid grid-cols-2 gap-2 sm:grid-cols-5">
										<label class="text-[10px] font-medium text-slate-600">
											Min ms
											<input
												type="number"
												min="100"
												step="100"
												bind:value={thresholds.minDurationMs}
												class="mt-0.5 w-full rounded border border-slate-300 bg-white px-2 py-1 font-mono text-[11px] text-slate-900"
											/>
										</label>
										<label class="text-[10px] font-medium text-slate-600">
											Max ms
											<input
												type="number"
												min="1000"
												step="500"
												bind:value={thresholds.maxDurationMs}
												class="mt-0.5 w-full rounded border border-slate-300 bg-white px-2 py-1 font-mono text-[11px] text-slate-900"
											/>
										</label>
										<label class="text-[10px] font-medium text-slate-600">
											Max CPS
											<input
												type="number"
												min="5"
												max="50"
												step="1"
												bind:value={thresholds.maxCps}
												class="mt-0.5 w-full rounded border border-slate-300 bg-white px-2 py-1 font-mono text-[11px] text-slate-900"
											/>
										</label>
										<label class="text-[10px] font-medium text-slate-600">
											Max CPL
											<input
												type="number"
												min="20"
												max="80"
												step="1"
												bind:value={thresholds.maxCharsPerLine}
												class="mt-0.5 w-full rounded border border-slate-300 bg-white px-2 py-1 font-mono text-[11px] text-slate-900"
											/>
										</label>
										<label class="text-[10px] font-medium text-slate-600">
											Max lines
											<input
												type="number"
												min="1"
												max="5"
												step="1"
												bind:value={thresholds.maxLines}
												class="mt-0.5 w-full rounded border border-slate-300 bg-white px-2 py-1 font-mono text-[11px] text-slate-900"
											/>
										</label>
									</div>
									<button
										type="button"
										onclick={resetThresholds}
										class="mt-2 cursor-pointer text-[10px] font-semibold text-indigo-600 hover:underline"
									>
										Reset defaults (800 ms / 7000 ms / 20 CPS / 42 CPL / 2 lines)
									</button>
								</details>
							</div>
						{/if}
					</div>
				</div>

				<!-- Export Panel -->
				<div class="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
					<h2 class="text-xs font-bold tracking-wide text-slate-500 uppercase">Export Subtitle</h2>
					<div class="mt-3 space-y-2.5">
						<div>
							<label for="export-name" class="mb-1 block text-[11px] font-medium text-slate-600">
								Filename (<code>.{exportFormat}</code> added automatically)
							</label>
							<input
								id="export-name"
								type="text"
								bind:value={exportBaseName}
								class="w-full rounded-lg border border-slate-300 px-2.5 py-1.5 text-xs text-slate-900 focus:border-indigo-500 focus:outline-none"
							/>
						</div>

						<div class="flex gap-2">
							<button
								type="button"
								onclick={() => (exportFormat = 'srt')}
								class="flex-1 cursor-pointer rounded-lg border py-1.5 text-xs font-semibold transition {exportFormat ===
								'srt'
									? 'border-slate-900 bg-slate-900 text-white'
									: 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'}"
							>
								.SRT
							</button>
							<button
								type="button"
								onclick={() => (exportFormat = 'vtt')}
								class="flex-1 cursor-pointer rounded-lg border py-1.5 text-xs font-semibold transition {exportFormat ===
								'vtt'
									? 'border-slate-900 bg-slate-900 text-white'
									: 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'}"
							>
								.VTT
							</button>
						</div>

						<div class="flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-slate-600">
							<label class="flex cursor-pointer items-center gap-1.5">
								<input
									type="checkbox"
									bind:checked={exportCrlf}
									class="h-3.5 w-3.5 rounded text-indigo-600"
								/>
								<span>CRLF endings</span>
							</label>
							<label class="flex cursor-pointer items-center gap-1.5">
								<input
									type="checkbox"
									bind:checked={exportBom}
									class="h-3.5 w-3.5 rounded text-indigo-600"
								/>
								<span>UTF-8 BOM</span>
							</label>
						</div>

						<div class="flex gap-2">
							<button
								type="button"
								onclick={handleExport}
								class="flex-1 cursor-pointer rounded-lg bg-emerald-600 px-3 py-2 text-xs font-semibold text-white shadow-sm transition hover:bg-emerald-700"
							>
								Download {resolvedExportName}
							</button>
							<button
								type="button"
								onclick={() => void handleCopyExport()}
								class="cursor-pointer rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-700 transition hover:bg-slate-50"
								title="Copy formatted subtitle output"
							>
								Copy
							</button>
						</div>
					</div>
				</div>
			</div>

			<!-- Filter & Search Bar -->
			<div
				class="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-slate-200 bg-white px-4 py-2.5 shadow-sm"
			>
				<div class="flex flex-wrap items-center gap-1.5">
					<button
						type="button"
						onclick={() => (filterMode = 'all')}
						class="cursor-pointer rounded-md px-2.5 py-1 text-xs font-semibold transition {filterMode ===
						'all'
							? 'bg-slate-900 text-white'
							: 'bg-slate-100 text-slate-700 hover:bg-slate-200'}"
					>
						All ({cues.length})
					</button>
					{#if showReadabilityWarnings}
						<button
							type="button"
							onclick={() => (filterMode = 'issues')}
							class="cursor-pointer rounded-md px-2.5 py-1 text-xs font-semibold transition {filterMode ===
							'issues'
								? 'bg-slate-800 text-white'
								: 'bg-slate-100 text-slate-700 hover:bg-slate-200'}"
						>
							Issues ({cuesWithIssuesCount})
						</button>
					{/if}
					{#if cuesWithErrorsCount > 0}
						<button
							type="button"
							onclick={() => (filterMode = 'errors')}
							class="cursor-pointer rounded-md px-2.5 py-1 text-xs font-semibold transition {filterMode ===
							'errors'
								? 'bg-red-600 text-white'
								: 'bg-red-50 text-red-700 hover:bg-red-100'}"
						>
							Errors ({cuesWithErrorsCount})
						</button>
					{/if}
					{#if showReadabilityWarnings}
						<button
							type="button"
							onclick={() => (filterMode = 'warnings')}
							class="cursor-pointer rounded-md px-2.5 py-1 text-xs font-semibold transition {filterMode ===
							'warnings'
								? 'bg-amber-600 text-white'
								: 'bg-amber-50 text-amber-800 hover:bg-amber-100'}"
						>
							Warnings ({cuesWithWarningsCount})
						</button>
					{/if}
				</div>

				<div
					class="flex w-full flex-wrap items-center justify-between gap-3 sm:w-auto sm:justify-end"
				>
					<button
						type="button"
						role="switch"
						aria-checked={showReadabilityWarnings}
						onclick={() => setReadabilityWarnings(!showReadabilityWarnings)}
						title="Toggle optional readability warnings (duration, CPS, line width, line count)"
						class="inline-flex shrink-0 cursor-pointer items-center gap-2 rounded-md text-xs font-medium text-slate-600 transition hover:text-slate-900 focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-2 focus-visible:outline-none"
					>
						<span>Readability check</span>
						<span
							class="inline-flex h-5 w-9 shrink-0 items-center rounded-full p-0.5 transition-colors {showReadabilityWarnings
								? 'bg-indigo-600'
								: 'bg-slate-200'}"
							aria-hidden="true"
						>
							<span
								class="h-4 w-4 rounded-full bg-white shadow-sm transition-transform {showReadabilityWarnings
									? 'translate-x-4'
									: 'translate-x-0'}"
							></span>
						</span>
					</button>

					<span class="hidden h-5 w-px bg-slate-200 sm:block" aria-hidden="true"></span>

					<input
						type="search"
						bind:value={searchQuery}
						placeholder="Filter dialogue..."
						class="min-w-40 flex-1 rounded-lg border border-slate-300 px-3 py-1.5 text-xs text-slate-900 focus:border-indigo-500 focus:outline-none sm:w-60 sm:flex-none"
					/>
				</div>
			</div>

			<!-- Cue Editor List -->
			<div class="space-y-2">
				{#if displayedCues.length === 0}
					<div
						class="rounded-xl border border-slate-200 bg-white px-4 py-8 text-center text-xs text-slate-500"
					>
						No cues match your current filter.
					</div>
				{:else}
					{#each displayedCues as cue (cue.id)}
						{const posNum = $derived(cueIndexMap.get(cue.id) ?? 0)}
						{const canMergeNext = $derived(posNum > 0 && posNum < cues.length)}
						{const isSelected = $derived(selectedCueId === cue.id)}
						{const isPlayingCue = $derived(
							Boolean(mediaUrl) && cue.startMs <= currentTimeMs && currentTimeMs <= cue.endMs
						)}
						<div
							id="cue-card-{cue.id}"
							class="rounded-xl border bg-white p-3 shadow-sm transition {isPlayingCue
								? 'border-indigo-500 ring-2 ring-indigo-500/30'
								: isSelected
									? 'border-indigo-400 ring-1 ring-indigo-400/30'
									: getCueIssues(cue.id).some((i) => i.severity === 'error')
										? 'border-red-200 bg-red-50/20'
										: getCueIssues(cue.id).length > 0
											? 'border-amber-200 bg-amber-50/15'
											: 'border-slate-200'}"
						>
							<div class="flex flex-col gap-2.5 md:flex-row md:items-start">
								<!-- Index & Timings -->
								<div class="flex shrink-0 flex-col gap-1.5 md:w-44">
									<div class="flex items-center justify-between gap-2">
										<button
											type="button"
											onclick={() => {
												selectedCueId = cue.id;
												if (mediaUrl) seekToCue(cue.startMs);
											}}
											class="cursor-pointer rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[11px] font-bold text-slate-700 hover:bg-indigo-100 hover:text-indigo-700"
											title={mediaUrl ? 'Select & seek media to this cue' : 'Select cue'}
										>
											#{posNum}
										</button>
										<span class="font-mono text-[11px] text-slate-500 tabular-nums">
											{formatDuration(cue.endMs - cue.startMs)}
										</span>
									</div>

									<div class="flex items-center gap-1">
										<input
											type="text"
											aria-label="Cue start time"
											value={formatTimecode(cue.startMs, sourceFormat)}
											onfocus={() => beginCueEdit(cue.id)}
											onblur={(e) => finishCueEdit(cue.id, 'start', e.currentTarget.value)}
											onkeydown={(e) => {
												if (e.key === 'Enter') e.currentTarget.blur();
											}}
											class="w-full rounded border border-slate-300 px-1.5 py-1 font-mono text-[11px] text-slate-800 focus:border-indigo-500 focus:outline-none"
										/>
										{#if mediaUrl}
											<button
												type="button"
												onclick={() => setCueTimeFromPlayer(cue.id, 'start')}
												class="shrink-0 cursor-pointer rounded bg-slate-100 px-1.5 py-1 text-[10px] font-semibold text-slate-600 hover:bg-slate-200"
												title="Set start from player ([)"
											>
												In
											</button>
										{/if}
									</div>

									<div class="flex items-center gap-1">
										<input
											type="text"
											aria-label="Cue end time"
											value={formatTimecode(cue.endMs, sourceFormat)}
											onfocus={() => beginCueEdit(cue.id)}
											onblur={(e) => finishCueEdit(cue.id, 'end', e.currentTarget.value)}
											onkeydown={(e) => {
												if (e.key === 'Enter') e.currentTarget.blur();
											}}
											class="w-full rounded border border-slate-300 px-1.5 py-1 font-mono text-[11px] text-slate-800 focus:border-indigo-500 focus:outline-none"
										/>
										{#if mediaUrl}
											<button
												type="button"
												onclick={() => setCueTimeFromPlayer(cue.id, 'end')}
												class="shrink-0 cursor-pointer rounded bg-slate-100 px-1.5 py-1 text-[10px] font-semibold text-slate-600 hover:bg-slate-200"
												title="Set end from player (])"
											>
												Out
											</button>
										{/if}
									</div>
								</div>

								<!-- Textarea & QA Badges -->
								<div class="flex-1 space-y-1.5">
									<textarea
										rows="2"
										aria-label="Cue dialogue text"
										value={cue.text}
										onfocus={() => beginCueEdit(cue.id)}
										onblur={(e) => finishCueEdit(cue.id, 'text', e.currentTarget.value)}
										class="w-full resize-y rounded-lg border border-slate-300 px-2.5 py-1.5 text-sm leading-snug text-slate-900 focus:border-indigo-500 focus:outline-none"
									></textarea>

									<div class="flex flex-wrap items-center justify-between gap-2">
										<div class="flex flex-wrap items-center gap-1.5 text-[10px] font-medium">
											<span
												class="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-slate-600 tabular-nums"
											>
												{(statsMap.get(cue.id)?.cps ?? 0).toFixed(1)} CPS
											</span>
											<span
												class="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-slate-600 tabular-nums"
											>
												{statsMap.get(cue.id)?.maxLineLength ?? 0} CPL
											</span>

											{#each getCueIssues(cue.id) as issue (issue.kind)}
												<span
													class="rounded px-1.5 py-0.5 {issue.severity === 'error'
														? 'bg-red-100 text-red-700'
														: 'bg-amber-100 text-amber-800'}"
												>
													{issue.message}
												</span>
											{/each}
										</div>

										<div class="flex flex-wrap items-center gap-1 text-[11px]">
											<button
												type="button"
												onclick={() => handleSplitCue(cue.id)}
												class="cursor-pointer rounded px-2 py-0.5 font-medium text-slate-600 hover:bg-slate-100 hover:text-slate-900"
											>
												Split
											</button>
											{#if canMergeNext}
												<button
													type="button"
													onclick={() => handleMergeWithNext(cue.id)}
													class="cursor-pointer rounded px-2 py-0.5 font-medium text-indigo-600 hover:bg-indigo-50"
													title="Merge with cue #{posNum + 1}"
												>
													Merge ↓
												</button>
											{/if}
											<button
												type="button"
												onclick={() => insertCueAfter(cue.id)}
												class="cursor-pointer rounded px-2 py-0.5 font-medium text-slate-600 hover:bg-slate-100 hover:text-slate-900"
											>
												+ Below
											</button>
											<button
												type="button"
												onclick={() => deleteCue(cue.id)}
												class="cursor-pointer rounded px-2 py-0.5 font-medium text-red-600 hover:bg-red-50"
											>
												Delete
											</button>
										</div>
									</div>
								</div>
							</div>
						</div>
					{/each}

					{#if filteredCues.length > displayedCues.length}
						<div class="flex items-center justify-center gap-2 pt-2">
							<button
								type="button"
								onclick={() => (visibleLimit += RENDER_STEP)}
								class="cursor-pointer rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
							>
								Show {Math.min(RENDER_STEP, filteredCues.length - displayedCues.length)} more ({filteredCues.length -
									displayedCues.length} remaining)
							</button>
							<button
								type="button"
								onclick={() => (visibleLimit = filteredCues.length)}
								class="cursor-pointer rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
							>
								Show all
							</button>
						</div>
					{/if}
				{/if}
			</div>
		</div>
	{/if}
</div>

<!-- Leave Confirmation Modal -->
{#if showLeaveModal}
	<div class="fixed inset-0 z-50 flex items-center justify-center p-4">
		<button
			type="button"
			tabindex="-1"
			aria-label="Cancel navigation"
			onclick={cancelLeave}
			class="fixed inset-0 cursor-default bg-slate-900/50 backdrop-blur-sm"
		></button>

		<div
			role="dialog"
			aria-modal="true"
			aria-labelledby="leave-modal-title"
			class="relative z-10 w-full max-w-md rounded-2xl border border-slate-200 bg-white p-6 shadow-xl"
		>
			<div class="flex items-start gap-3">
				<div
					class="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-amber-100 text-amber-600"
				>
					<svg
						xmlns="http://www.w3.org/2000/svg"
						viewBox="0 0 24 24"
						fill="none"
						stroke="currentColor"
						stroke-width="2"
						stroke-linecap="round"
						stroke-linejoin="round"
						class="h-5 w-5"
						aria-hidden="true"
					>
						<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z" />
						<path d="M12 9v4" />
						<path d="M12 17h.01" />
					</svg>
				</div>

				<div class="flex-1">
					<h2 id="leave-modal-title" class="text-base font-bold text-slate-900">
						Leave editor and discard unsaved edits?
					</h2>
					<p class="mt-1.5 text-sm leading-relaxed text-slate-600">
						Your subtitle edits stay purely in browser memory. Make sure to export your file before
						leaving this page.
					</p>
				</div>
			</div>

			<div class="mt-5 flex flex-wrap justify-end gap-2">
				<button
					type="button"
					onclick={cancelLeave}
					class="cursor-pointer rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-700 transition hover:bg-slate-50"
				>
					Stay Here
				</button>
				<button
					type="button"
					onclick={confirmLeave}
					class="cursor-pointer rounded-lg bg-red-600 px-4 py-2 text-xs font-semibold text-white shadow-sm transition hover:bg-red-700"
				>
					Leave &amp; Clear
				</button>
			</div>
		</div>
	</div>
{/if}

<!-- Issue Inspector Modal (Close-Up View) -->
{#if showIssueModal}
	<div class="fixed inset-0 z-50 flex items-center justify-center p-4">
		<button
			type="button"
			tabindex="-1"
			aria-label="Close issue inspector"
			onclick={() => (showIssueModal = false)}
			class="fixed inset-0 cursor-default bg-slate-900/50 backdrop-blur-sm"
		></button>

		<div
			role="dialog"
			aria-modal="true"
			aria-labelledby="issue-modal-title"
			class="relative z-10 flex max-h-[85vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xl"
		>
			<!-- Modal Header -->
			<div class="flex items-start justify-between gap-3 border-b border-slate-100 px-5 py-4">
				<div>
					<h2 id="issue-modal-title" class="text-base font-bold text-slate-900">
						Quality Check Details
					</h2>
					<p class="mt-0.5 text-xs text-slate-500">
						{#if showReadabilityWarnings}
							{sourceName} · {#if totalErrors > 0}{totalErrors} error{totalErrors === 1 ? '' : 's'},
							{/if}{totalWarnings}
							warning{totalWarnings === 1 ? '' : 's'}
						{:else if totalErrors > 0}
							{sourceName} · {totalErrors} error{totalErrors === 1 ? '' : 's'} (readability warnings off)
						{:else}
							{sourceName} · Readability warnings off
						{/if}
					</p>
				</div>
				<button
					type="button"
					onclick={() => (showIssueModal = false)}
					aria-label="Close"
					class="cursor-pointer rounded-lg px-2 py-1 text-xs font-semibold text-slate-500 transition hover:bg-slate-100 hover:text-slate-900"
				>
					✕
				</button>
			</div>

			<!-- Severity Tabs & Summary Chips -->
			<div class="border-b border-slate-100 bg-slate-50/70 px-5 py-3">
				<div class="flex flex-wrap items-center justify-between gap-2">
					<div class="flex flex-wrap items-center gap-1.5">
						{#if totalErrors > 0}
							<button
								type="button"
								onclick={() => (issueModalTab = 'error')}
								class="cursor-pointer rounded-lg px-3 py-1.5 text-xs font-semibold transition {issueModalTab ===
								'error'
									? 'bg-red-600 text-white shadow-sm'
									: 'bg-white text-red-700 ring-1 ring-red-200 ring-inset hover:bg-red-50'}"
							>
								Errors ({totalErrors})
							</button>
						{/if}
						{#if showReadabilityWarnings}
							<button
								type="button"
								onclick={() => (issueModalTab = 'warning')}
								class="cursor-pointer rounded-lg px-3 py-1.5 text-xs font-semibold transition {issueModalTab ===
								'warning'
									? 'bg-amber-600 text-white shadow-sm'
									: 'bg-white text-amber-800 ring-1 ring-amber-200 ring-inset hover:bg-amber-50'}"
							>
								Warnings ({totalWarnings})
							</button>
							{#if totalErrors > 0}
								<button
									type="button"
									onclick={() => (issueModalTab = 'all')}
									class="cursor-pointer rounded-lg px-3 py-1.5 text-xs font-semibold transition {issueModalTab ===
									'all'
										? 'bg-slate-900 text-white shadow-sm'
										: 'bg-white text-slate-700 ring-1 ring-slate-200 ring-inset hover:bg-slate-100'}"
								>
									All ({totalErrors + totalWarnings})
								</button>
							{/if}
						{/if}
					</div>

					<button
						type="button"
						role="switch"
						aria-checked={showReadabilityWarnings}
						onclick={() => setReadabilityWarnings(!showReadabilityWarnings)}
						class="inline-flex cursor-pointer items-center gap-2 rounded-md text-[11px] font-medium text-slate-600 transition hover:text-slate-900 focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-1 focus-visible:outline-none"
					>
						<span>Readability check</span>
						<span
							class="inline-flex h-4 w-7 shrink-0 items-center rounded-full p-0.5 transition-colors {showReadabilityWarnings
								? 'bg-indigo-600'
								: 'bg-slate-300'}"
							aria-hidden="true"
						>
							<span
								class="h-3 w-3 rounded-full bg-white shadow-sm transition-transform {showReadabilityWarnings
									? 'translate-x-3'
									: 'translate-x-0'}"
							></span>
						</span>
					</button>
				</div>

				{#if issueSummaryByKind.length > 0}
					<div class="mt-2.5 flex flex-wrap gap-1.5">
						{#each issueSummaryByKind as entry (entry.kind)}
							<span
								class="rounded-md px-2 py-0.5 text-[11px] font-medium ring-1 ring-inset {entry.severity ===
								'error'
									? 'bg-red-50 text-red-700 ring-red-200'
									: 'bg-amber-50 text-amber-800 ring-amber-200'}"
							>
								{entry.label}: <span class="font-mono font-semibold">{entry.count}</span>
							</span>
						{/each}
					</div>
				{/if}
			</div>

			<!-- Scrollable Issue List -->
			<div class="flex-1 space-y-2 overflow-y-auto px-5 py-4">
				{#if filteredIssueDetails.length === 0}
					<div
						class="rounded-xl border border-slate-200 bg-slate-50 px-4 py-10 text-center text-xs text-slate-500"
					>
						{#if !showReadabilityWarnings}
							Enable <strong>Readability check</strong> above to check duration, CPS, line width, and
							line count.
						{:else}
							No {issueModalTab === 'all' ? 'issues' : `${issueModalTab}s`} found with the current QA
							thresholds.
						{/if}
					</div>
				{:else}
					{#each filteredIssueDetails as item (item.key)}
						<div
							class="flex flex-wrap items-start justify-between gap-3 rounded-xl border p-3 {item.severity ===
							'error'
								? 'border-red-200 bg-red-50/40'
								: 'border-amber-200 bg-amber-50/35'}"
						>
							<div class="min-w-0 flex-1 space-y-1">
								<div class="flex flex-wrap items-center gap-2 text-[11px]">
									<span
										class="rounded bg-white px-1.5 py-0.5 font-mono font-bold text-slate-800 ring-1 ring-slate-200 ring-inset"
									>
										#{item.cueIndex}
									</span>
									<span class="font-mono text-slate-500 tabular-nums">
										{formatShortTime(item.startMs)} → {formatShortTime(item.endMs)}
									</span>
									<span
										class="rounded px-1.5 py-0.5 font-semibold {item.severity === 'error'
											? 'bg-red-100 text-red-700'
											: 'bg-amber-100 text-amber-800'}"
									>
										{item.message}
									</span>
								</div>
								<p class="truncate text-xs text-slate-700" title={item.snippet}>
									{item.snippet || '(empty dialogue)'}
								</p>
							</div>

							<button
								type="button"
								onclick={() => void jumpToCueFromInspector(item.cueId, item.startMs)}
								class="shrink-0 cursor-pointer rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-[11px] font-semibold text-slate-700 transition hover:border-indigo-300 hover:bg-indigo-50 hover:text-indigo-700"
							>
								Jump to Cue
							</button>
						</div>
					{/each}
				{/if}
			</div>

			<!-- Modal Footer -->
			<div
				class="flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 bg-slate-50/60 px-5 py-3"
			>
				<button
					type="button"
					onclick={applyFilterFromInspector}
					class="cursor-pointer rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 transition hover:bg-slate-100"
				>
					Filter Editor List
				</button>
				<button
					type="button"
					onclick={() => (showIssueModal = false)}
					class="cursor-pointer rounded-lg bg-slate-900 px-4 py-1.5 text-xs font-semibold text-white transition hover:bg-slate-800"
				>
					Close
				</button>
			</div>
		</div>
	</div>
{/if}
