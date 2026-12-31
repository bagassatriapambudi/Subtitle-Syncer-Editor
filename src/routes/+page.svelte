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
	let pasteTextareaEl: HTMLTextAreaElement | undefined = $state();
	let moreMenuEl: HTMLDivElement | undefined = $state();

	// Subtitle & revision tracking state
	let sourceName = $state('');
	let sourceFormat = $state<SubtitleFormat>('srt');
	let cues = $state<SubtitleCue[]>([]);
	let undoStack = $state<SubtitleCue[][]>([]);
	let redoStack = $state<SubtitleCue[][]>([]);
	let undoRevStack: number[] = [];
	let redoRevStack: number[] = [];
	let nextRevId = 1;
	let currentRevId = $state(0);
	let savedRevId = $state(0);
	let hasExportedOnce = $state(false);
	let editSnapshot: SubtitleCue[] | null = null;
	let editingCueId = $state<string | null>(null);
	let lastTimecodeError = false;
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
	let autoScroll = $state(true);
	let lastAutoScrolledCueId = '';

	let waveformPeaks = $state<Float32Array | null>(null);
	let waveformLoading = $state(false);
	let waveformError = $state<string | null>(null);
	let largeFileNotice = $state<{ sizeLabel: string; canForce: boolean } | null>(null);
	let waveformSeq = 0;

	// Workspace UI state (tools drawer starts collapsed for a cleaner editing view)
	let isDragging = $state(false);
	let dragDepth = 0;
	let activeToolTab = $state<ToolTab>('shift');
	let showToolsPanel = $state(false);
	let showMoreMenu = $state(false);
	let showExportModal = $state(false);
	let showExportAdvanced = $state(false);
	let showQaThresholds = $state(false);
	let showShortcuts = $state(false);
	let hideVideoFrame = $state(false);
	let filterMode = $state<FilterMode>('all');
	let searchQuery = $state('');
	let visibleLimit = $state(RENDER_STEP);
	let statusMessage = $state<string | null>(null);
	let errorMessage = $state<string | null>(null);
	let exportCopied = $state(false);
	let toastTimer: ReturnType<typeof setTimeout> | null = null;
	let copyTimer: ReturnType<typeof setTimeout> | null = null;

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

	// Modals
	let showLeaveModal = $state(false);
	let showClearModal = $state(false);
	let showPasteModal = $state(false);
	let pasteText = $state('');
	let pasteFilename = $state('pasted-subtitle.srt');
	let pasteError = $state<string | null>(null);
	let pendingTarget = $state<URL | null>(null);
	let bypassLeaveGuard = false;

	// Issue inspector modal (close-up view)
	let showIssueModal = $state(false);
	let issueModalTab = $state<IssueInspectorTab>('error');

	let isDirty = $derived(cues.length > 0 && currentRevId !== savedRevId);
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

	let modalHasOverlap = $derived(issueDetails.some((item) => item.kind === 'overlap'));
	let modalHasShort = $derived(issueDetails.some((item) => item.kind === 'too-short'));
	let modalHasLineIssue = $derived(
		issueDetails.some((item) => item.kind === 'long-line' || item.kind === 'too-many-lines')
	);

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

	let cueIndexMap = $derived(new Map(cues.map((cue, i) => [cue.id, i + 1])));
	let displayedCues = $derived(filteredCues.slice(0, visibleLimit));

	interface DisplayedCueRow {
		cue: SubtitleCue;
		posNum: number;
		canMergeNext: boolean;
		isSelected: boolean;
		isPlayingCue: boolean;
		cueIssues: ReturnType<typeof getCueIssues>;
		hasError: boolean;
		cps: number;
		maxLineLength: number;
	}

	let displayedCueRows = $derived.by<DisplayedCueRow[]>(() =>
		displayedCues.map((cue) => {
			const posNum = cueIndexMap.get(cue.id) ?? 0;
			const cueIssues = getCueIssues(cue.id);
			const stats = statsMap.get(cue.id);
			return {
				cue,
				posNum,
				canMergeNext: posNum > 0 && posNum < cues.length,
				isSelected: selectedCueId === cue.id,
				isPlayingCue:
					Boolean(mediaUrl) && cue.startMs <= currentTimeMs && currentTimeMs <= cue.endMs,
				cueIssues,
				hasError: cueIssues.some((i) => i.severity === 'error'),
				cps: stats?.cps ?? 0,
				maxLineLength: stats?.maxLineLength ?? 0
			};
		})
	);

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

	let playingCueId = $derived.by(() => {
		if (cues.length === 0 || !mediaUrl) return null;
		return cues.find((c) => c.startMs <= currentTimeMs && currentTimeMs <= c.endMs)?.id ?? null;
	});

	let isShiftValid = $derived(Number.isFinite(shiftMsInput) && Math.round(shiftMsInput) !== 0);
	let shiftDirectionHint = $derived.by(() => {
		if (!isShiftValid)
			return 'Enter a non-zero millisecond value (negative = earlier, positive = later).';
		const rounded = Math.round(shiftMsInput);
		return rounded > 0
			? `All ${cues.length} cues will move +${rounded} ms later.`
			: `All ${cues.length} cues will move ${rounded} ms earlier.`;
	});

	let activeFpsPreset = $derived(
		FPS_PRESETS.find((p) => p.id === selectedFpsPreset) ?? FPS_PRESETS[0]
	);
	let activeFpsFactor = $derived(activeFpsPreset.srcFps / activeFpsPreset.dstFps);

	let driftCueA = $derived(cues.find((c) => c.id === driftCueAId) ?? null);
	let driftCueB = $derived(cues.find((c) => c.id === driftCueBId) ?? null);

	let driftPreview = $derived.by(() => {
		if (cues.length < 2) return null;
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

	let canApplyDrift = $derived(Boolean(driftPreview && !('error' in driftPreview)));

	let resolvedExportName = $derived(
		ensureExtension(
			exportBaseName.trim() || `${stripExtension(sourceName || 'subtitles') || 'subtitles'}-synced`,
			exportFormat
		)
	);

	let exportEncodingSummary = $derived(
		`${exportCrlf ? 'CRLF' : 'LF'} · ${exportBom ? 'UTF-8 BOM' : 'UTF-8'}`
	);

	let hasActiveFilter = $derived(filterMode !== 'all' || searchQuery.trim().length > 0);
	let hasFilterOptions = $derived(
		cuesWithErrorsCount > 0 || showReadabilityWarnings || filterMode !== 'all'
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

	// Optional auto-scroll to keep the currently playing cue visible
	$effect(() => {
		const activeId = playingCueId;
		if (!autoScroll || !isPlaying || !activeId || editingCueId) return;
		if (activeId === lastAutoScrolledCueId) return;
		lastAutoScrolledCueId = activeId;

		const filteredPos = filteredCues.findIndex((c) => c.id === activeId);
		if (filteredPos === -1) return;
		if (filteredPos >= visibleLimit) {
			visibleLimit = filteredPos + 20;
		}
		requestAnimationFrame(() => {
			document.getElementById(`cue-card-${activeId}`)?.scrollIntoView({
				behavior: 'smooth',
				block: 'nearest'
			});
		});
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
		if (toastTimer) clearTimeout(toastTimer);
		if (copyTimer) clearTimeout(copyTimer);
		waveformSeq++;
		revokeMedia();
	});

	beforeNavigate(({ to, willUnload, cancel }) => {
		if (bypassLeaveGuard || !isDirty) return;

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

	function showToast(msg: string) {
		statusMessage = msg;
		if (toastTimer) clearTimeout(toastTimer);
		toastTimer = setTimeout(() => {
			statusMessage = null;
			toastTimer = null;
		}, 3500);
	}

	function dismissToast() {
		statusMessage = null;
		if (toastTimer) {
			clearTimeout(toastTimer);
			toastTimer = null;
		}
	}

	function revokeMedia() {
		if (mediaUrl) {
			URL.revokeObjectURL(mediaUrl);
			mediaUrl = null;
		}
	}

	function resetHistory() {
		undoStack = [];
		redoStack = [];
		undoRevStack = [];
		redoRevStack = [];
		nextRevId = 1;
		currentRevId = 0;
		savedRevId = 0;
		hasExportedOnce = false;
	}

	function pushHistory(snapshot: SubtitleCue[]) {
		const trimmedUndo = undoStack.length >= MAX_HISTORY ? undoStack.slice(1) : undoStack;
		const trimmedRevs = undoRevStack.length >= MAX_HISTORY ? undoRevStack.slice(1) : undoRevStack;
		undoStack = [...trimmedUndo, snapshot];
		undoRevStack = [...trimmedRevs, currentRevId];
		redoStack = [];
		redoRevStack = [];
		currentRevId = nextRevId++;
	}

	function commitCues(next: SubtitleCue[], message?: string) {
		pushHistory(cloneCues(cues));
		cues = next;
		if (message) showToast(message);
		errorMessage = null;
	}

	function undo() {
		if (undoStack.length === 0) return;
		const prev = undoStack[undoStack.length - 1];
		const prevRev = undoRevStack[undoRevStack.length - 1];
		undoStack = undoStack.slice(0, -1);
		undoRevStack = undoRevStack.slice(0, -1);
		redoStack = [...redoStack, cloneCues(cues)];
		redoRevStack = [...redoRevStack, currentRevId];
		cues = prev;
		currentRevId = prevRev;
		showToast('Undid last change.');
		errorMessage = null;
	}

	function redo() {
		if (redoStack.length === 0) return;
		const next = redoStack[redoStack.length - 1];
		const nextRev = redoRevStack[redoRevStack.length - 1];
		redoStack = redoStack.slice(0, -1);
		redoRevStack = redoRevStack.slice(0, -1);
		undoStack = [...undoStack, cloneCues(cues)];
		undoRevStack = [...undoRevStack, currentRevId];
		cues = next;
		currentRevId = nextRev;
		showToast('Redid change.');
		errorMessage = null;
	}

	function selectToolTab(tab: ToolTab) {
		if (showToolsPanel && activeToolTab === tab) {
			showToolsPanel = false;
		} else {
			activeToolTab = tab;
			showToolsPanel = true;
		}
	}

	function openExportModal() {
		showMoreMenu = false;
		showExportModal = true;
	}

	function handleWindowClick(e: MouseEvent) {
		if (showMoreMenu && moreMenuEl && !moreMenuEl.contains(e.target as Node)) {
			showMoreMenu = false;
		}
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

	function loadParsedText(text: string, filename: string): boolean {
		const parsed = parseSubtitle(text, filename);
		if (parsed.cues.length === 0) {
			errorMessage = 'No valid subtitle cues found in this file.';
			return false;
		}

		sourceName = filename;
		sourceFormat = parsed.format;
		exportFormat = parsed.format;
		exportBaseName = `${stripExtension(filename)}-synced`;
		exportCrlf = parsed.format === 'srt';
		cues = parsed.cues;
		selectedCueId = parsed.cues[0]?.id ?? null;
		resetHistory();
		visibleLimit = RENDER_STEP;
		filterMode = 'all';
		searchQuery = '';
		errorMessage = null;
		lastAutoScrolledCueId = '';
		showToolsPanel = false;
		showMoreMenu = false;
		initDriftDefaults(parsed.cues, parsed.format);

		const skippedNote =
			parsed.skippedBlocks > 0 ? ` (${parsed.skippedBlocks} invalid block(s) skipped)` : '';
		showToast(`Loaded ${parsed.cues.length} cues as ${parsed.format.toUpperCase()}${skippedNote}.`);
		return true;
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

	async function openPasteModal() {
		pasteError = null;
		showPasteModal = true;
		await tick();
		pasteTextareaEl?.focus();
	}

	function handlePasteSubmit() {
		const trimmed = pasteText.trim();
		if (!trimmed) {
			pasteError = 'Paste .srt or .vtt subtitle text first.';
			return;
		}
		const name = pasteFilename.trim() || 'pasted-subtitle.srt';
		const parsed = parseSubtitle(trimmed, name);
		if (parsed.cues.length === 0) {
			pasteError = 'No valid subtitle cues found. Check that timestamps follow SRT or VTT format.';
			return;
		}
		loadParsedText(trimmed, name);
		showPasteModal = false;
		pasteText = '';
		pasteError = null;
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

	function handleForceDecode() {
		if (mediaFile) void decodeWaveformForFile(mediaFile);
	}

	function handleMediaFiles(fileList: FileList | null) {
		if (!fileList || fileList.length === 0) return;
		const file = fileList[0];
		waveformSeq++;
		revokeMedia();
		mediaError = false;
		isPlaying = false;
		hideVideoFrame = false;
		currentTimeMs = 0;
		mediaDurationMs = 0;
		waveformPeaks = null;
		waveformError = null;
		waveformLoading = false;
		largeFileNotice = null;
		lastAutoScrolledCueId = '';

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

		showToast(`Attached media: ${file.name}`);
	}

	function togglePlayPause() {
		if (!mediaEl) return;
		if (mediaEl.paused) {
			void mediaEl.play();
		} else {
			mediaEl.pause();
		}
	}

	function clearMedia() {
		waveformSeq++;
		revokeMedia();
		mediaFile = null;
		mediaError = false;
		isPlaying = false;
		hideVideoFrame = false;
		mediaDurationMs = 0;
		currentTimeMs = 0;
		waveformPeaks = null;
		waveformLoading = false;
		waveformError = null;
		largeFileNotice = null;
		lastAutoScrolledCueId = '';
	}

	function requestClearWorkspace() {
		showMoreMenu = false;
		if (isDirty) {
			showClearModal = true;
			return;
		}
		clearWorkspace(true);
	}

	function clearWorkspace(notify = false) {
		showClearModal = false;
		clearMedia();
		sourceName = '';
		cues = [];
		selectedCueId = null;
		editingCueId = null;
		editSnapshot = null;
		resetHistory();
		errorMessage = null;
		searchQuery = '';
		findQuery = '';
		replaceQuery = '';
		filterMode = 'all';
		showIssueModal = false;
		showExportModal = false;
		showMoreMenu = false;
		showShortcuts = false;
		showToolsPanel = false;
		showExportAdvanced = false;
		showQaThresholds = false;
		isDragging = false;
		dragDepth = 0;
		if (notify) {
			showToast('Workspace cleared.');
		} else {
			dismissToast();
		}
	}

	function hasFilesInDrag(e: DragEvent): boolean {
		return Boolean(e.dataTransfer?.types && Array.from(e.dataTransfer.types).includes('Files'));
	}

	function handleWindowDragEnter(e: DragEvent) {
		if (!hasFilesInDrag(e)) return;
		e.preventDefault();
		dragDepth++;
		isDragging = true;
	}

	function handleWindowDragOver(e: DragEvent) {
		if (!hasFilesInDrag(e)) return;
		e.preventDefault();
	}

	function handleWindowDragLeave(e: DragEvent) {
		if (!hasFilesInDrag(e)) return;
		dragDepth = Math.max(0, dragDepth - 1);
		if (dragDepth === 0) isDragging = false;
	}

	async function handleWindowDrop(e: DragEvent) {
		if (!hasFilesInDrag(e)) return;
		e.preventDefault();
		dragDepth = 0;
		isDragging = false;
		const files = e.dataTransfer?.files;
		if (!files || files.length === 0) return;

		const file = files[0];
		const isSubtitle =
			/\.(srt|vtt|txt)$/i.test(file.name) ||
			file.type === 'text/vtt' ||
			file.type === 'text/plain';
		const isMedia =
			file.type.startsWith('video/') ||
			file.type.startsWith('audio/') ||
			/\.(mp4|webm|mkv|mov|mp3|wav|m4a|ogg|flac)$/i.test(file.name);

		if (isSubtitle) {
			await handleSubtitleFiles(files);
		} else if (isMedia) {
			handleMediaFiles(files);
		} else {
			errorMessage = `Unsupported file format: ${file.name}. Drop .srt, .vtt, video, or audio.`;
		}
	}

	function seekToCue(ms: number) {
		const clamped = Math.max(0, ms);
		currentTimeMs = clamped;
		lastAutoScrolledCueId = '';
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

	async function jumpToCueCard(cueId: string, seekMs?: number) {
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
		if (mediaUrl && seekMs !== undefined) {
			seekToCue(seekMs);
		}
		document.getElementById(`cue-card-${cueId}`)?.scrollIntoView({
			behavior: 'smooth',
			block: 'center'
		});
	}

	function jumpToNextIssue() {
		const issueCueIds = cues.filter((c) => getCueIssues(c.id).length > 0).map((c) => c.id);
		if (issueCueIds.length === 0) {
			showToast('No issues found with current checks.');
			return;
		}
		const currentPos = selectedCueId ? issueCueIds.indexOf(selectedCueId) : -1;
		const nextId = issueCueIds[(currentPos + 1) % issueCueIds.length];
		const nextCue = cues.find((c) => c.id === nextId);
		void jumpToCueCard(nextId, nextCue?.startMs);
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
		await jumpToCueCard(cueId, startMs);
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

	function useSelectedCueForDrift(point: 'A' | 'B') {
		if (!selectedCueId) return;
		const cue = cues.find((c) => c.id === selectedCueId);
		if (!cue) return;
		if (point === 'A') {
			driftCueAId = cue.id;
			driftTargetAInput = formatTimecode(cue.startMs, sourceFormat);
		} else {
			driftCueBId = cue.id;
			driftTargetBInput = formatTimecode(cue.startMs, sourceFormat);
		}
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
		if (!findQuery || findPreview.error || findPreview.matchCount === 0) return;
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
			showToast('No text changes to apply.');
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
			showToast('No overlaps found.');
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
			showToast(`All cues already fit within ${thresholds.maxCharsPerLine} CPL / 2 lines.`);
			return;
		}
		commitCues(result.cues, `Balanced line breaks in ${result.changedCount} cue(s).`);
	}

	function handleExtendShortCues() {
		const result = extendShortCues(cues, thresholds.minDurationMs, 50);
		if (result.changedCount === 0) {
			showToast(`No short cues could be safely extended to ${thresholds.minDurationMs} ms.`);
			return;
		}
		commitCues(result.cues, `Extended duration on ${result.changedCount} short cue(s).`);
	}

	function handleStripTags() {
		const result = stripAllTags(cues);
		if (result.changedCount === 0) {
			showToast('No formatting tags found.');
			return;
		}
		commitCues(result.cues, `Stripped formatting tags from ${result.changedCount} cue(s).`);
	}

	function resetThresholds() {
		thresholds = { ...DEFAULT_THRESHOLDS };
		showToast('Reset QA thresholds to defaults.');
	}

	function beginCueEdit(cueId: string) {
		selectedCueId = cueId;
		editingCueId = cueId;
		if (!editSnapshot) {
			editSnapshot = cloneCues(cues);
		}
	}

	function cancelCueEdit(
		cueId: string,
		field: 'start' | 'end' | 'text',
		el: HTMLInputElement | HTMLTextAreaElement
	) {
		const current = cues.find((c) => c.id === cueId);
		if (current) {
			el.value =
				field === 'text'
					? current.text
					: formatTimecode(field === 'start' ? current.startMs : current.endMs, sourceFormat);
		}
		editSnapshot = null;
		editingCueId = null;
		el.blur();
	}

	function finishCueEdit(
		cueId: string,
		field: 'start' | 'end' | 'text',
		rawVal: string,
		el?: HTMLInputElement | HTMLTextAreaElement
	) {
		const before = editSnapshot;
		editSnapshot = null;
		editingCueId = null;
		lastTimecodeError = false;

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
			lastTimecodeError = true;
			errorMessage =
				'Invalid timecode format. Use HH:MM:SS,mmm or MM:SS.mmm. Reverted to previous value.';
			if (el) {
				const fallbackMs = cues[idx][field === 'start' ? 'startMs' : 'endMs'];
				el.value = formatTimecode(fallbackMs, sourceFormat);
			}
			return;
		}

		const prevMs =
			before?.[idx]?.[field === 'start' ? 'startMs' : 'endMs'] ??
			cues[idx][field === 'start' ? 'startMs' : 'endMs'];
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
		commitCues(next, 'Inserted new cue below.');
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
		commitCues(next, 'Deleted cue (Undo available).');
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

		savedRevId = currentRevId;
		hasExportedOnce = true;
		showExportModal = false;
		showToast(`Exported ${cues.length} cues as ${resolvedExportName}.`);
	}

	async function handleCopyExport() {
		if (cues.length === 0) return;
		try {
			await navigator.clipboard.writeText(buildExportContent());
			exportCopied = true;
			if (copyTimer) clearTimeout(copyTimer);
			copyTimer = setTimeout(() => {
				exportCopied = false;
				copyTimer = null;
			}, 2000);
			showToast(`Copied ${exportFormat.toUpperCase()} output (${cues.length} cues) to clipboard.`);
		} catch {
			errorMessage = 'Clipboard access denied by browser. Use Download instead.';
		}
	}

	function handleWindowKeydown(e: KeyboardEvent) {
		if (showPasteModal) {
			if (e.key === 'Escape') showPasteModal = false;
			return;
		}

		if (showExportModal) {
			if (e.key === 'Escape') showExportModal = false;
			return;
		}

		if (showClearModal) {
			if (e.key === 'Escape') showClearModal = false;
			return;
		}

		if (showIssueModal) {
			if (e.key === 'Escape') showIssueModal = false;
			return;
		}

		if (showLeaveModal && e.key === 'Escape') {
			cancelLeave();
			return;
		}

		if (showMoreMenu && e.key === 'Escape') {
			showMoreMenu = false;
			return;
		}

		if (showShortcuts && e.key === 'Escape') {
			showShortcuts = false;
			return;
		}

		const target = e.target as HTMLElement | null;
		const tag = target?.tagName?.toLowerCase();

		// Ctrl/Cmd+S exports immediately (committing active cue edit first)
		if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
			if (cues.length === 0) return;
			e.preventDefault();
			if (
				target &&
				(tag === 'input' || tag === 'textarea') &&
				target.closest('[data-cue-editor]')
			) {
				target.blur();
				if (lastTimecodeError) return;
			}
			handleExport();
			return;
		}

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
			togglePlayPause();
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

<svelte:window
	onclick={handleWindowClick}
	onkeydown={handleWindowKeydown}
	ondragenter={handleWindowDragEnter}
	ondragover={handleWindowDragOver}
	ondragleave={handleWindowDragLeave}
	ondrop={(e: DragEvent) => void handleWindowDrop(e)}
/>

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

<!-- Full-window drop overlay -->
{#if isDragging}
	<div
		class="pointer-events-none fixed inset-0 z-40 flex items-center justify-center bg-indigo-950/30 p-6 backdrop-blur-[2px]"
	>
		<div
			class="flex flex-col items-center rounded-3xl border-2 border-dashed border-indigo-400 bg-white/95 px-12 py-10 text-center shadow-2xl"
		>
			<div
				class="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-indigo-100 text-indigo-600"
			>
				<svg
					xmlns="http://www.w3.org/2000/svg"
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					stroke-width="2"
					stroke-linecap="round"
					stroke-linejoin="round"
					class="h-6 w-6"
					aria-hidden="true"
				>
					<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
					<polyline points="17 8 12 3 7 8" />
					<line x1="12" x2="12" y1="3" y2="15" />
				</svg>
			</div>
			<p class="text-base font-bold text-slate-900">
				{cues.length === 0 ? 'Drop subtitle or media file' : 'Drop to load or attach'}
			</p>
			<p class="mt-1 text-xs text-slate-500">
				<code>.srt</code> / <code>.vtt</code>
				{cues.length === 0 ? 'opens editor' : 'replaces subtitle'} · video / audio attaches preview
			</p>
		</div>
	</div>
{/if}

<div
	class="mx-auto w-full px-4 sm:px-6 {cues.length === 0
		? 'max-w-6xl py-8'
		: 'max-w-6xl py-3 sm:py-4'}"
>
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
			class="mb-3 flex items-start justify-between gap-3 rounded-xl border border-red-200 bg-red-50 px-4 py-2.5 text-xs text-red-800 shadow-xs sm:text-sm"
		>
			<span>{errorMessage}</span>
			<button
				type="button"
				onclick={() => (errorMessage = null)}
				class="shrink-0 cursor-pointer text-xs font-semibold text-red-600 hover:text-red-900"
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
			<p class="text-base font-semibold text-slate-800">Drop an .srt or .vtt file anywhere here</p>
			<p class="mt-1.5 text-xs text-slate-500">
				UTF-8 / BOM supported · Integer millisecond timing · Optional video/audio waveform preview
			</p>
		</button>

		{#if mediaFile}
			<div
				class="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-indigo-200 bg-indigo-50 px-4 py-2.5 text-xs text-indigo-900"
			>
				<span class="truncate">
					Media ready: <strong>{mediaFile.name}</strong> — now drop or open your
					<code>.srt</code>/<code>.vtt</code> file to start syncing.
				</span>
				<button
					type="button"
					onclick={clearMedia}
					class="shrink-0 cursor-pointer font-semibold text-indigo-700 hover:text-red-600"
				>
					Remove
				</button>
			</div>
		{/if}

		<div class="mt-4 flex flex-wrap items-center justify-center gap-2">
			<button
				type="button"
				onclick={() => void openPasteModal()}
				class="cursor-pointer rounded-lg border border-indigo-200 bg-indigo-50 px-4 py-2 text-xs font-semibold text-indigo-700 shadow-sm transition hover:bg-indigo-100"
			>
				Paste Subtitle Text
			</button>
			<button
				type="button"
				onclick={() => mediaInputEl?.click()}
				class="cursor-pointer rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-700 shadow-sm transition hover:bg-slate-50"
			>
				{mediaFile ? 'Change Video/Audio' : 'Attach Video/Audio First'}
			</button>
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
		<div class="space-y-3">
			<!-- Sticky Slim Header -->
			<div
				class="sticky top-2 z-30 rounded-2xl border border-slate-200 bg-white/95 shadow-xs backdrop-blur-sm"
			>
				<div class="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2">
					<!-- File Info & Status -->
					<div class="flex min-w-0 flex-wrap items-center gap-1.5 sm:gap-2">
						<span
							class="shrink-0 rounded-md bg-indigo-50 px-1.5 py-0.5 text-[10px] font-bold text-indigo-700 uppercase ring-1 ring-indigo-600/20 ring-inset"
						>
							{sourceFormat}
						</span>
						<p
							class="max-w-36 truncate text-xs font-bold text-slate-900 sm:max-w-60 sm:text-sm"
							title={sourceName}
						>
							{sourceName}
						</p>

						{#if isDirty}
							<span
								title="Unexported edits"
								class="inline-flex shrink-0 items-center gap-1 rounded-full bg-amber-50 px-2 py-0.5 text-[10px] font-semibold text-amber-800 ring-1 ring-amber-600/20 ring-inset"
							>
								<span class="h-1.5 w-1.5 rounded-full bg-amber-500" aria-hidden="true"></span>
								Unsaved
							</span>
						{:else if hasExportedOnce}
							<span
								class="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-[10px] font-semibold text-emerald-700 ring-1 ring-emerald-600/20 ring-inset"
							>
								<span class="h-1.5 w-1.5 rounded-full bg-emerald-500" aria-hidden="true"></span>
								Saved
							</span>
						{/if}

						<span
							title="Total cues · timeline span · average {projectSummary.avgCps.toFixed(1)} CPS"
							class="hidden text-[11px] text-slate-400 tabular-nums md:inline"
						>
							{cues.length} cues · {formatShortTime(projectSummary.spanMs)}
						</span>

						{#if totalErrors > 0}
							<button
								type="button"
								onclick={() => openIssueInspector('error')}
								title="Inspect errors"
								class="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-full bg-red-50 px-2 py-0.5 text-[11px] font-semibold text-red-700 ring-1 ring-red-600/20 transition ring-inset hover:bg-red-100"
							>
								{totalErrors} error{totalErrors === 1 ? '' : 's'}
							</button>
						{/if}

						{#if showReadabilityWarnings && totalWarnings > 0}
							<button
								type="button"
								onclick={() => openIssueInspector('warning')}
								title="Inspect readability warnings"
								class="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-full bg-amber-50 px-2 py-0.5 text-[11px] font-semibold text-amber-800 ring-1 ring-amber-600/20 transition ring-inset hover:bg-amber-100"
							>
								{totalWarnings} warn
							</button>
						{/if}
					</div>

					<!-- Primary Actions -->
					<div class="flex items-center gap-1.5">
						<div class="inline-flex items-center rounded-xl border border-slate-200 bg-slate-50 p-0.5">
							<button
								type="button"
								disabled={undoStack.length === 0}
								onclick={undo}
								title="Undo (Ctrl+Z) · {undoStack.length}"
								aria-label="Undo ({undoStack.length})"
								class="cursor-pointer rounded-lg px-2 py-1 text-xs font-semibold text-slate-700 transition hover:bg-white hover:shadow-xs disabled:cursor-not-allowed disabled:opacity-35"
							>
								↩
							</button>
							<span class="h-3.5 w-px bg-slate-200" aria-hidden="true"></span>
							<button
								type="button"
								disabled={redoStack.length === 0}
								onclick={redo}
								title="Redo (Ctrl+Y) · {redoStack.length}"
								aria-label="Redo ({redoStack.length})"
								class="cursor-pointer rounded-lg px-2 py-1 text-xs font-semibold text-slate-700 transition hover:bg-white hover:shadow-xs disabled:cursor-not-allowed disabled:opacity-35"
							>
								↪
							</button>
						</div>

						<button
							type="button"
							onclick={() => mediaInputEl?.click()}
							title={mediaFile ? `Change attached media (${mediaFile.name})` : 'Attach video or audio preview'}
							class="inline-flex cursor-pointer items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-xs font-semibold transition {mediaFile
								? 'border-indigo-200 bg-indigo-50 text-indigo-700 hover:bg-indigo-100'
								: 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'}"
						>
							<svg
								xmlns="http://www.w3.org/2000/svg"
								viewBox="0 0 24 24"
								fill="none"
								stroke="currentColor"
								stroke-width="2"
								stroke-linecap="round"
								stroke-linejoin="round"
								class="h-3.5 w-3.5"
								aria-hidden="true"
							>
								<path d="m22 8-6 4 6 4V8Z" />
								<rect width="14" height="12" x="2" y="6" rx="2" />
							</svg>
							<span class="hidden sm:inline">{mediaFile ? 'Change Media' : 'Add Media'}</span>
						</button>

						<button
							type="button"
							onclick={openExportModal}
							title="Export or copy subtitle (Ctrl+S downloads directly)"
							class="inline-flex cursor-pointer items-center gap-1.5 rounded-xl bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white shadow-xs transition hover:bg-emerald-700"
						>
							<svg
								xmlns="http://www.w3.org/2000/svg"
								viewBox="0 0 24 24"
								fill="none"
								stroke="currentColor"
								stroke-width="2"
								stroke-linecap="round"
								stroke-linejoin="round"
								class="h-3.5 w-3.5"
								aria-hidden="true"
							>
								<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
								<polyline points="7 10 12 15 17 10" />
								<line x1="12" x2="12" y1="15" y2="3" />
							</svg>
							<span>Export</span>
						</button>

						<div class="relative" bind:this={moreMenuEl}>
							<button
								type="button"
								aria-haspopup="menu"
								aria-expanded={showMoreMenu}
								aria-label="More options"
								title="More options"
								onclick={() => (showMoreMenu = !showMoreMenu)}
								class="flex h-7 w-7 cursor-pointer items-center justify-center rounded-xl border text-sm font-bold leading-none transition {showMoreMenu
									? 'border-slate-900 bg-slate-900 text-white'
									: 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'}"
							>
								⋯
							</button>

							{#if showMoreMenu}
								<div
									role="menu"
									class="absolute right-0 mt-1.5 w-56 overflow-hidden rounded-xl border border-slate-200 bg-white p-1 shadow-lg ring-1 ring-slate-900/5"
								>
									<button
										type="button"
										role="menuitem"
										onclick={() => {
											showMoreMenu = false;
											subInputEl?.click();
										}}
										class="flex w-full cursor-pointer items-center justify-between rounded-lg px-3 py-2 text-left text-xs font-medium text-slate-700 hover:bg-slate-100"
									>
										<span>Open subtitle file...</span>
									</button>
									<button
										type="button"
										role="menuitem"
										onclick={() => setReadabilityWarnings(!showReadabilityWarnings)}
										class="flex w-full cursor-pointer items-center justify-between rounded-lg px-3 py-2 text-left text-xs font-medium text-slate-700 hover:bg-slate-100"
									>
										<span>Readability warnings</span>
										<span
											class="rounded px-1.5 py-0.5 text-[10px] font-semibold {showReadabilityWarnings
												? 'bg-indigo-100 text-indigo-700'
												: 'bg-slate-100 text-slate-500'}"
										>
											{showReadabilityWarnings ? 'On' : 'Off'}
										</span>
									</button>
									<button
										type="button"
										role="menuitem"
										onclick={() => {
											showShortcuts = !showShortcuts;
											showMoreMenu = false;
										}}
										class="flex w-full cursor-pointer items-center justify-between rounded-lg px-3 py-2 text-left text-xs font-medium text-slate-700 hover:bg-slate-100"
									>
										<span>Keyboard shortcuts</span>
										<span class="font-mono text-[10px] text-slate-400">Ctrl+S</span>
									</button>
									<div class="my-1 h-px bg-slate-100"></div>
									<button
										type="button"
										role="menuitem"
										onclick={requestClearWorkspace}
										class="flex w-full cursor-pointer items-center rounded-lg px-3 py-2 text-left text-xs font-medium text-red-600 hover:bg-red-50"
									>
										Clear workspace
									</button>
								</div>
							{/if}
						</div>
					</div>
				</div>

				{#if showShortcuts}
					<div
						class="flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 bg-indigo-50/40 px-3.5 py-2 text-[11px] text-slate-600"
					>
						<div class="flex flex-wrap items-center gap-x-4 gap-y-1">
							<span>
								<kbd class="rounded border border-slate-200 bg-white px-1.5 py-0.5 font-mono text-[10px] font-semibold">Ctrl+Z/Y</kbd>
								Undo/Redo
							</span>
							<span>
								<kbd class="rounded border border-slate-200 bg-white px-1.5 py-0.5 font-mono text-[10px] font-semibold">Ctrl+S</kbd>
								Download
							</span>
							<span>
								<kbd class="rounded border border-slate-200 bg-white px-1.5 py-0.5 font-mono text-[10px] font-semibold">Esc</kbd>
								Cancel edit
							</span>
							{#if mediaUrl}
								<span>
									<kbd class="rounded border border-slate-200 bg-white px-1.5 py-0.5 font-mono text-[10px] font-semibold">Space</kbd>
									Play/Pause
								</span>
								<span>
									<kbd class="rounded border border-slate-200 bg-white px-1.5 py-0.5 font-mono text-[10px] font-semibold">Shift/Alt+←/→</kbd>
									±0.5s / ±2s
								</span>
								<span>
									<kbd class="rounded border border-slate-200 bg-white px-1.5 py-0.5 font-mono text-[10px] font-semibold">[</kbd>
									/
									<kbd class="rounded border border-slate-200 bg-white px-1.5 py-0.5 font-mono text-[10px] font-semibold">]</kbd>
									Set In/Out
								</span>
							{/if}
						</div>
						<button
							type="button"
							onclick={() => (showShortcuts = false)}
							aria-label="Close shortcuts"
							class="cursor-pointer px-1 text-slate-400 hover:text-slate-700"
						>
							✕
						</button>
					</div>
				{/if}
			</div>

			<!-- Optional Media Preview + Waveform -->
			{#if mediaUrl}
				<section class="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xs">
					<div
						class="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 bg-slate-50/70 px-3.5 py-2"
					>
						<div class="flex flex-wrap items-center gap-2">
							<div class="inline-flex items-center rounded-lg border border-slate-200 bg-white p-0.5">
								<button
									type="button"
									disabled={mediaError}
									onclick={() => seekToCue(currentTimeMs - 2000)}
									title="Back 2s (Alt+←)"
									class="cursor-pointer rounded-md px-2 py-0.5 font-mono text-[11px] font-semibold text-slate-700 hover:bg-slate-100 disabled:opacity-40"
								>
									−2s
								</button>
								<button
									type="button"
									disabled={mediaError}
									onclick={togglePlayPause}
									title="Play / Pause (Space)"
									class="cursor-pointer rounded-md bg-indigo-600 px-2.5 py-0.5 text-[11px] font-semibold text-white hover:bg-indigo-700 disabled:opacity-40"
								>
									{isPlaying ? 'Pause' : 'Play'}
								</button>
								<button
									type="button"
									disabled={mediaError}
									onclick={() => seekToCue(currentTimeMs + 2000)}
									title="Forward 2s (Alt+→)"
									class="cursor-pointer rounded-md px-2 py-0.5 font-mono text-[11px] font-semibold text-slate-700 hover:bg-slate-100 disabled:opacity-40"
								>
									+2s
								</button>
							</div>

							<span class="font-mono text-[11px] font-semibold text-slate-700 tabular-nums">
								{formatShortTime(currentTimeMs)}
								{#if mediaDurationMs > 0}
									<span class="font-normal text-slate-400">
										/ {formatShortTime(mediaDurationMs)}
									</span>
								{/if}
							</span>

							{#if playingCueId}
								<button
									type="button"
									onclick={() => void jumpToCueCard(playingCueId)}
									title="Jump to active cue in editor"
									class="cursor-pointer rounded-md bg-indigo-50 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-indigo-700 hover:bg-indigo-100"
								>
									#{cueIndexMap.get(playingCueId) ?? ''}
								</button>
							{/if}
						</div>

						<div class="flex items-center gap-1.5">
							<button
								type="button"
								aria-pressed={autoScroll}
								onclick={() => (autoScroll = !autoScroll)}
								title="Auto-scroll cue list to follow playback"
								class="cursor-pointer rounded-lg border px-2 py-1 text-[11px] font-semibold transition {autoScroll
									? 'border-indigo-200 bg-indigo-50 text-indigo-700'
									: 'border-slate-200 bg-white text-slate-600 hover:bg-slate-100'}"
							>
								Follow
							</button>

							<label class="flex items-center">
								<span class="sr-only">Playback speed</span>
								<select
									bind:value={playbackRate}
									class="rounded-lg border border-slate-200 bg-white px-2 py-1 font-mono text-[11px] font-semibold text-slate-700"
								>
									{#each SPEED_OPTIONS as spd (spd)}
										<option value={spd}>{spd}×</option>
									{/each}
								</select>
							</label>

							{#if mediaKind === 'video' && !mediaError}
								<button
									type="button"
									onclick={() => (hideVideoFrame = !hideVideoFrame)}
									class="cursor-pointer rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] font-semibold text-slate-600 hover:bg-slate-100"
								>
									{hideVideoFrame ? 'Show Video' : 'Hide'}
								</button>
							{/if}

							<button
								type="button"
								onclick={clearMedia}
								title="Remove attached media"
								aria-label="Remove attached media"
								class="cursor-pointer rounded-lg px-2 py-1 text-xs font-semibold text-slate-400 hover:bg-red-50 hover:text-red-600"
							>
								✕
							</button>
						</div>
					</div>

					<div class="p-3 sm:p-3.5">
						{#if mediaError}
							<div class="rounded-xl bg-slate-50 px-4 py-6 text-center text-xs text-slate-500">
								Your browser cannot play this video/audio codec directly. Try MP4 (H.264/AAC) or
								WebM.
							</div>
						{:else if mediaKind === 'video'}
							<div
								class="relative overflow-hidden rounded-xl bg-slate-950 {hideVideoFrame
									? 'hidden'
									: 'block'}"
							>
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
									class="mx-auto max-h-60 w-full object-contain sm:max-h-64"
								></video>

								{#if activeCueText}
									<div class="pointer-events-none absolute inset-x-4 bottom-12 flex justify-center">
										<p
											class="max-w-xl rounded-lg bg-black/75 px-3.5 py-1.5 text-center text-sm leading-snug font-medium whitespace-pre-line text-white shadow-md backdrop-blur-[2px]"
										>
											{activeCueText}
										</p>
									</div>
								{/if}
							</div>

							{#if hideVideoFrame && activeCueText}
								<div class="rounded-xl bg-slate-900 px-3.5 py-2 text-center">
									<p class="text-sm leading-snug whitespace-pre-line text-white">{activeCueText}</p>
								</div>
							{/if}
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
								<div class="mt-2 rounded-xl bg-slate-900 px-3.5 py-2 text-center">
									<p class="text-sm whitespace-pre-line text-white">{activeCueText}</p>
								</div>
							{/if}
						{/if}

						<div class={hideVideoFrame && !activeCueText && mediaKind === 'video' ? '' : 'mt-2.5'}>
							<WaveformTimeline
								{cues}
								peaks={waveformPeaks}
								{waveformLoading}
								{waveformError}
								{largeFileNotice}
								{mediaDurationMs}
								{currentTimeMs}
								{selectedCueId}
								onForceDecode={mediaFile ? handleForceDecode : undefined}
								onSeek={seekToCue}
								onSelectCue={selectCueFromTimeline}
								onCueTimingCommit={handleWaveformCommit}
							/>
						</div>
					</div>
				</section>
			{/if}

			<!-- Unified Tools & Search Bar (drawer collapsed by default) -->
			<section class="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xs">
				<div class="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
					<!-- Tool Tabs (click active tab to collapse) -->
					<div class="flex flex-wrap items-center gap-1">
						<button
							type="button"
							aria-expanded={showToolsPanel && activeToolTab === 'shift'}
							onclick={() => selectToolTab('shift')}
							class="cursor-pointer rounded-lg px-2.5 py-1 text-xs font-semibold transition {activeToolTab ===
								'shift' && showToolsPanel
								? 'bg-indigo-600 text-white shadow-xs'
								: 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'}"
						>
							Shift
						</button>
						<button
							type="button"
							aria-expanded={showToolsPanel && activeToolTab === 'drift'}
							onclick={() => selectToolTab('drift')}
							class="cursor-pointer rounded-lg px-2.5 py-1 text-xs font-semibold transition {activeToolTab ===
								'drift' && showToolsPanel
								? 'bg-indigo-600 text-white shadow-xs'
								: 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'}"
						>
							Drift
						</button>
						<button
							type="button"
							aria-expanded={showToolsPanel && activeToolTab === 'fps'}
							onclick={() => selectToolTab('fps')}
							class="cursor-pointer rounded-lg px-2.5 py-1 text-xs font-semibold transition {activeToolTab ===
								'fps' && showToolsPanel
								? 'bg-indigo-600 text-white shadow-xs'
								: 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'}"
						>
							FPS
						</button>
						<button
							type="button"
							aria-expanded={showToolsPanel && activeToolTab === 'find'}
							onclick={() => selectToolTab('find')}
							class="inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-semibold transition {activeToolTab ===
								'find' && showToolsPanel
								? 'bg-indigo-600 text-white shadow-xs'
								: 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'}"
						>
							<span>Find</span>
							{#if findQuery}
								<span
									class="h-1.5 w-1.5 rounded-full {activeToolTab === 'find' && showToolsPanel
										? 'bg-white'
										: 'bg-indigo-600'}"
									aria-hidden="true"
								></span>
							{/if}
						</button>
						<button
							type="button"
							aria-expanded={showToolsPanel && activeToolTab === 'cleanup'}
							onclick={() => selectToolTab('cleanup')}
							class="inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-semibold transition {activeToolTab ===
								'cleanup' && showToolsPanel
								? 'bg-indigo-600 text-white shadow-xs'
								: 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'}"
						>
							<span>Fixes</span>
							{#if totalErrors > 0}
								<span
									class="h-1.5 w-1.5 rounded-full {activeToolTab === 'cleanup' && showToolsPanel
										? 'bg-red-200'
										: 'bg-red-500'}"
									aria-hidden="true"
								></span>
							{:else if showReadabilityWarnings && totalWarnings > 0}
								<span
									class="h-1.5 w-1.5 rounded-full {activeToolTab === 'cleanup' && showToolsPanel
										? 'bg-amber-200'
										: 'bg-amber-500'}"
									aria-hidden="true"
								></span>
							{/if}
						</button>
					</div>

					<!-- Compact Filter & Search -->
					<div class="flex flex-1 items-center justify-end gap-1.5 sm:flex-none">
						{#if hasFilterOptions}
							<select
								bind:value={filterMode}
								aria-label="Filter cues by status"
								class="rounded-lg border border-slate-200 bg-slate-50 px-2 py-1 text-xs font-medium text-slate-700 focus:border-indigo-500 focus:bg-white focus:outline-none"
							>
								<option value="all">All ({cues.length})</option>
								{#if showReadabilityWarnings}
									<option value="issues">Issues ({cuesWithIssuesCount})</option>
								{/if}
								{#if cuesWithErrorsCount > 0}
									<option value="errors">Errors ({cuesWithErrorsCount})</option>
								{/if}
								{#if showReadabilityWarnings}
									<option value="warnings">Warnings ({cuesWithWarningsCount})</option>
								{/if}
							</select>
						{/if}

						{#if cuesWithIssuesCount > 0}
							<button
								type="button"
								onclick={jumpToNextIssue}
								title="Jump to next cue with an error or warning"
								class="shrink-0 cursor-pointer rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs font-semibold text-indigo-700 transition hover:bg-indigo-50"
							>
								Next →
							</button>
						{/if}

						<div class="relative w-full max-w-52 sm:w-48">
							<svg
								xmlns="http://www.w3.org/2000/svg"
								viewBox="0 0 24 24"
								fill="none"
								stroke="currentColor"
								stroke-width="2"
								stroke-linecap="round"
								stroke-linejoin="round"
								class="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-slate-400"
								aria-hidden="true"
							>
								<circle cx="11" cy="11" r="8" />
								<path d="m21 21-4.3-4.3" />
							</svg>
							<input
								type="search"
								bind:value={searchQuery}
								placeholder="Search dialogue..."
								class="w-full rounded-lg border border-slate-200 bg-slate-50/70 py-1 pr-6 pl-8 text-xs text-slate-900 focus:border-indigo-500 focus:bg-white focus:outline-none"
							/>
							{#if searchQuery}
								<button
									type="button"
									onclick={() => (searchQuery = '')}
									aria-label="Clear search"
									class="absolute top-1/2 right-2 -translate-y-1/2 cursor-pointer text-[10px] font-bold text-slate-400 hover:text-slate-700"
								>
									✕
								</button>
							{/if}
						</div>
					</div>
				</div>

				<!-- Collapsible Tool Drawer -->
				{#if showToolsPanel}
					<div class="border-t border-slate-100 bg-slate-50/40 p-3.5 sm:p-4">
						<div class="mb-2.5 flex items-center justify-between gap-2">
							<p class="text-[11px] font-bold tracking-wide text-slate-500 uppercase">
								{#if activeToolTab === 'shift'}
									Global Time Shift
								{:else if activeToolTab === 'drift'}
									Two-Point Drift Sync
								{:else if activeToolTab === 'fps'}
									FPS Convert
								{:else if activeToolTab === 'find'}
									Find &amp; Replace
								{:else}
									Quick Fixes &amp; QA Rules
								{/if}
							</p>
							<button
								type="button"
								onclick={() => (showToolsPanel = false)}
								aria-label="Close tools panel"
								class="cursor-pointer rounded-md px-1.5 py-0.5 text-[11px] font-semibold text-slate-400 hover:bg-slate-200/60 hover:text-slate-700"
							>
								Hide ✕
							</button>
						</div>

						{#if activeToolTab === 'shift'}
							<div class="flex flex-wrap items-end gap-2">
								<div>
									<label for="shift-ms" class="mb-1 block text-[11px] font-medium text-slate-600">
										Offset (ms)
									</label>
									<input
										id="shift-ms"
										type="number"
										step="50"
										bind:value={shiftMsInput}
										onkeydown={(e) => {
											if (e.key === 'Enter' && isShiftValid) {
												applyGlobalShift(shiftMsInput);
											}
										}}
										class="w-36 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 font-mono text-xs text-slate-900 focus:border-indigo-500 focus:outline-none"
									/>
								</div>
								<button
									type="button"
									disabled={!isShiftValid}
									onclick={() => applyGlobalShift(shiftMsInput)}
									class="cursor-pointer rounded-xl bg-indigo-600 px-3.5 py-1.5 text-xs font-semibold text-white shadow-xs transition hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-40"
								>
									Apply Shift
								</button>
							</div>

							<p class="mt-1.5 text-[11px] text-slate-500">{shiftDirectionHint}</p>

							<div class="mt-3 flex flex-wrap items-center gap-1.5">
								<span class="mr-0.5 text-[10px] font-semibold tracking-wide text-slate-400 uppercase">
									Quick nudge:
								</span>
								{#each [-1000, -500, -100, 100, 500, 1000] as step (step)}
									<button
										type="button"
										onclick={() => applyGlobalShift(step)}
										class="cursor-pointer rounded-lg border px-2.5 py-1 font-mono text-[11px] font-medium transition {step <
										0
											? 'border-slate-200 bg-white text-slate-700 hover:bg-slate-100'
											: 'border-indigo-200 bg-indigo-50/70 text-indigo-700 hover:bg-indigo-100'}"
									>
										{step > 0 ? `+${step}` : step}ms
									</button>
								{/each}
							</div>
						{:else if activeToolTab === 'drift'}
							{#if cues.length < 2}
								<div class="rounded-xl bg-white px-4 py-6 text-center text-xs text-slate-500">
									Drift Sync needs at least <strong>2 cues</strong> to compute linear scaling.
								</div>
							{:else}
								<p class="mb-3 text-[11px] text-slate-500">
									Pick one early cue and one late cue, then enter where each actually starts.
								</p>
								<div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
									<div class="space-y-1.5 rounded-xl border border-slate-200/80 bg-white p-3">
										<div class="flex items-center justify-between gap-2">
											<label
												for="drift-a"
												class="flex items-center gap-1.5 text-[11px] font-semibold text-slate-700"
											>
												<span
													class="flex h-4 w-4 items-center justify-center rounded-full bg-indigo-600 text-[10px] font-bold text-white"
												>
													1
												</span>
												Point A (early cue)
											</label>
											<div class="flex items-center gap-1">
												{#if selectedCueId}
													<button
														type="button"
														onclick={() => useSelectedCueForDrift('A')}
														class="cursor-pointer text-[10px] font-semibold text-indigo-600 hover:underline"
													>
														Use selected
													</button>
												{/if}
												{#if mediaUrl && driftCueA}
													<button
														type="button"
														onclick={() => seekToCue(driftCueA.startMs)}
														class="cursor-pointer rounded bg-slate-50 px-1.5 py-0.5 text-[10px] font-semibold text-slate-600 ring-1 ring-slate-200 hover:bg-slate-100"
													>
														Seek
													</button>
												{/if}
											</div>
										</div>
										<select
											id="drift-a"
											bind:value={driftCueAId}
											class="w-full rounded-lg border border-slate-300 bg-white px-2 py-1 text-xs text-slate-900"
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
												placeholder="00:00:01,000"
												class="w-full rounded-lg border border-slate-300 bg-white px-2 py-1 font-mono text-xs text-slate-900"
											/>
											{#if mediaUrl}
												<button
													type="button"
													onclick={() =>
														(driftTargetAInput = formatTimecode(currentTimeMs, sourceFormat))}
													class="shrink-0 cursor-pointer rounded-lg bg-slate-200 px-2 py-1 text-[10px] font-semibold text-slate-700 hover:bg-slate-300"
												>
													Use Player
												</button>
											{/if}
										</div>
									</div>

									<div class="space-y-1.5 rounded-xl border border-slate-200/80 bg-white p-3">
										<div class="flex items-center justify-between gap-2">
											<label
												for="drift-b"
												class="flex items-center gap-1.5 text-[11px] font-semibold text-slate-700"
											>
												<span
													class="flex h-4 w-4 items-center justify-center rounded-full bg-indigo-600 text-[10px] font-bold text-white"
												>
													2
												</span>
												Point B (late cue)
											</label>
											<div class="flex items-center gap-1">
												{#if selectedCueId}
													<button
														type="button"
														onclick={() => useSelectedCueForDrift('B')}
														class="cursor-pointer text-[10px] font-semibold text-indigo-600 hover:underline"
													>
														Use selected
													</button>
												{/if}
												{#if mediaUrl && driftCueB}
													<button
														type="button"
														onclick={() => seekToCue(driftCueB.startMs)}
														class="cursor-pointer rounded bg-slate-50 px-1.5 py-0.5 text-[10px] font-semibold text-slate-600 ring-1 ring-slate-200 hover:bg-slate-100"
													>
														Seek
													</button>
												{/if}
											</div>
										</div>
										<select
											id="drift-b"
											bind:value={driftCueBId}
											class="w-full rounded-lg border border-slate-300 bg-white px-2 py-1 text-xs text-slate-900"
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
												placeholder="00:10:00,000"
												class="w-full rounded-lg border border-slate-300 bg-white px-2 py-1 font-mono text-xs text-slate-900"
											/>
											{#if mediaUrl}
												<button
													type="button"
													onclick={() =>
														(driftTargetBInput = formatTimecode(currentTimeMs, sourceFormat))}
													class="shrink-0 cursor-pointer rounded-lg bg-slate-200 px-2 py-1 text-[10px] font-semibold text-slate-700 hover:bg-slate-300"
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
										disabled={!canApplyDrift}
										onclick={handleApplyDrift}
										class="cursor-pointer rounded-xl bg-indigo-600 px-3.5 py-1.5 text-xs font-semibold text-white shadow-xs transition hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-40"
									>
										Apply Drift Sync
									</button>
								</div>
							{/if}
						{:else if activeToolTab === 'fps'}
							<div class="flex flex-wrap items-end gap-2">
								<div class="min-w-60 flex-1">
									<label for="fps-preset" class="mb-1 block text-[11px] font-medium text-slate-600">
										Frame-rate conversion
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
									class="cursor-pointer rounded-xl bg-indigo-600 px-3.5 py-1.5 text-xs font-semibold text-white shadow-xs transition hover:bg-indigo-700"
								>
									Convert FPS
								</button>
							</div>
							<p class="mt-2 text-[11px] text-slate-500">
								Multiplier:
								<code class="font-semibold text-slate-800">×{activeFpsFactor.toFixed(5)}</code>
								· 10:00 becomes
								<code class="font-semibold text-slate-800">
									{formatShortTime(Math.round(600000 * activeFpsFactor))}
								</code>
							</p>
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
										<div class="relative">
											<input
												id="find-input"
												type="text"
												bind:value={findQuery}
												onkeydown={(e) => {
													if (e.key === 'Enter') handleReplaceAll();
												}}
												placeholder={findUseRegex ? 'e.g. \\bcolor\\b' : 'Text to find...'}
												class="w-full rounded-lg border border-slate-300 bg-white py-1.5 pr-7 pl-2.5 text-xs text-slate-900 focus:border-indigo-500 focus:outline-none"
											/>
											{#if findQuery}
												<button
													type="button"
													onclick={() => (findQuery = '')}
													aria-label="Clear find text"
													class="absolute top-1/2 right-2 -translate-y-1/2 cursor-pointer text-[10px] font-bold text-slate-400 hover:text-slate-700"
												>
													✕
												</button>
											{/if}
										</div>
									</div>
									<div>
										<label
											for="replace-input"
											class="mb-1 block text-[11px] font-medium text-slate-600"
										>
											Replace with
										</label>
										<div class="relative">
											<input
												id="replace-input"
												type="text"
												bind:value={replaceQuery}
												onkeydown={(e) => {
													if (e.key === 'Enter') handleReplaceAll();
												}}
												placeholder={findUseRegex ? 'Supports $1, $&...' : 'Replacement text...'}
												class="w-full rounded-lg border border-slate-300 bg-white py-1.5 pr-7 pl-2.5 text-xs text-slate-900 focus:border-indigo-500 focus:outline-none"
											/>
											{#if replaceQuery}
												<button
													type="button"
													onclick={() => (replaceQuery = '')}
													aria-label="Clear replacement text"
													class="absolute top-1/2 right-2 -translate-y-1/2 cursor-pointer text-[10px] font-bold text-slate-400 hover:text-slate-700"
												>
													✕
												</button>
											{/if}
										</div>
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
											<span>Filtered cues only ({filteredCues.length})</span>
										</label>
									</div>

									<div class="flex items-center gap-2">
										{#if findPreview.error}
											<span class="text-[11px] text-red-600">{findPreview.error}</span>
										{:else if findQuery}
											<span
												class="rounded-full bg-indigo-50 px-2.5 py-0.5 text-[11px] font-semibold text-indigo-700"
											>
												{findPreview.matchCount} match{findPreview.matchCount === 1 ? '' : 'es'} ({findPreview.affectedCues}
												cue{findPreview.affectedCues === 1 ? '' : 's'})
											</span>
										{/if}
										<button
											type="button"
											disabled={!findQuery ||
												Boolean(findPreview.error) ||
												findPreview.matchCount === 0}
											onclick={handleReplaceAll}
											class="cursor-pointer rounded-xl bg-indigo-600 px-3.5 py-1.5 text-xs font-semibold text-white shadow-xs transition hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-40"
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
										title="Reorder cues chronologically by start time"
										class="cursor-pointer rounded-xl border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
									>
										Sort by Time
									</button>
									<button
										type="button"
										onclick={handleFixOverlaps}
										title="Trim ending times to keep a 50 ms gap between overlapping cues"
										class="cursor-pointer rounded-xl border border-amber-300 bg-amber-50 px-3 py-1.5 text-xs font-semibold text-amber-800 hover:bg-amber-100"
									>
										Fix Overlaps (50 ms)
									</button>
									<button
										type="button"
										onclick={handleAutoBalance}
										title="Re-wrap long lines evenly within the max CPL limit"
										class="cursor-pointer rounded-xl border border-indigo-200 bg-indigo-50 px-3 py-1.5 text-xs font-semibold text-indigo-700 hover:bg-indigo-100"
									>
										Balance Lines (≤{thresholds.maxCharsPerLine} CPL)
									</button>
									<button
										type="button"
										onclick={handleExtendShortCues}
										title="Lengthen brief cues safely without overlapping the next cue"
										class="cursor-pointer rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-1.5 text-xs font-semibold text-emerald-800 hover:bg-emerald-100"
									>
										Extend Short (&lt;{thresholds.minDurationMs} ms)
									</button>
									<button
										type="button"
										onclick={handleStripTags}
										title="Remove HTML/ASS tags like <i>, <b>, and &#123;\an8&#125;"
										class="cursor-pointer rounded-xl border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
									>
										Strip Tags (&lt;i&gt;, &lt;b&gt;, &#123;\...&#125;)
									</button>
								</div>

								<!-- Collapsible QA Thresholds -->
								<div class="overflow-hidden rounded-xl border border-slate-200 bg-white">
									<button
										type="button"
										aria-expanded={showQaThresholds}
										aria-controls="qa-threshold-drawer"
										onclick={() => (showQaThresholds = !showQaThresholds)}
										class="flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-2 text-left transition hover:bg-slate-50"
									>
										<div class="min-w-0">
											<p class="text-xs font-semibold text-slate-800">QA Rules &amp; Thresholds</p>
											<p class="mt-0.5 truncate text-[10px] text-slate-500">
												{thresholds.minDurationMs}–{thresholds.maxDurationMs} ms · ≤{thresholds.maxCps}
												CPS · ≤{thresholds.maxCharsPerLine} CPL · ≤{thresholds.maxLines} lines ·
												Readability {showReadabilityWarnings ? 'On' : 'Off'}
											</p>
										</div>
										<span
											class="inline-flex shrink-0 items-center gap-1 rounded-lg bg-slate-50 px-2 py-1 text-[10px] font-semibold text-slate-600 ring-1 ring-slate-200"
										>
											<span>{showQaThresholds ? 'Hide' : 'Tune'}</span>
											<svg
												xmlns="http://www.w3.org/2000/svg"
												viewBox="0 0 24 24"
												fill="none"
												stroke="currentColor"
												stroke-width="2"
												stroke-linecap="round"
												stroke-linejoin="round"
												class="h-3 w-3 transition-transform {showQaThresholds ? 'rotate-180' : ''}"
												aria-hidden="true"
											>
												<path d="m6 9 6 6 6-6" />
											</svg>
										</span>
									</button>

									{#if showQaThresholds}
										<div
											id="qa-threshold-drawer"
											class="space-y-2.5 border-t border-slate-100 p-3"
										>
											<div class="grid grid-cols-2 gap-2 sm:grid-cols-5">
												<label class="text-[10px] font-medium text-slate-600">
													Min ms
													<input
														type="number"
														min="100"
														step="100"
														bind:value={thresholds.minDurationMs}
														class="mt-0.5 w-full rounded-lg border border-slate-300 bg-white px-2 py-1 font-mono text-[11px] text-slate-900"
													/>
												</label>
												<label class="text-[10px] font-medium text-slate-600">
													Max ms
													<input
														type="number"
														min="1000"
														step="500"
														bind:value={thresholds.maxDurationMs}
														class="mt-0.5 w-full rounded-lg border border-slate-300 bg-white px-2 py-1 font-mono text-[11px] text-slate-900"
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
														class="mt-0.5 w-full rounded-lg border border-slate-300 bg-white px-2 py-1 font-mono text-[11px] text-slate-900"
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
														class="mt-0.5 w-full rounded-lg border border-slate-300 bg-white px-2 py-1 font-mono text-[11px] text-slate-900"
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
														class="mt-0.5 w-full rounded-lg border border-slate-300 bg-white px-2 py-1 font-mono text-[11px] text-slate-900"
													/>
												</label>
											</div>
											<div class="flex flex-wrap items-center justify-between gap-2 pt-0.5">
												<button
													type="button"
													onclick={resetThresholds}
													class="cursor-pointer text-[10px] font-semibold text-indigo-600 hover:underline"
												>
													Reset defaults (800 / 7000 ms · 20 CPS · 42 CPL · 2 lines)
												</button>
												<button
													type="button"
													onclick={() => setReadabilityWarnings(!showReadabilityWarnings)}
													class="cursor-pointer text-[10px] font-semibold text-slate-600 hover:text-indigo-600 hover:underline"
												>
													{showReadabilityWarnings
														? 'Turn off readability warnings'
														: 'Turn on readability warnings'}
												</button>
											</div>
										</div>
									{/if}
								</div>
							</div>
						{/if}
					</div>
				{/if}
			</section>

			{#if hasActiveFilter}
				<div class="flex items-center justify-between px-1 text-[11px] text-slate-500">
					<span class="tabular-nums">
						Showing <strong>{filteredCues.length}</strong> of {cues.length} cues
					</span>
					<button
						type="button"
						onclick={() => {
							filterMode = 'all';
							searchQuery = '';
						}}
						class="cursor-pointer font-semibold text-indigo-600 hover:underline"
					>
						Clear filter
					</button>
				</div>
			{/if}

			<!-- Cue Editor List -->
			<div class="space-y-2">
				{#if displayedCueRows.length === 0}
					<div
						class="rounded-2xl border border-slate-200 bg-white px-4 py-10 text-center text-xs text-slate-500"
					>
						<p>No cues match your current filter.</p>
						{#if hasActiveFilter}
							<button
								type="button"
								onclick={() => {
									filterMode = 'all';
									searchQuery = '';
								}}
								class="mt-2 cursor-pointer font-semibold text-indigo-600 hover:underline"
							>
								Reset filters
							</button>
						{/if}
					</div>
				{:else}
					{#each displayedCueRows as row (row.cue.id)}
						<div
							id="cue-card-{row.cue.id}"
							data-cue-editor
							class="group scroll-mt-24 rounded-2xl border border-l-4 bg-white p-3 shadow-xs transition {row.isPlayingCue
								? 'border-indigo-300 border-l-indigo-600 bg-indigo-50/25 ring-1 ring-indigo-500/15'
								: row.isSelected
									? 'border-indigo-200 border-l-indigo-400'
									: row.hasError
										? 'border-red-200 border-l-red-500 bg-red-50/20'
										: row.cueIssues.length > 0
											? 'border-amber-200 border-l-amber-400 bg-amber-50/15'
											: 'border-slate-200/90 border-l-slate-200 hover:border-slate-300'}"
						>
							<div class="flex flex-col gap-2 md:flex-row md:items-start md:gap-3">
								<!-- Index & Timings -->
								<div class="flex shrink-0 flex-col gap-1 md:w-44">
									<div class="flex items-center justify-between gap-2">
										<button
											type="button"
											onclick={() => {
												selectedCueId = row.cue.id;
												if (mediaUrl) seekToCue(row.cue.startMs);
											}}
											class="inline-flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 font-mono text-[11px] font-bold transition {row.isPlayingCue
												? 'bg-indigo-600 text-white'
												: 'text-slate-600 hover:bg-indigo-50 hover:text-indigo-700'}"
											title={mediaUrl ? 'Select & seek media to this cue' : 'Select cue'}
										>
											{#if mediaUrl}
												<span aria-hidden="true" class="text-[9px]">▶</span>
											{/if}
											<span>#{row.posNum}</span>
										</button>
										<span
											title="Cue duration"
											class="font-mono text-[10px] text-slate-400 tabular-nums"
										>
											{formatDuration(row.cue.endMs - row.cue.startMs)}
										</span>
									</div>

									<div class="flex items-center gap-1">
										<span class="w-5 shrink-0 text-[9px] font-semibold text-slate-400 uppercase">
											In
										</span>
										<input
											type="text"
											aria-label="Cue #{row.posNum} start time"
											value={formatTimecode(row.cue.startMs, sourceFormat)}
											onfocus={() => beginCueEdit(row.cue.id)}
											onblur={(e) =>
												finishCueEdit(row.cue.id, 'start', e.currentTarget.value, e.currentTarget)}
											onkeydown={(e) => {
												if (e.key === 'Enter') e.currentTarget.blur();
												if (e.key === 'Escape') cancelCueEdit(row.cue.id, 'start', e.currentTarget);
											}}
											class="w-full rounded-md border border-transparent bg-slate-50 px-1.5 py-0.5 font-mono text-[11px] text-slate-700 transition group-hover:border-slate-200 focus:border-indigo-500 focus:bg-white focus:outline-none"
										/>
										{#if mediaUrl}
											<button
												type="button"
												onclick={() => setCueTimeFromPlayer(row.cue.id, 'start')}
												class="shrink-0 cursor-pointer rounded-md border border-slate-200 bg-white px-1.5 py-0.5 text-[10px] font-semibold text-slate-500 transition-opacity hover:border-indigo-300 hover:bg-indigo-50 hover:text-indigo-700 md:group-focus-within:opacity-100 md:group-hover:opacity-100 {row.isSelected
													? 'md:opacity-100'
													: 'md:opacity-0'}"
												title="Set start time to current player position ([)"
											>
												Set
											</button>
										{/if}
									</div>

									<div class="flex items-center gap-1">
										<span class="w-5 shrink-0 text-[9px] font-semibold text-slate-400 uppercase">
											Out
										</span>
										<input
											type="text"
											aria-label="Cue #{row.posNum} end time"
											value={formatTimecode(row.cue.endMs, sourceFormat)}
											onfocus={() => beginCueEdit(row.cue.id)}
											onblur={(e) =>
												finishCueEdit(row.cue.id, 'end', e.currentTarget.value, e.currentTarget)}
											onkeydown={(e) => {
												if (e.key === 'Enter') e.currentTarget.blur();
												if (e.key === 'Escape') cancelCueEdit(row.cue.id, 'end', e.currentTarget);
											}}
											class="w-full rounded-md border border-transparent bg-slate-50 px-1.5 py-0.5 font-mono text-[11px] text-slate-700 transition group-hover:border-slate-200 focus:border-indigo-500 focus:bg-white focus:outline-none"
										/>
										{#if mediaUrl}
											<button
												type="button"
												onclick={() => setCueTimeFromPlayer(row.cue.id, 'end')}
												class="shrink-0 cursor-pointer rounded-md border border-slate-200 bg-white px-1.5 py-0.5 text-[10px] font-semibold text-slate-500 transition-opacity hover:border-indigo-300 hover:bg-indigo-50 hover:text-indigo-700 md:group-focus-within:opacity-100 md:group-hover:opacity-100 {row.isSelected
													? 'md:opacity-100'
													: 'md:opacity-0'}"
												title="Set end time to current player position (])"
											>
												Set
											</button>
										{/if}
									</div>
								</div>

								<!-- Textarea & Quiet Meta / Hover Actions -->
								<div class="flex-1 space-y-1">
									<textarea
										rows="2"
										aria-label="Cue #{row.posNum} dialogue text"
										value={row.cue.text}
										onfocus={() => beginCueEdit(row.cue.id)}
										onblur={(e) =>
											finishCueEdit(row.cue.id, 'text', e.currentTarget.value, e.currentTarget)}
										onkeydown={(e) => {
											if (e.key === 'Escape') cancelCueEdit(row.cue.id, 'text', e.currentTarget);
										}}
										class="w-full resize-y rounded-xl border border-slate-200/80 bg-transparent px-3 py-1.5 text-sm leading-snug text-slate-900 transition hover:border-slate-300 focus:border-indigo-500 focus:bg-white focus:ring-2 focus:ring-indigo-500/15 focus:outline-none"
									></textarea>

									<div class="flex flex-wrap items-center justify-between gap-2 px-0.5">
										<div class="flex flex-wrap items-center gap-1.5 text-[10px]">
											<span
												title="Reading speed (Characters Per Second) · Longest line (Characters Per Line)"
												class="font-mono text-slate-400 tabular-nums"
											>
												{row.cps.toFixed(1)} CPS · {row.maxLineLength} CPL
											</span>

											{#each row.cueIssues as issue (issue.kind)}
												<span
													class="rounded-md px-1.5 py-0.5 font-semibold {issue.severity === 'error'
														? 'bg-red-100 text-red-700'
														: 'bg-amber-100 text-amber-800'}"
												>
													{issue.message}
												</span>
											{/each}
										</div>

										<div
											class="flex flex-wrap items-center gap-0.5 text-[11px] transition-opacity md:group-focus-within:opacity-100 md:group-hover:opacity-100 {row.isSelected
												? 'md:opacity-100'
												: 'md:opacity-0'}"
										>
											<button
												type="button"
												onclick={() => handleSplitCue(row.cue.id)}
												title="Split this cue into two cues"
												class="cursor-pointer rounded-md px-2 py-0.5 font-medium text-slate-500 hover:bg-slate-100 hover:text-slate-900"
											>
												Split
											</button>
											{#if row.canMergeNext}
												<button
													type="button"
													onclick={() => handleMergeWithNext(row.cue.id)}
													class="cursor-pointer rounded-md px-2 py-0.5 font-medium text-indigo-600 hover:bg-indigo-50"
													title="Combine with cue #{row.posNum + 1}"
												>
													Merge ↓
												</button>
											{/if}
											<button
												type="button"
												onclick={() => insertCueAfter(row.cue.id)}
												title="Insert a blank cue below"
												class="cursor-pointer rounded-md px-2 py-0.5 font-medium text-slate-500 hover:bg-slate-100 hover:text-slate-900"
											>
												+ Below
											</button>
											<button
												type="button"
												onclick={() => deleteCue(row.cue.id)}
												title="Delete this cue (Undo available)"
												class="cursor-pointer rounded-md px-2 py-0.5 font-medium text-slate-400 hover:bg-red-50 hover:text-red-600"
											>
												Delete
											</button>
										</div>
									</div>
								</div>
							</div>
						</div>
					{/each}

					{#if filteredCues.length > displayedCueRows.length}
						<div class="flex items-center justify-center gap-2 pt-2">
							<button
								type="button"
								onclick={() => (visibleLimit += RENDER_STEP)}
								class="cursor-pointer rounded-xl border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-700 shadow-xs hover:bg-slate-50"
							>
								Show {Math.min(RENDER_STEP, filteredCues.length - displayedCueRows.length)} more ({filteredCues.length -
									displayedCueRows.length} remaining)
							</button>
							<button
								type="button"
								onclick={() => (visibleLimit = filteredCues.length)}
								class="cursor-pointer rounded-xl border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-700 shadow-xs hover:bg-slate-50"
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

<!-- Floating Toast -->
{#if statusMessage}
	<div
		role="status"
		aria-live="polite"
		class="fixed right-4 bottom-4 z-40 flex max-w-sm items-center gap-3 rounded-xl border border-emerald-200 bg-white px-4 py-3 text-xs font-medium text-slate-800 shadow-lg ring-1 ring-slate-900/5"
	>
		<span
			class="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-emerald-100 text-[11px] font-bold text-emerald-700"
		>
			✓
		</span>
		<span class="flex-1 leading-snug">{statusMessage}</span>
		<button
			type="button"
			onclick={dismissToast}
			aria-label="Dismiss notification"
			class="shrink-0 cursor-pointer text-slate-400 hover:text-slate-700"
		>
			✕
		</button>
	</div>
{/if}

<!-- Export Subtitle Modal -->
{#if showExportModal}
	<div class="fixed inset-0 z-50 flex items-center justify-center p-4">
		<button
			type="button"
			tabindex="-1"
			aria-label="Close export dialog"
			onclick={() => (showExportModal = false)}
			class="fixed inset-0 cursor-default bg-slate-900/50 backdrop-blur-sm"
		></button>

		<div
			role="dialog"
			aria-modal="true"
			aria-labelledby="export-modal-title"
			class="relative z-10 w-full max-w-md overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xl"
		>
			<div class="flex items-start justify-between gap-3 border-b border-slate-100 px-5 py-4">
				<div>
					<h2 id="export-modal-title" class="text-base font-bold text-slate-900">
						Export Subtitle
					</h2>
					<p class="mt-0.5 text-xs text-slate-500">
						{cues.length} cues · Tip: press <kbd class="rounded border border-slate-200 bg-slate-50 px-1 font-mono text-[10px]">Ctrl+S</kbd> anytime to download directly.
					</p>
				</div>
				<button
					type="button"
					onclick={() => (showExportModal = false)}
					aria-label="Close"
					class="cursor-pointer rounded-lg px-2 py-1 text-xs font-semibold text-slate-500 hover:bg-slate-100 hover:text-slate-900"
				>
					✕
				</button>
			</div>

			<div class="space-y-3 p-5">
				<div class="flex items-center justify-between gap-2">
					<span class="text-xs font-semibold text-slate-700">Format</span>
					<div class="inline-flex items-center gap-2">
						{#if exportFormat !== sourceFormat}
							<span
								class="rounded bg-indigo-50 px-1.5 py-0.5 text-[10px] font-semibold text-indigo-700"
							>
								{sourceFormat.toUpperCase()} → {exportFormat.toUpperCase()}
							</span>
						{/if}
						<div class="inline-flex rounded-lg bg-slate-100 p-0.5 text-[11px] font-semibold">
							<button
								type="button"
								onclick={() => (exportFormat = 'srt')}
								class="cursor-pointer rounded-md px-2.5 py-0.5 transition {exportFormat === 'srt'
									? 'bg-white text-slate-900 shadow-xs'
									: 'text-slate-600 hover:text-slate-900'}"
							>
								.SRT
							</button>
							<button
								type="button"
								onclick={() => (exportFormat = 'vtt')}
								class="cursor-pointer rounded-md px-2.5 py-0.5 transition {exportFormat === 'vtt'
									? 'bg-white text-slate-900 shadow-xs'
									: 'text-slate-600 hover:text-slate-900'}"
							>
								.VTT
							</button>
						</div>
					</div>
				</div>

				<div>
					<label for="export-name" class="mb-1 block text-xs font-medium text-slate-700">
						Filename
					</label>
					<input
						id="export-name"
						type="text"
						bind:value={exportBaseName}
						placeholder="subtitles-synced"
						class="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900 focus:border-indigo-500 focus:outline-none"
					/>
					<p class="mt-1 truncate text-[11px] text-slate-400" title={resolvedExportName}>
						Saves as: <code class="text-slate-600">{resolvedExportName}</code>
					</p>
				</div>

				<!-- Collapsible Encoding Options -->
				<div class="overflow-hidden rounded-xl border border-slate-200">
					<button
						type="button"
						aria-expanded={showExportAdvanced}
						aria-controls="export-encoding-options"
						onclick={() => (showExportAdvanced = !showExportAdvanced)}
						class="flex w-full cursor-pointer items-center justify-between gap-2 bg-slate-50/70 px-3 py-2 text-left text-[11px] transition hover:bg-slate-100/80"
					>
						<span class="font-semibold text-slate-600">Encoding options</span>
						<span class="inline-flex items-center gap-1.5 font-mono text-slate-500">
							{exportEncodingSummary}
							<svg
								xmlns="http://www.w3.org/2000/svg"
								viewBox="0 0 24 24"
								fill="none"
								stroke="currentColor"
								stroke-width="2"
								stroke-linecap="round"
								stroke-linejoin="round"
								class="h-3 w-3 transition-transform {showExportAdvanced ? 'rotate-180' : ''}"
								aria-hidden="true"
							>
								<path d="m6 9 6 6 6-6" />
							</svg>
						</span>
					</button>

					{#if showExportAdvanced}
						<div
							id="export-encoding-options"
							class="space-y-1.5 border-t border-slate-100 px-3 py-2.5 text-[11px] text-slate-600"
						>
							<label class="flex cursor-pointer items-center gap-1.5">
								<input
									type="checkbox"
									bind:checked={exportCrlf}
									class="h-3.5 w-3.5 rounded text-indigo-600"
								/>
								<span>
									CRLF line endings
									<span class="text-[10px] text-slate-400">(Windows / legacy players)</span>
								</span>
							</label>
							<label class="flex cursor-pointer items-center gap-1.5">
								<input
									type="checkbox"
									bind:checked={exportBom}
									class="h-3.5 w-3.5 rounded text-indigo-600"
								/>
								<span>
									Include UTF-8 BOM
									<span class="text-[10px] text-slate-400">(helps older Windows apps)</span>
								</span>
							</label>
						</div>
					{/if}
				</div>

				{#if totalErrors > 0}
					<p class="rounded-lg bg-amber-50 px-3 py-2 text-[11px] text-amber-800">
						{totalErrors} timing error{totalErrors === 1 ? '' : 's'} remain — you can still export anytime.
					</p>
				{/if}
			</div>

			<div class="flex items-center justify-end gap-2 border-t border-slate-100 bg-slate-50/60 px-5 py-3">
				<button
					type="button"
					onclick={() => void handleCopyExport()}
					class="cursor-pointer rounded-xl border px-3.5 py-2 text-xs font-semibold transition {exportCopied
						? 'border-emerald-300 bg-emerald-50 text-emerald-700'
						: 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'}"
				>
					{exportCopied ? 'Copied!' : 'Copy'}
				</button>
				<button
					type="button"
					onclick={handleExport}
					class="inline-flex cursor-pointer items-center gap-1.5 rounded-xl bg-emerald-600 px-4 py-2 text-xs font-semibold text-white shadow-xs transition hover:bg-emerald-700"
				>
					<svg
						xmlns="http://www.w3.org/2000/svg"
						viewBox="0 0 24 24"
						fill="none"
						stroke="currentColor"
						stroke-width="2"
						stroke-linecap="round"
						stroke-linejoin="round"
						class="h-3.5 w-3.5 shrink-0"
						aria-hidden="true"
					>
						<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
						<polyline points="7 10 12 15 17 10" />
						<line x1="12" x2="12" y1="15" y2="3" />
					</svg>
					<span>Download .{exportFormat.toUpperCase()}</span>
				</button>
			</div>
		</div>
	</div>
{/if}

<!-- Paste Subtitle Modal -->
{#if showPasteModal}
	<div class="fixed inset-0 z-50 flex items-center justify-center p-4">
		<button
			type="button"
			tabindex="-1"
			aria-label="Close paste dialog"
			onclick={() => (showPasteModal = false)}
			class="fixed inset-0 cursor-default bg-slate-900/50 backdrop-blur-sm"
		></button>

		<div
			role="dialog"
			aria-modal="true"
			aria-labelledby="paste-modal-title"
			class="relative z-10 w-full max-w-xl rounded-2xl border border-slate-200 bg-white p-5 shadow-xl"
		>
			<div class="flex items-start justify-between gap-3">
				<div>
					<h2 id="paste-modal-title" class="text-base font-bold text-slate-900">
						Paste Subtitle Text
					</h2>
					<p class="mt-0.5 text-xs text-slate-500">
						Paste raw <code>.srt</code> or <code>.vtt</code> content directly without saving a file
						first.
					</p>
				</div>
				<button
					type="button"
					onclick={() => (showPasteModal = false)}
					aria-label="Close"
					class="cursor-pointer rounded-lg px-2 py-1 text-xs font-semibold text-slate-500 hover:bg-slate-100 hover:text-slate-900"
				>
					✕
				</button>
			</div>

			<div class="mt-3 space-y-3">
				<div>
					<label for="paste-filename" class="mb-1 block text-[11px] font-medium text-slate-600">
						Project filename (determines detected format if ambiguous)
					</label>
					<input
						id="paste-filename"
						type="text"
						bind:value={pasteFilename}
						class="w-full rounded-lg border border-slate-300 px-2.5 py-1.5 text-xs text-slate-900 focus:border-indigo-500 focus:outline-none"
					/>
				</div>
				<div>
					<label for="paste-text" class="mb-1 block text-[11px] font-medium text-slate-600">
						Subtitle content
					</label>
					<textarea
						bind:this={pasteTextareaEl}
						id="paste-text"
						rows="9"
						bind:value={pasteText}
						placeholder="1&#10;00:00:01,000 --> 00:00:03,500&#10;Hello world!"
						class="w-full rounded-xl border border-slate-300 px-3 py-2 font-mono text-xs leading-relaxed text-slate-900 focus:border-indigo-500 focus:outline-none"
					></textarea>
				</div>

				{#if pasteError}
					<p class="text-xs font-medium text-red-600">{pasteError}</p>
				{/if}
			</div>

			<div class="mt-4 flex flex-wrap justify-end gap-2">
				<button
					type="button"
					onclick={() => (showPasteModal = false)}
					class="cursor-pointer rounded-xl border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
				>
					Cancel
				</button>
				<button
					type="button"
					onclick={handlePasteSubmit}
					class="cursor-pointer rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white shadow-xs hover:bg-indigo-700"
				>
					Load into Editor
				</button>
			</div>
		</div>
	</div>
{/if}

<!-- Clear Workspace Confirmation Modal -->
{#if showClearModal}
	<div class="fixed inset-0 z-50 flex items-center justify-center p-4">
		<button
			type="button"
			tabindex="-1"
			aria-label="Cancel clear"
			onclick={() => (showClearModal = false)}
			class="fixed inset-0 cursor-default bg-slate-900/50 backdrop-blur-sm"
		></button>

		<div
			role="dialog"
			aria-modal="true"
			aria-labelledby="clear-modal-title"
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
					<h2 id="clear-modal-title" class="text-base font-bold text-slate-900">
						Clear workspace and discard unsaved edits?
					</h2>
					<p class="mt-1.5 text-sm leading-relaxed text-slate-600">
						Your recent edits to <strong>{sourceName}</strong> have not been exported yet.
					</p>
				</div>
			</div>

			<div class="mt-5 flex flex-wrap justify-end gap-2">
				<button
					type="button"
					onclick={() => (showClearModal = false)}
					class="cursor-pointer rounded-xl border border-slate-300 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
				>
					Cancel
				</button>
				<button
					type="button"
					onclick={() => {
						handleExport();
						showClearModal = false;
					}}
					class="cursor-pointer rounded-xl border border-emerald-200 bg-emerald-50 px-3.5 py-2 text-xs font-semibold text-emerald-800 hover:bg-emerald-100"
				>
					Export First
				</button>
				<button
					type="button"
					onclick={() => clearWorkspace(true)}
					class="cursor-pointer rounded-xl bg-red-600 px-3.5 py-2 text-xs font-semibold text-white shadow-xs hover:bg-red-700"
				>
					Clear &amp; Discard
				</button>
			</div>
		</div>
	</div>
{/if}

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
					class="cursor-pointer rounded-xl border border-slate-300 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 transition hover:bg-slate-50"
				>
					Stay Here
				</button>
				<button
					type="button"
					onclick={() => {
						handleExport();
						showLeaveModal = false;
						pendingTarget = null;
					}}
					class="cursor-pointer rounded-xl border border-emerald-200 bg-emerald-50 px-3.5 py-2 text-xs font-semibold text-emerald-800 transition hover:bg-emerald-100"
				>
					Export First
				</button>
				<button
					type="button"
					onclick={confirmLeave}
					class="cursor-pointer rounded-xl bg-red-600 px-3.5 py-2 text-xs font-semibold text-white shadow-xs transition hover:bg-red-700"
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
							{sourceName} · {totalErrors} error{totalErrors === 1 ? '' : 's'} (readability warnings
							off)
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
									? 'bg-red-600 text-white shadow-xs'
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
									? 'bg-amber-600 text-white shadow-xs'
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
										? 'bg-slate-900 text-white shadow-xs'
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
								class="h-3 w-3 rounded-full bg-white shadow-xs transition-transform {showReadabilityWarnings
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

			<!-- Modal Footer with contextual one-click fixes -->
			<div
				class="flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 bg-slate-50/60 px-5 py-3"
			>
				<div class="flex flex-wrap items-center gap-1.5">
					<button
						type="button"
						onclick={applyFilterFromInspector}
						class="cursor-pointer rounded-xl border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 transition hover:bg-slate-100"
					>
						Filter Editor List
					</button>
					{#if modalHasOverlap}
						<button
							type="button"
							onclick={handleFixOverlaps}
							class="cursor-pointer rounded-xl border border-amber-300 bg-amber-50 px-3 py-1.5 text-xs font-semibold text-amber-800 hover:bg-amber-100"
						>
							Fix Overlaps
						</button>
					{/if}
					{#if modalHasLineIssue}
						<button
							type="button"
							onclick={handleAutoBalance}
							class="cursor-pointer rounded-xl border border-indigo-200 bg-indigo-50 px-3 py-1.5 text-xs font-semibold text-indigo-700 hover:bg-indigo-100"
						>
							Balance Lines
						</button>
					{/if}
					{#if modalHasShort}
						<button
							type="button"
							onclick={handleExtendShortCues}
							class="cursor-pointer rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-1.5 text-xs font-semibold text-emerald-800 hover:bg-emerald-100"
						>
							Extend Short
						</button>
					{/if}
				</div>
				<button
					type="button"
					onclick={() => (showIssueModal = false)}
					class="cursor-pointer rounded-xl bg-slate-900 px-4 py-1.5 text-xs font-semibold text-white transition hover:bg-slate-800"
				>
					Close
				</button>
			</div>
		</div>
	</div>
{/if}
