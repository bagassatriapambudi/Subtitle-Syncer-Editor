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
	let highlightedCueId = $state<string | null>(null);
	let highlightTimer: ReturnType<typeof setTimeout> | null = null;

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
	let dragDepth = 0;
	let activeToolTab = $state<ToolTab>('shift');
	let showToolsPanel = $state(true);
	let showExportAdvanced = $state(false);
	let showQaThresholds = $state(false);
	let showShortcuts = $state(false);
	let hideVideoFrame = $state(false);
	let floatPlayer = $state(false);
	let stickyTop = $state(73);
	let actionBarHeight = $state(0);
	let playerSectionHeight = $state(0);
	let lastInlinePlayerHeight = $state(0);
	let playerSlotEl: HTMLDivElement | undefined = $state();
	let isPlayerScrolledOut = $state(false);
	let filterMode = $state<FilterMode>('all');
	let searchQuery = $state('');
	let visibleLimit = $state(RENDER_STEP);
	let statusMessage = $state<string | null>(null);
	let errorMessage = $state<string | null>(null);
	let toastTimer: ReturnType<typeof setTimeout> | null = null;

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
	let isFloating = $derived(floatPlayer && isPlayerScrolledOut);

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

	let activeCues = $derived.by(() => {
		if (cues.length === 0 || !mediaUrl) return [];
		return cues.filter((c) => c.startMs <= currentTimeMs && currentTimeMs <= c.endMs);
	});

	let activeCueText = $derived(
		activeCues.length === 0 ? '' : activeCues.map((c) => stripFormattingTags(c.text)).join('\n')
	);

	let activeCueIds = $derived(new Set(activeCues.map((c) => c.id)));

	let playingCueId = $derived(activeCues[0]?.id ?? null);

	let cueIndexMap = $derived(new Map(cues.map((cue, i) => [cue.id, i + 1])));

	let selectedCueNum = $derived(selectedCueId ? (cueIndexMap.get(selectedCueId) ?? null) : null);

	let displayedCueCards = $derived.by(() =>
		displayedCues.map((cue) => {
			const posNum = cueIndexMap.get(cue.id) ?? 0;
			const cueIssues = getCueIssues(cue.id);
			return {
				cue,
				posNum,
				canMergeNext: posNum > 0 && posNum < cues.length,
				isSelected: selectedCueId === cue.id,
				isPlayingCue: activeCueIds.has(cue.id),
				cueIssues,
				hasError: cueIssues.some((i) => i.severity === 'error')
			};
		})
	);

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

	let exportEncodingSummary = $derived(
		`${exportCrlf ? 'CRLF' : 'LF'} · ${exportBom ? 'UTF-8 BOM' : 'UTF-8'}`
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

	// Remember inline height before floating to prevent scroll jump
	$effect(() => {
		if (!isFloating && playerSectionHeight > 0) {
			lastInlinePlayerHeight = playerSectionHeight;
		}
	});

	// Keep sticky action bar offset aligned beneath the layout navbar
	$effect(() => {
		const headerEl = document.querySelector('header');
		if (!headerEl) return;

		const updateNavbarOffset = () => {
			const pos = getComputedStyle(headerEl).position;
			stickyTop =
				pos === 'sticky' || pos === 'fixed'
					? Math.ceil(headerEl.getBoundingClientRect().height) + 8
					: 8;
		};

		updateNavbarOffset();
		const observer = new ResizeObserver(updateNavbarOffset);
		observer.observe(headerEl);
		return () => observer.disconnect();
	});

	// Detect when player slot scrolls above the sticky action bar
	$effect(() => {
		if (!mediaUrl || !playerSlotEl) {
			isPlayerScrolledOut = false;
			return;
		}

		const threshold = stickyTop + actionBarHeight + 8;
		const updateScrollState = () => {
			if (!playerSlotEl) return;
			isPlayerScrolledOut = playerSlotEl.getBoundingClientRect().bottom <= threshold;
		};

		updateScrollState();
		window.addEventListener('scroll', updateScrollState, { passive: true });
		window.addEventListener('resize', updateScrollState, { passive: true });
		return () => {
			window.removeEventListener('scroll', updateScrollState);
			window.removeEventListener('resize', updateScrollState);
		};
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
		if (highlightTimer) clearTimeout(highlightTimer);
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

	function pushHistory(snapshot: SubtitleCue[]) {
		const next = undoStack.length >= MAX_HISTORY ? undoStack.slice(1) : undoStack;
		undoStack = [...next, snapshot];
		redoStack = [];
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
		undoStack = undoStack.slice(0, -1);
		redoStack = [...redoStack, cloneCues(cues)];
		cues = prev;
		showToast('Undid last change.');
		errorMessage = null;
	}

	function redo() {
		if (redoStack.length === 0) return;
		const next = redoStack[redoStack.length - 1];
		redoStack = redoStack.slice(0, -1);
		undoStack = [...undoStack, cloneCues(cues)];
		cues = next;
		showToast('Redid change.');
		errorMessage = null;
	}

	function selectToolTab(tab: ToolTab) {
		activeToolTab = tab;
		showToolsPanel = true;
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
		showToast(`Loaded ${parsed.cues.length} cues as ${parsed.format.toUpperCase()}${skippedNote}.`);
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

	function handleCreateNew() {
		const initialCue: SubtitleCue = {
			id: makeCueId(),
			startMs: 0,
			endMs: 3000,
			text: ''
		};
		sourceName = 'untitled.srt';
		sourceFormat = 'srt';
		exportFormat = 'srt';
		exportBaseName = 'untitled';
		exportCrlf = true;
		cues = [initialCue];
		selectedCueId = initialCue.id;
		undoStack = [];
		redoStack = [];
		visibleLimit = RENDER_STEP;
		filterMode = 'all';
		searchQuery = '';
		errorMessage = null;
		initDriftDefaults([initialCue], 'srt');
		showToast('Created new subtitle file.');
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
		isPlayerScrolledOut = false;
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
		showShortcuts = false;
		isPlayerScrolledOut = false;
		mediaDurationMs = 0;
		currentTimeMs = 0;
		waveformPeaks = null;
		waveformLoading = false;
		waveformError = null;
		largeFileNotice = null;
	}

	function clearWorkspace() {
		clearMedia();
		floatPlayer = false;
		highlightedCueId = null;
		if (highlightTimer) {
			clearTimeout(highlightTimer);
			highlightTimer = null;
		}
		sourceName = '';
		cues = [];
		selectedCueId = null;
		undoStack = [];
		redoStack = [];
		errorMessage = null;
		searchQuery = '';
		findQuery = '';
		replaceQuery = '';
		filterMode = 'all';
		showIssueModal = false;
		showToolsPanel = true;
		showExportAdvanced = false;
		showQaThresholds = false;
		isDragging = false;
		dragDepth = 0;
		dismissToast();
	}

	function hasFilesInDrag(e: DragEvent): boolean {
		return Boolean(e.dataTransfer?.types && Array.from(e.dataTransfer.types).includes('Files'));
	}

	function handleWindowDragEnter(e: DragEvent) {
		if (cues.length === 0 || !hasFilesInDrag(e)) return;
		e.preventDefault();
		dragDepth++;
		isDragging = true;
	}

	function handleWindowDragOver(e: DragEvent) {
		if (cues.length === 0 || !hasFilesInDrag(e)) return;
		e.preventDefault();
	}

	function handleWindowDragLeave(e: DragEvent) {
		if (cues.length === 0 || !hasFilesInDrag(e)) return;
		dragDepth = Math.max(0, dragDepth - 1);
		if (dragDepth === 0) isDragging = false;
	}

	async function handleWindowDrop(e: DragEvent) {
		if (cues.length === 0 || !hasFilesInDrag(e)) return;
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
		const cardEl = document.getElementById(`cue-card-${cueId}`);
		if (cardEl) {
			const topOffset = stickyTop + actionBarHeight + 16;
			const rect = cardEl.getBoundingClientRect();
			const visibleHeight = window.innerHeight - topOffset;
			const targetTop =
				window.scrollY +
				rect.top -
				topOffset -
				Math.max(0, (visibleHeight - rect.height) / 2);
			window.scrollTo({ top: Math.max(0, targetTop), behavior: 'smooth' });
		}
		highlightedCueId = cueId;
		if (highlightTimer) clearTimeout(highlightTimer);
		highlightTimer = setTimeout(() => {
			highlightedCueId = null;
			highlightTimer = null;
		}, 1600);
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

		showToast(`Exported ${cues.length} cues as ${resolvedExportName}.`);
	}

	async function handleCopyExport() {
		if (cues.length === 0) return;
		try {
			await navigator.clipboard.writeText(buildExportContent());
			showToast(`Copied ${exportFormat.toUpperCase()} output (${cues.length} cues) to clipboard.`);
		} catch {
			errorMessage = 'Clipboard access denied by browser. Use Download instead.';
		}
	}

	function handleWindowKeydown(e: KeyboardEvent) {
		if (showIssueModal) {
			if (e.key === 'Escape') showIssueModal = false;
			return;
		}

		if (showLeaveModal && e.key === 'Escape') {
			cancelLeave();
			return;
		}

		if (showShortcuts && e.key === 'Escape') {
			showShortcuts = false;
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

<!-- Full-window drop overlay when file is already attached -->
{#if isDragging && cues.length > 0}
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
			<p class="text-base font-bold text-slate-900">Drop subtitle or media file</p>
			<p class="mt-1 text-xs text-slate-500">
				<code>.srt</code> / <code>.vtt</code> replaces subtitle · video / audio attaches preview
			</p>
		</div>
	</div>
{/if}

<div
	class="mx-auto w-full px-4 sm:px-6 {cues.length === 0
		? 'max-w-6xl py-8'
		: 'max-w-7xl py-3 sm:py-4'}"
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

		<div class="mt-4 flex flex-wrap justify-center gap-2.5">
			<button
				type="button"
				onclick={handleCreateNew}
				class="inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-semibold text-white shadow-sm transition hover:bg-indigo-700"
			>
				<svg
					xmlns="http://www.w3.org/2000/svg"
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					stroke-width="2.2"
					stroke-linecap="round"
					stroke-linejoin="round"
					class="h-3.5 w-3.5"
					aria-hidden="true"
				>
					<path d="M12 5v14M5 12h14" />
				</svg>
				<span>Create New</span>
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
		<div class="space-y-3.5">
			<!-- Sticky Compact Action Bar -->
			<div
				bind:offsetHeight={actionBarHeight}
				style:top="{stickyTop}px"
				class="sticky z-30 flex flex-wrap items-center justify-between gap-2.5 rounded-2xl border border-slate-200 bg-white/95 px-3.5 py-2.5 shadow-xs backdrop-blur-sm"
			>
				<!-- File Info & Inline Issue Pills -->
				<div class="flex min-w-0 flex-wrap items-center gap-2">
					<span
						class="shrink-0 rounded-full bg-indigo-50 px-2 py-0.5 text-[11px] font-bold text-indigo-700 uppercase ring-1 ring-indigo-600/20 ring-inset"
					>
						{sourceFormat}
					</span>
					<p
						class="max-w-44 truncate text-xs font-bold text-slate-900 sm:max-w-60 sm:text-sm"
						title={sourceName}
					>
						{sourceName}
					</p>
					<span class="hidden text-[11px] text-slate-500 tabular-nums sm:inline">
						{cues.length} cues · {formatShortTime(projectSummary.spanMs)} · {projectSummary.avgCps.toFixed(1)}
						CPS
					</span>

					{#if totalErrors > 0}
						<button
							type="button"
							onclick={() => openIssueInspector('error')}
							title="Click to inspect errors"
							class="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-full bg-red-50 px-2.5 py-0.5 text-[11px] font-semibold text-red-700 ring-1 ring-red-600/20 transition ring-inset hover:bg-red-100"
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
							class="inline-flex shrink-0 items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-semibold ring-1 transition ring-inset disabled:cursor-default {totalWarnings >
							0
								? 'cursor-pointer bg-amber-50 text-amber-800 ring-amber-600/20 hover:bg-amber-100'
								: 'bg-slate-100 text-slate-500 ring-slate-200'}"
						>
							<span>{totalWarnings} warn</span>
							{#if totalWarnings > 0}
								<span aria-hidden="true" class="text-[10px] opacity-75">↗</span>
							{/if}
						</button>
					{/if}
				</div>

				<!-- Action Controls -->
				<div class="flex flex-wrap items-center gap-1.5 sm:gap-2">
					{#if mediaUrl && isPlayerScrolledOut && !floatPlayer}
						{#if playingCueId}
							<button
								type="button"
								onclick={() => {
									if (playingCueId) void jumpToCueCard(playingCueId);
								}}
								aria-label="Locate active cue #{cueIndexMap.get(playingCueId) ?? ''} in editor"
								title="Locate active cue #{cueIndexMap.get(playingCueId) ?? ''} in editor"
								class="inline-flex cursor-pointer items-center gap-1.5 rounded-xl border border-sky-700/15 bg-sky-600 px-2.5 py-1.5 text-xs font-semibold text-white shadow-sm ring-2 ring-sky-500/25 transition hover:bg-sky-700"
							>
								<svg
									xmlns="http://www.w3.org/2000/svg"
									viewBox="0 0 24 24"
									fill="none"
									stroke="currentColor"
									stroke-width="2.2"
									stroke-linecap="round"
									stroke-linejoin="round"
									class="h-3.5 w-3.5 shrink-0"
									aria-hidden="true"
								>
									<circle cx="12" cy="12" r="7" />
									<path d="M12 2v3M12 19v3M2 12h3M19 12h3" />
									<circle
										cx="12"
										cy="12"
										r="1.5"
										fill="currentColor"
										class={isPlaying ? 'animate-pulse' : ''}
									/>
								</svg>
								<span>Locate</span>
								<span class="font-mono tabular-nums">#{cueIndexMap.get(playingCueId) ?? ''}</span>
							</button>
						{/if}
						{#if selectedCueId && selectedCueNum !== null}
							<button
								type="button"
								onclick={() => {
									if (selectedCueId) void jumpToCueCard(selectedCueId);
								}}
								aria-label="Jump to selected cue #{selectedCueNum} in editor"
								title="Jump to selected cue #{selectedCueNum} in editor"
								class="inline-flex cursor-pointer items-center gap-1.5 rounded-xl border border-violet-700/15 bg-violet-600 px-2.5 py-1.5 text-xs font-semibold text-white shadow-sm ring-2 ring-violet-500/25 transition hover:bg-violet-700"
							>
								<svg
									xmlns="http://www.w3.org/2000/svg"
									viewBox="0 0 24 24"
									fill="none"
									stroke="currentColor"
									stroke-width="2.2"
									stroke-linecap="round"
									stroke-linejoin="round"
									class="h-3.5 w-3.5 shrink-0"
									aria-hidden="true"
								>
									<path d="m12 12 7 2-3 1.5L14.5 19l-2.5-7Z" />
									<path d="M21 11V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h6" />
								</svg>
								<span>Selected</span>
								<span class="font-mono tabular-nums">#{selectedCueNum}</span>
							</button>
						{/if}
						<button
							type="button"
							onclick={() => (floatPlayer = true)}
							title="Float compact media preview in bottom-right corner"
							class="inline-flex cursor-pointer items-center gap-1.5 rounded-xl border border-indigo-700/15 bg-indigo-600 px-2.5 py-1.5 text-xs font-semibold text-white shadow-sm ring-2 ring-indigo-500/20 transition hover:bg-indigo-700"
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
								<rect width="20" height="14" x="2" y="5" rx="2" />
								<rect width="8" height="5" x="12" y="12" rx="1" fill="currentColor" />
							</svg>
							<span class="hidden sm:inline">Float Player</span>
							<span class="sm:hidden">Float</span>
						</button>
					{/if}

					<div class="inline-flex items-center rounded-xl border border-slate-200 bg-slate-50 p-0.5">
						<button
							type="button"
							disabled={undoStack.length === 0}
							onclick={undo}
							title="Undo (Ctrl+Z)"
							aria-label="Undo ({undoStack.length})"
							class="inline-flex cursor-pointer items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-semibold text-slate-700 transition hover:bg-white hover:shadow-xs disabled:cursor-not-allowed disabled:opacity-35"
						>
							<span aria-hidden="true">↩</span>
							<span class="hidden font-mono tabular-nums sm:inline">{undoStack.length}</span>
						</button>
						<span class="h-3.5 w-px bg-slate-200" aria-hidden="true"></span>
						<button
							type="button"
							disabled={redoStack.length === 0}
							onclick={redo}
							title="Redo (Ctrl+Y)"
							aria-label="Redo ({redoStack.length})"
							class="inline-flex cursor-pointer items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-semibold text-slate-700 transition hover:bg-white hover:shadow-xs disabled:cursor-not-allowed disabled:opacity-35"
						>
							<span aria-hidden="true">↪</span>
							<span class="hidden font-mono tabular-nums sm:inline">{redoStack.length}</span>
						</button>
					</div>

					<button
						type="button"
						onclick={() => mediaInputEl?.click()}
						class="inline-flex cursor-pointer items-center gap-1.5 rounded-xl border border-indigo-200 bg-indigo-50 px-2.5 py-1.5 text-xs font-semibold text-indigo-700 transition hover:bg-indigo-100"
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
						<span>{mediaFile ? 'Change Media' : 'Attach Media'}</span>
					</button>

					<button
						type="button"
						onclick={() => subInputEl?.click()}
						class="cursor-pointer rounded-xl border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700 transition hover:bg-slate-50"
					>
						Open
					</button>

					<button
						type="button"
						onclick={handleExport}
						title="Download {resolvedExportName}"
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
						<span class="hidden sm:inline">Export</span>
					</button>

					<button
						type="button"
						onclick={clearWorkspace}
						class="cursor-pointer rounded-xl border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs font-semibold text-slate-600 transition hover:border-red-200 hover:bg-red-50 hover:text-red-700"
					>
						Clear
					</button>
				</div>
			</div>

			<!-- Optional Media Preview + Interactive Waveform Timeline -->
			{#if mediaUrl}
				<div
					bind:this={playerSlotEl}
					style:min-height={isFloating && lastInlinePlayerHeight > 0
						? `${lastInlinePlayerHeight}px`
						: undefined}
				>
					<section
						bind:offsetHeight={playerSectionHeight}
						class="overflow-hidden rounded-2xl border {isFloating
							? 'fixed right-4 bottom-4 z-20 w-80 max-w-[calc(100vw-2rem)] border-indigo-300 bg-white/95 shadow-2xl ring-1 ring-indigo-900/10 backdrop-blur-sm sm:w-96'
							: 'border-slate-200 bg-white shadow-xs'}"
					>
						<div
							class="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 bg-slate-50/70 {isFloating
								? 'px-2.5 py-2'
								: 'px-3.5 py-2.5 sm:px-4'}"
						>
							<div class="flex min-w-0 flex-wrap items-center gap-2">
								<div class="inline-flex items-center gap-1">
									<button
										type="button"
										disabled={mediaError}
										onclick={() => seekToCue(currentTimeMs - 2000)}
										title="Back 2s (Alt+←)"
										class="cursor-pointer rounded-lg border border-slate-200 bg-white px-2 py-1 font-mono text-[11px] font-semibold text-slate-700 hover:bg-slate-100 disabled:opacity-40"
									>
										−2s
									</button>
									<button
										type="button"
										disabled={mediaError}
										onclick={togglePlayPause}
										title="Play / Pause (Space)"
										class="inline-flex cursor-pointer items-center gap-1 rounded-lg bg-indigo-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-indigo-700 disabled:opacity-40"
									>
										{#if isPlaying}
											<span>Pause</span>
										{:else}
											<span>Play</span>
										{/if}
									</button>
									<button
										type="button"
										disabled={mediaError}
										onclick={() => seekToCue(currentTimeMs + 2000)}
										title="Forward 2s (Alt+→)"
										class="cursor-pointer rounded-lg border border-slate-200 bg-white px-2 py-1 font-mono text-[11px] font-semibold text-slate-700 hover:bg-slate-100 disabled:opacity-40"
									>
										+2s
									</button>
								</div>

								<span
									class="rounded-md bg-white px-2 py-0.5 font-mono text-[11px] font-semibold text-slate-800 ring-1 ring-slate-200 tabular-nums"
								>
									{formatShortTime(currentTimeMs)}
									{#if mediaDurationMs > 0 && !isFloating}
										<span class="font-normal text-slate-400">
											/ {formatShortTime(mediaDurationMs)}
										</span>
									{/if}
								</span>

								{#if !isFloating}
									<span
										class="hidden max-w-48 truncate text-xs text-slate-500 md:inline"
										title={mediaFile?.name}
									>
										{mediaFile?.name}
									</span>
								{/if}
							</div>

							<div class="flex flex-wrap items-center gap-1.5 sm:gap-2">
								{#if isFloating}
									<button
										type="button"
										onclick={() => (floatPlayer = false)}
										title="Unpin floating preview (keeps media attached)"
										aria-label="Unpin floating preview"
										class="cursor-pointer rounded-lg border border-indigo-200 bg-white px-2.5 py-1 text-[11px] font-semibold text-indigo-700 shadow-xs transition hover:bg-indigo-50 hover:text-indigo-900"
									>
										Unpin
									</button>
								{:else}
									{#if selectedCueId && selectedCueNum !== null}
										<button
											type="button"
											onclick={() => {
												if (selectedCueId) void jumpToCueCard(selectedCueId);
											}}
											aria-label="Jump to selected cue #{selectedCueNum} in editor"
											title="Jump to selected cue #{selectedCueNum} in editor"
											class="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-violet-700/15 bg-violet-600 px-2.5 py-1 text-[11px] font-semibold text-white shadow-sm ring-2 ring-violet-500/25 transition hover:bg-violet-700"
										>
											<svg
												xmlns="http://www.w3.org/2000/svg"
												viewBox="0 0 24 24"
												fill="none"
												stroke="currentColor"
												stroke-width="2.2"
												stroke-linecap="round"
												stroke-linejoin="round"
												class="h-3.5 w-3.5 shrink-0"
												aria-hidden="true"
											>
												<path d="m12 12 7 2-3 1.5L14.5 19l-2.5-7Z" />
												<path d="M21 11V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h6" />
											</svg>
											<span>Selected</span>
											<span class="font-mono tabular-nums">#{selectedCueNum}</span>
										</button>
									{/if}
									{#if playingCueId}
										<button
											type="button"
											onclick={() => {
												if (playingCueId) void jumpToCueCard(playingCueId);
											}}
											aria-label="Locate active cue #{cueIndexMap.get(playingCueId) ?? ''} in editor"
											title="Locate active cue #{cueIndexMap.get(playingCueId) ?? ''} in editor"
											class="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-sky-700/15 bg-sky-600 px-2.5 py-1 text-[11px] font-semibold text-white shadow-sm ring-2 ring-sky-500/25 transition hover:bg-sky-700"
										>
											<svg
												xmlns="http://www.w3.org/2000/svg"
												viewBox="0 0 24 24"
												fill="none"
												stroke="currentColor"
												stroke-width="2.2"
												stroke-linecap="round"
												stroke-linejoin="round"
												class="h-3.5 w-3.5 shrink-0"
												aria-hidden="true"
											>
												<circle cx="12" cy="12" r="7" />
												<path d="M12 2v3M12 19v3M2 12h3M19 12h3" />
												<circle
													cx="12"
													cy="12"
													r="1.5"
													fill="currentColor"
													class={isPlaying ? 'animate-pulse' : ''}
												/>
											</svg>
											<span>Locate</span>
											<span class="font-mono tabular-nums">
												#{cueIndexMap.get(playingCueId) ?? ''}
											</span>
										</button>
									{/if}
									

									<label class="flex items-center gap-1 text-[11px] text-slate-600">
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
											{hideVideoFrame ? 'Show Video' : 'Hide Video'}
										</button>
									{/if}

									<div
										role="group"
										aria-label="Media player position"
										class="inline-flex items-center rounded-xl border border-indigo-300 bg-indigo-50/90 p-0.5 text-[11px] font-semibold shadow-xs ring-1 ring-indigo-500/15"
									>
										<button
											type="button"
											aria-pressed={!floatPlayer}
											onclick={() => (floatPlayer = false)}
											title="Normal position (scrolls with page)"
											class="cursor-pointer rounded-lg px-2.5 py-1 transition {!floatPlayer
												? 'bg-white text-slate-900 shadow-xs ring-1 ring-slate-200/80'
												: 'text-slate-600 hover:bg-white/60 hover:text-slate-900'}"
										>
											Normal
										</button>
										<button
											type="button"
											aria-pressed={floatPlayer}
											onclick={() => (floatPlayer = true)}
											title="Float compact mini-player in bottom-right corner when scrolled past"
											class="inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-2.5 py-1 transition {floatPlayer
												? 'bg-indigo-600 text-white shadow-sm ring-1 ring-indigo-700/20'
												: 'text-indigo-700 hover:bg-indigo-100 hover:text-indigo-900'}"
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
												<rect width="20" height="14" x="2" y="5" rx="2" />
												<rect width="8" height="5" x="12" y="12" rx="1" fill="currentColor" />
											</svg>
											<span>Float</span>
											{#if floatPlayer}
												<span
													class="h-1.5 w-1.5 rounded-full bg-emerald-300"
													aria-hidden="true"
												></span>
											{/if}
										</button>
									</div>

									<button
										type="button"
										aria-expanded={showShortcuts}
										onclick={() => (showShortcuts = !showShortcuts)}
										title="Keyboard shortcuts"
										class="cursor-pointer rounded-lg border px-2 py-1 text-[11px] font-semibold transition {showShortcuts
											? 'border-slate-900 bg-slate-900 text-white'
											: 'border-slate-200 bg-white text-slate-600 hover:bg-slate-100'}"
									>
										?
									</button>

									<button
										type="button"
										onclick={clearMedia}
										class="cursor-pointer rounded-lg px-2 py-1 text-[11px] font-semibold text-slate-500 hover:bg-red-50 hover:text-red-600"
									>
										Remove
									</button>
								{/if}
							</div>
						</div>

						{#if floatPlayer && !isFloating}
							<div
								class="flex flex-wrap items-center justify-between gap-2 border-b border-indigo-100 bg-indigo-50/80 px-3.5 py-1.5 text-[11px] text-indigo-800 sm:px-4"
							>
								<span class="inline-flex items-center gap-1.5 font-medium">
									<span class="h-2 w-2 shrink-0 rounded-full bg-emerald-500" aria-hidden="true"></span>
									Float mode is on — scroll down through your cues and this preview will float in the
									bottom-right corner.
								</span>
								<button
									type="button"
									onclick={() => (floatPlayer = false)}
									class="shrink-0 cursor-pointer font-semibold text-indigo-700 underline underline-offset-2 hover:text-indigo-950"
								>
									Turn off
								</button>
							</div>
						{/if}

						{#if showShortcuts && !isFloating}
							<div
								class="flex flex-wrap items-center gap-x-4 gap-y-1.5 border-b border-slate-100 bg-indigo-50/40 px-4 py-2 text-[11px] text-slate-600"
							>
								<span>
									<kbd
										class="rounded border border-slate-200 bg-white px-1.5 py-0.5 font-mono text-[10px] font-semibold"
									>
										Space
									</kbd>
									Play/Pause
								</span>
								<span>
									<kbd
										class="rounded border border-slate-200 bg-white px-1.5 py-0.5 font-mono text-[10px] font-semibold"
									>
										Shift+←/→
									</kbd>
									±0.5s
								</span>
								<span>
									<kbd
										class="rounded border border-slate-200 bg-white px-1.5 py-0.5 font-mono text-[10px] font-semibold"
									>
										Alt+←/→
									</kbd>
									±2s
								</span>
								<span>
									<kbd
										class="rounded border border-slate-200 bg-white px-1.5 py-0.5 font-mono text-[10px] font-semibold"
									>
										[
									</kbd>
									/
									<kbd
										class="rounded border border-slate-200 bg-white px-1.5 py-0.5 font-mono text-[10px] font-semibold"
									>
										]
									</kbd>
									Set selected cue In/Out
								</span>
								<span>
									<kbd
										class="rounded border border-slate-200 bg-white px-1.5 py-0.5 font-mono text-[10px] font-semibold"
									>
										Ctrl+Z/Y
									</kbd>
									Undo/Redo
								</span>
							</div>
						{/if}

						<div class={isFloating ? 'p-2.5' : 'p-3.5 sm:p-4'}>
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
										onseeking={(e) => {
											currentTimeMs = Math.round(e.currentTarget.currentTime * 1000);
										}}
										onseeked={(e) => {
											currentTimeMs = Math.round(e.currentTarget.currentTime * 1000);
										}}
										onerror={() => (mediaError = true)}
										class="mx-auto w-full object-contain {isFloating
											? 'max-h-44 sm:max-h-52'
											: 'max-h-64 sm:max-h-72'}"
									></video>

									{#if activeCueText}
										<div
											class="pointer-events-none absolute flex justify-center {isFloating
												? 'inset-x-2 bottom-11'
												: 'inset-x-4 bottom-12'}"
										>
											<p
												class="bg-black/75 text-center font-medium whitespace-pre-line text-white shadow-md backdrop-blur-[2px] {isFloating
													? 'max-w-full rounded-md px-2.5 py-1 text-xs leading-tight'
													: 'max-w-xl rounded-lg px-3.5 py-1.5 text-sm leading-snug'}"
											>
												{activeCueText}
											</p>
										</div>
									{/if}
								</div>

								{#if hideVideoFrame && activeCueText}
									<div class="rounded-xl bg-slate-900 px-3.5 py-2 text-center">
										<p class="text-sm leading-snug whitespace-pre-line text-white">
											{activeCueText}
										</p>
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
									onseeking={(e) => {
										currentTimeMs = Math.round(e.currentTarget.currentTime * 1000);
									}}
									onseeked={(e) => {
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

							{#if !isFloating}
								<div
									class={hideVideoFrame && !activeCueText && mediaKind === 'video' ? '' : 'mt-2.5'}
								>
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
							{/if}

							{#if isFloating}
								<div
									class="flex items-center justify-between gap-2 {hideVideoFrame &&
									!activeCueText &&
									mediaKind === 'video'
										? ''
										: 'mt-2'}"
								>
									<div class="flex min-w-0 flex-wrap items-center gap-1.5">
										{#if playingCueId}
											<button
												type="button"
												onclick={() => {
													if (playingCueId) void jumpToCueCard(playingCueId);
												}}
												aria-label="Locate active cue #{cueIndexMap.get(playingCueId) ?? ''} in editor"
												title="Locate active cue #{cueIndexMap.get(playingCueId) ?? ''} in editor"
												class="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-sky-700/15 bg-sky-600 px-2.5 py-1 text-[11px] font-semibold text-white shadow-sm ring-2 ring-sky-500/25 transition hover:bg-sky-700"
											>
												<svg
													xmlns="http://www.w3.org/2000/svg"
													viewBox="0 0 24 24"
													fill="none"
													stroke="currentColor"
													stroke-width="2.2"
													stroke-linecap="round"
													stroke-linejoin="round"
													class="h-3.5 w-3.5 shrink-0"
													aria-hidden="true"
												>
													<circle cx="12" cy="12" r="7" />
													<path d="M12 2v3M12 19v3M2 12h3M19 12h3" />
													<circle
														cx="12"
														cy="12"
														r="1.5"
														fill="currentColor"
														class={isPlaying ? 'animate-pulse' : ''}
													/>
												</svg>
												<span>Locate</span>
												<span class="font-mono tabular-nums">
													#{cueIndexMap.get(playingCueId) ?? ''}
												</span>
											</button>
										{/if}
										{#if selectedCueId && selectedCueNum !== null}
											<button
												type="button"
												onclick={() => {
													if (selectedCueId) void jumpToCueCard(selectedCueId);
												}}
												aria-label="Jump to selected cue #{selectedCueNum} in editor"
												title="Jump to selected cue #{selectedCueNum} in editor"
												class="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-violet-700/15 bg-violet-600 px-2.5 py-1 text-[11px] font-semibold text-white shadow-sm ring-2 ring-violet-500/25 transition hover:bg-violet-700"
											>
												<svg
													xmlns="http://www.w3.org/2000/svg"
													viewBox="0 0 24 24"
													fill="none"
													stroke="currentColor"
													stroke-width="2.2"
													stroke-linecap="round"
													stroke-linejoin="round"
													class="h-3.5 w-3.5 shrink-0"
													aria-hidden="true"
												>
													<path d="m12 12 7 2-3 1.5L14.5 19l-2.5-7Z" />
													<path d="M21 11V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h6" />
												</svg>
												<span>Selected</span>
												<span class="font-mono tabular-nums">#{selectedCueNum}</span>
											</button>
										{/if}
									</div>
									<button
										type="button"
										onclick={() => window.scrollTo({ top: 0, behavior: 'smooth' })}
										title="Scroll back to full player & waveform"
										class="ml-auto shrink-0 cursor-pointer rounded-lg border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] font-semibold text-slate-600 hover:bg-slate-100 hover:text-slate-900"
									>
										↑ Top
									</button>
								</div>
							{/if}
						</div>
					</section>
				</div>
			{/if}

			<!-- Sync & Cleanup Toolbar + Export Panel -->
			<div class="grid grid-cols-1 items-start gap-3.5 lg:grid-cols-12">
				<!-- Left: Tools Card -->
				<section
					class="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xs lg:col-span-8"
				>
					<div
						class="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-3.5 py-2.5 sm:px-4"
					>
						<div class="flex flex-wrap gap-1 rounded-xl bg-slate-100 p-1">
							<button
								type="button"
								onclick={() => selectToolTab('shift')}
								class="cursor-pointer rounded-lg px-3 py-1 text-xs font-semibold transition {activeToolTab ===
									'shift' && showToolsPanel
									? 'bg-white text-slate-900 shadow-xs'
									: 'text-slate-600 hover:text-slate-900'}"
							>
								Shift
							</button>
							<button
								type="button"
								onclick={() => selectToolTab('drift')}
								class="cursor-pointer rounded-lg px-3 py-1 text-xs font-semibold transition {activeToolTab ===
									'drift' && showToolsPanel
									? 'bg-white text-slate-900 shadow-xs'
									: 'text-slate-600 hover:text-slate-900'}"
							>
								Drift Sync
							</button>
							<button
								type="button"
								onclick={() => selectToolTab('fps')}
								class="cursor-pointer rounded-lg px-3 py-1 text-xs font-semibold transition {activeToolTab ===
									'fps' && showToolsPanel
									? 'bg-white text-slate-900 shadow-xs'
									: 'text-slate-600 hover:text-slate-900'}"
							>
								FPS Convert
							</button>
							<button
								type="button"
								onclick={() => selectToolTab('find')}
								class="inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-3 py-1 text-xs font-semibold transition {activeToolTab ===
									'find' && showToolsPanel
									? 'bg-white text-slate-900 shadow-xs'
									: 'text-slate-600 hover:text-slate-900'}"
							>
								<span>Find &amp; Replace</span>
								{#if findQuery}
									<span class="h-1.5 w-1.5 rounded-full bg-indigo-600" aria-hidden="true"></span>
								{/if}
							</button>
							<button
								type="button"
								onclick={() => selectToolTab('cleanup')}
								class="inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-3 py-1 text-xs font-semibold transition {activeToolTab ===
									'cleanup' && showToolsPanel
									? 'bg-white text-slate-900 shadow-xs'
									: 'text-slate-600 hover:text-slate-900'}"
							>
								<span>Quick Fixes</span>
								{#if totalErrors > 0}
									<span class="h-1.5 w-1.5 rounded-full bg-red-500" aria-hidden="true"></span>
								{:else if showReadabilityWarnings && totalWarnings > 0}
									<span class="h-1.5 w-1.5 rounded-full bg-amber-500" aria-hidden="true"></span>
								{/if}
							</button>
						</div>

						<button
							type="button"
							aria-expanded={showToolsPanel}
							onclick={() => (showToolsPanel = !showToolsPanel)}
							class="inline-flex cursor-pointer items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-semibold text-slate-500 transition hover:bg-slate-100 hover:text-slate-800"
						>
							<span>{showToolsPanel ? 'Hide' : 'Show'}</span>
							<svg
								xmlns="http://www.w3.org/2000/svg"
								viewBox="0 0 24 24"
								fill="none"
								stroke="currentColor"
								stroke-width="2"
								stroke-linecap="round"
								stroke-linejoin="round"
								class="h-3 w-3 transition-transform {showToolsPanel ? 'rotate-180' : ''}"
								aria-hidden="true"
							>
								<path d="m6 9 6 6 6-6" />
							</svg>
						</button>
					</div>

					{#if showToolsPanel}
						<div class="p-3.5 sm:p-4">
							{#if activeToolTab === 'shift'}
								<p class="mb-3 text-[11px] text-slate-500">
									Shift every cue earlier (negative ms) or later (positive ms) in one step.
								</p>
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
											class="w-36 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 font-mono text-xs text-slate-900 focus:border-indigo-500 focus:outline-none"
										/>
									</div>
									<button
										type="button"
										onclick={() => applyGlobalShift(shiftMsInput)}
										class="cursor-pointer rounded-xl bg-indigo-600 px-3.5 py-1.5 text-xs font-semibold text-white shadow-xs transition hover:bg-indigo-700"
									>
										Apply Shift
									</button>
								</div>

								<div class="mt-3 flex flex-wrap items-center gap-1.5">
									<span
										class="mr-0.5 text-[10px] font-semibold tracking-wide text-slate-400 uppercase"
									>
										Nudge:
									</span>
									{#each [-1000, -500, -100, 100, 500, 1000] as step (step)}
										<button
											type="button"
											onclick={() => applyGlobalShift(step)}
											class="cursor-pointer rounded-lg border px-2.5 py-1 font-mono text-[11px] font-medium transition {step <
											0
												? 'border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100'
												: 'border-indigo-200 bg-indigo-50/50 text-indigo-700 hover:bg-indigo-100/70'}"
										>
											{step > 0 ? `+${step}` : step}ms
										</button>
									{/each}
								</div>
							{:else if activeToolTab === 'drift'}
								<p class="mb-3 text-[11px] text-slate-500">
									Align one early cue and one late cue to fix subtitles that gradually drift out of
									sync.
								</p>
								<div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
									<div class="space-y-1.5 rounded-xl border border-slate-200/80 bg-slate-50/70 p-3">
										<label for="drift-a" class="block text-[11px] font-semibold text-slate-700">
											Point A (early cue)
										</label>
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

									<div class="space-y-1.5 rounded-xl border border-slate-200/80 bg-slate-50/70 p-3">
										<label for="drift-b" class="block text-[11px] font-semibold text-slate-700">
											Point B (late cue)
										</label>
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
										onclick={handleApplyDrift}
										class="cursor-pointer rounded-xl bg-indigo-600 px-3.5 py-1.5 text-xs font-semibold text-white shadow-xs transition hover:bg-indigo-700"
									>
										Apply Drift Sync
									</button>
								</div>
							{:else if activeToolTab === 'fps'}
								<p class="mb-3 text-[11px] text-slate-500">
									Rescale timing accurately when subtitle and video frame rates differ (e.g. 23.976
									vs 25 fps).
								</p>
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
												class="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900 focus:border-indigo-500 focus:outline-none"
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
												class="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900 focus:border-indigo-500 focus:outline-none"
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
											class="cursor-pointer rounded-xl border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
										>
											Sort by Time
										</button>
										<button
											type="button"
											onclick={handleFixOverlaps}
											class="cursor-pointer rounded-xl border border-amber-300 bg-amber-50 px-3 py-1.5 text-xs font-semibold text-amber-800 hover:bg-amber-100"
										>
											Fix Overlaps (50 ms)
										</button>
										<button
											type="button"
											onclick={handleAutoBalance}
											class="cursor-pointer rounded-xl border border-indigo-200 bg-indigo-50 px-3 py-1.5 text-xs font-semibold text-indigo-700 hover:bg-indigo-100"
										>
											Balance Lines (≤{thresholds.maxCharsPerLine} CPL)
										</button>
										<button
											type="button"
											onclick={handleExtendShortCues}
											class="cursor-pointer rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-1.5 text-xs font-semibold text-emerald-800 hover:bg-emerald-100"
										>
											Extend Short (&lt;{thresholds.minDurationMs} ms)
										</button>
										<button
											type="button"
											onclick={handleStripTags}
											class="cursor-pointer rounded-xl border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
										>
											Strip Tags (&lt;i&gt;, &lt;b&gt;, &#123;\...&#125;)
										</button>
									</div>

									<!-- Collapsible QA Thresholds -->
									<div class="overflow-hidden rounded-xl border border-slate-200 bg-slate-50/60">
										<button
											type="button"
											aria-expanded={showQaThresholds}
											aria-controls="qa-threshold-drawer"
											onclick={() => (showQaThresholds = !showQaThresholds)}
											class="flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-2 text-left transition hover:bg-slate-100/70"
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
												class="inline-flex shrink-0 items-center gap-1 rounded-lg bg-white px-2 py-1 text-[10px] font-semibold text-slate-600 ring-1 ring-slate-200"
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
												class="space-y-2.5 border-t border-slate-200/80 bg-white p-3"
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

				<!-- Right: Compact Export Panel -->
				<section
					class="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xs lg:col-span-4"
				>
					<div class="p-3.5 sm:p-4">
						<div class="flex items-center justify-between gap-2">
							<h2 class="text-xs font-bold tracking-wide text-slate-600 uppercase">
								Export Subtitle
							</h2>
							<div class="inline-flex rounded-lg bg-slate-100 p-0.5 text-[11px] font-semibold">
								<button
									type="button"
									onclick={() => (exportFormat = 'srt')}
									class="cursor-pointer rounded-md px-2.5 py-0.5 transition {exportFormat ===
									'srt'
										? 'bg-white text-slate-900 shadow-xs'
										: 'text-slate-600 hover:text-slate-900'}"
								>
									.SRT
								</button>
								<button
									type="button"
									onclick={() => (exportFormat = 'vtt')}
									class="cursor-pointer rounded-md px-2.5 py-0.5 transition {exportFormat ===
									'vtt'
										? 'bg-white text-slate-900 shadow-xs'
										: 'text-slate-600 hover:text-slate-900'}"
								>
									.VTT
								</button>
							</div>
						</div>

						<div class="mt-2.5">
							<label for="export-name" class="mb-1 block text-[11px] font-medium text-slate-600">
								Filename <span class="text-slate-400">(.{exportFormat} added automatically)</span>
							</label>
							<input
								id="export-name"
								type="text"
								bind:value={exportBaseName}
								class="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900 focus:border-indigo-500 focus:outline-none"
							/>
						</div>

						<div class="mt-3 flex gap-2">
							<button
								type="button"
								onclick={handleExport}
								class="inline-flex flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-xl bg-emerald-600 px-3 py-2 text-xs font-semibold text-white shadow-xs transition hover:bg-emerald-700"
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
								<span class="truncate">Download .{exportFormat.toUpperCase()}</span>
							</button>
							<button
								type="button"
								onclick={() => void handleCopyExport()}
								class="cursor-pointer rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-700 transition hover:bg-slate-50"
								title="Copy formatted subtitle output"
							>
								Copy
							</button>
						</div>
					</div>

					<!-- Collapsible Encoding Options -->
					<div class="border-t border-slate-100">
						<button
							type="button"
							aria-expanded={showExportAdvanced}
							aria-controls="export-encoding-options"
							onclick={() => (showExportAdvanced = !showExportAdvanced)}
							class="flex w-full cursor-pointer items-center justify-between gap-2 px-3.5 py-2 text-left transition sm:px-4 {showExportAdvanced
								? 'hover:bg-slate-50'
								: 'bg-slate-50/70 hover:bg-slate-100/80'}"
						>
							<span class="text-[11px] font-semibold text-slate-600">Options</span>
							<span class="inline-flex items-center gap-1.5 text-[11px] font-medium text-slate-500">
								<span class="font-mono">{exportEncodingSummary}</span>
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
								class="flex flex-wrap gap-x-4 gap-y-2 border-t border-slate-100 px-3.5 py-2.5 text-[11px] text-slate-600 sm:px-4"
							>
								<label class="flex cursor-pointer items-center gap-1.5">
									<input
										type="checkbox"
										bind:checked={exportCrlf}
										class="h-3.5 w-3.5 rounded text-indigo-600"
									/>
									<span>CRLF line endings</span>
								</label>
								<label class="flex cursor-pointer items-center gap-1.5">
									<input
										type="checkbox"
										bind:checked={exportBom}
										class="h-3.5 w-3.5 rounded text-indigo-600"
									/>
									<span>Include UTF-8 BOM</span>
								</label>
							</div>
						{/if}
					</div>
				</section>
			</div>

			<!-- Filter & Search Bar -->
			<div
				class="flex flex-wrap items-center justify-between gap-2.5 rounded-2xl border border-slate-200 bg-white px-3.5 py-2.5 shadow-xs sm:px-4"
			>
				<div class="flex flex-wrap items-center gap-1.5">
					<button
						type="button"
						onclick={() => (filterMode = 'all')}
						class="cursor-pointer rounded-lg px-2.5 py-1 text-xs font-semibold transition {filterMode ===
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
							class="cursor-pointer rounded-lg px-2.5 py-1 text-xs font-semibold transition {filterMode ===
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
							class="cursor-pointer rounded-lg px-2.5 py-1 text-xs font-semibold transition {filterMode ===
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
							class="cursor-pointer rounded-lg px-2.5 py-1 text-xs font-semibold transition {filterMode ===
							'warnings'
								? 'bg-amber-600 text-white'
								: 'bg-amber-50 text-amber-800 hover:bg-amber-100'}"
						>
							Warnings ({cuesWithWarningsCount})
						</button>
					{/if}
				</div>

				<div
					class="flex w-full flex-wrap items-center justify-between gap-2.5 sm:w-auto sm:justify-end"
				>
					<button
						type="button"
						role="switch"
						aria-checked={showReadabilityWarnings}
						onclick={() => setReadabilityWarnings(!showReadabilityWarnings)}
						title="Toggle optional readability warnings (duration, CPS, line width, line count)"
						class="inline-flex shrink-0 cursor-pointer items-center gap-2 rounded-lg text-xs font-medium text-slate-600 transition hover:text-slate-900 focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-2 focus-visible:outline-none"
					>
						<span>Readability check</span>
						<span
							class="inline-flex h-5 w-9 shrink-0 items-center rounded-full p-0.5 transition-colors {showReadabilityWarnings
								? 'bg-indigo-600'
								: 'bg-slate-200'}"
							aria-hidden="true"
						>
							<span
								class="h-4 w-4 rounded-full bg-white shadow-xs transition-transform {showReadabilityWarnings
									? 'translate-x-4'
									: 'translate-x-0'}"
							></span>
						</span>
					</button>

					<span class="hidden h-5 w-px bg-slate-200 sm:block" aria-hidden="true"></span>

					<div class="relative min-w-44 flex-1 sm:w-64 sm:flex-none">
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
							placeholder="Filter dialogue..."
							class="w-full rounded-xl border border-slate-300 bg-slate-50/60 py-1.5 pr-7 pl-8 text-xs text-slate-900 focus:border-indigo-500 focus:bg-white focus:outline-none"
						/>
						{#if searchQuery}
							<button
								type="button"
								onclick={() => (searchQuery = '')}
								aria-label="Clear search"
								class="absolute top-1/2 right-2 -translate-y-1/2 cursor-pointer text-[11px] font-bold text-slate-400 hover:text-slate-700"
							>
								✕
							</button>
						{/if}
					</div>
				</div>
			</div>

			<!-- Cue Editor List -->
			<div class="space-y-2">
				{#if displayedCues.length === 0}
					<div
						class="rounded-2xl border border-slate-200 bg-white px-4 py-10 text-center text-xs text-slate-500"
					>
						<p>No cues match your current filter.</p>
						{#if filterMode !== 'all' || searchQuery}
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
					{#each displayedCueCards as row (row.cue.id)}
						<div
							id="cue-card-{row.cue.id}"
							aria-current={row.isPlayingCue ? 'true' : undefined}
							class="rounded-2xl border border-l-4 p-3 transition-all duration-150 {highlightedCueId ===
							row.cue.id
								? 'border-sky-400 border-l-sky-600 bg-sky-50/70 shadow-sm ring-2 ring-sky-500/40 ring-offset-1'
								: row.isPlayingCue
									? 'border-indigo-400 border-l-indigo-600 bg-indigo-50 shadow-md ring-2 ring-indigo-500/35'
									: row.isSelected
										? 'border-indigo-200 border-l-indigo-400 bg-white shadow-xs'
										: row.hasError
											? 'border-red-200 border-l-red-500 bg-red-50/20 shadow-xs'
											: row.cueIssues.length > 0
												? 'border-amber-200 border-l-amber-400 bg-amber-50/15 shadow-xs'
												: 'border-slate-200 border-l-slate-200 bg-white shadow-xs hover:border-slate-300'}"
						>
							<div class="flex flex-col gap-2.5 md:flex-row md:items-start">
								<!-- Index & Timings -->
								<div class="flex shrink-0 flex-col gap-1.5 md:w-52">
									<div class="flex flex-wrap items-center justify-between gap-1.5">
										<div class="flex items-center gap-1.5">
											<button
												type="button"
												onclick={() => {
													selectedCueId = row.cue.id;
													if (mediaUrl) seekToCue(row.cue.startMs);
												}}
												class="inline-flex cursor-pointer items-center gap-1 rounded-lg px-2 py-0.5 font-mono text-[11px] font-bold transition {row.isPlayingCue
													? 'bg-indigo-600 text-white shadow-xs ring-2 ring-indigo-500/30'
													: 'bg-slate-100 text-slate-700 hover:bg-indigo-100 hover:text-indigo-700'}"
												title={mediaUrl ? 'Select & seek media to this cue' : 'Select cue'}
											>
												{#if mediaUrl}
													<span aria-hidden="true" class="text-[9px]">▶</span>
												{/if}
												<span>#{row.posNum}</span>
											</button>

											{#if row.isPlayingCue}
												<span
													class="inline-flex items-center gap-1 rounded-full bg-indigo-600/10 px-1.5 py-0.5 text-[9px] font-bold tracking-wide text-indigo-700 uppercase ring-1 ring-indigo-600/20 ring-inset"
												>
													<span
														class="h-1.5 w-1.5 rounded-full bg-indigo-600 {isPlaying
															? 'animate-pulse'
															: ''}"
														aria-hidden="true"
													></span>
													{isPlaying ? 'Playing' : 'Active'}
												</span>
											{/if}
										</div>

										<span class="shrink-0 font-mono text-[11px] text-slate-500 tabular-nums">
											{formatDuration(row.cue.endMs - row.cue.startMs)}
										</span>
									</div>

									<div class="flex items-center gap-1">
										<span
											class="w-6 shrink-0 text-[10px] font-semibold tracking-wide text-slate-400 uppercase"
										>
											In
										</span>
										<input
											type="text"
											aria-label="Cue #{row.posNum} start time"
											value={formatTimecode(row.cue.startMs, sourceFormat)}
											onfocus={() => beginCueEdit(row.cue.id)}
											onblur={(e) => finishCueEdit(row.cue.id, 'start', e.currentTarget.value)}
											onkeydown={(e) => {
												if (e.key === 'Enter') e.currentTarget.blur();
											}}
											class="w-full rounded-lg border px-2 py-1 font-mono text-[11px] text-slate-800 focus:border-indigo-500 focus:bg-white focus:outline-none {row.isPlayingCue
												? 'border-indigo-300 bg-white'
												: 'border-slate-300 bg-slate-50/40'}"
										/>
										{#if mediaUrl}
											<button
												type="button"
												onclick={() => setCueTimeFromPlayer(row.cue.id, 'start')}
												class="shrink-0 cursor-pointer rounded-lg border border-slate-200 bg-slate-50 px-1.5 py-1 text-[10px] font-semibold text-slate-600 hover:border-indigo-300 hover:bg-indigo-50 hover:text-indigo-700"
												title="Set start from player ([)"
											>
												Set
											</button>
										{/if}
									</div>

									<div class="flex items-center gap-1">
										<span
											class="w-6 shrink-0 text-[10px] font-semibold tracking-wide text-slate-400 uppercase"
										>
											Out
										</span>
										<input
											type="text"
											aria-label="Cue #{row.posNum} end time"
											value={formatTimecode(row.cue.endMs, sourceFormat)}
											onfocus={() => beginCueEdit(row.cue.id)}
											onblur={(e) => finishCueEdit(row.cue.id, 'end', e.currentTarget.value)}
											onkeydown={(e) => {
												if (e.key === 'Enter') e.currentTarget.blur();
											}}
											class="w-full rounded-lg border px-2 py-1 font-mono text-[11px] text-slate-800 focus:border-indigo-500 focus:bg-white focus:outline-none {row.isPlayingCue
												? 'border-indigo-300 bg-white'
												: 'border-slate-300 bg-slate-50/40'}"
										/>
										{#if mediaUrl}
											<button
												type="button"
												onclick={() => setCueTimeFromPlayer(row.cue.id, 'end')}
												class="shrink-0 cursor-pointer rounded-lg border border-slate-200 bg-slate-50 px-1.5 py-1 text-[10px] font-semibold text-slate-600 hover:border-indigo-300 hover:bg-indigo-50 hover:text-indigo-700"
												title="Set end from player (])"
											>
												Set
											</button>
										{/if}
									</div>
								</div>

								<!-- Textarea & QA Badges -->
								<div class="flex-1 space-y-1.5">
									<textarea
										rows="2"
										aria-label="Cue #{row.posNum} dialogue text"
										value={row.cue.text}
										onfocus={() => beginCueEdit(row.cue.id)}
										onblur={(e) => finishCueEdit(row.cue.id, 'text', e.currentTarget.value)}
										class="w-full resize-y rounded-xl border bg-white px-3 py-2 text-sm leading-snug text-slate-900 focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/15 focus:outline-none {row.isPlayingCue
											? 'border-indigo-400'
											: 'border-slate-300'}"
									></textarea>

									<div class="flex flex-wrap items-center justify-between gap-2">
										<div class="flex flex-wrap items-center gap-1.5 text-[10px] font-medium">
											<span
												class="rounded-md bg-slate-100 px-1.5 py-0.5 font-mono text-slate-600 tabular-nums"
											>
												{(statsMap.get(row.cue.id)?.cps ?? 0).toFixed(1)} CPS
											</span>
											<span
												class="rounded-md bg-slate-100 px-1.5 py-0.5 font-mono text-slate-600 tabular-nums"
											>
												{statsMap.get(row.cue.id)?.maxLineLength ?? 0} CPL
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

										<div class="flex flex-wrap items-center gap-1 text-[11px]">
											<button
												type="button"
												onclick={() => handleSplitCue(row.cue.id)}
												class="cursor-pointer rounded-lg px-2 py-0.5 font-medium text-slate-600 hover:bg-slate-100 hover:text-slate-900"
											>
												Split
											</button>
											{#if row.canMergeNext}
												<button
													type="button"
													onclick={() => handleMergeWithNext(row.cue.id)}
													class="cursor-pointer rounded-lg px-2 py-0.5 font-medium text-indigo-600 hover:bg-indigo-50"
													title="Merge with cue #{row.posNum + 1}"
												>
													Merge ↓
												</button>
											{/if}
											<button
												type="button"
												onclick={() => insertCueAfter(row.cue.id)}
												class="cursor-pointer rounded-lg px-2 py-0.5 font-medium text-slate-600 hover:bg-slate-100 hover:text-slate-900"
											>
												+ Below
											</button>
											<span class="mx-0.5 h-3.5 w-px bg-slate-200" aria-hidden="true"></span>
											<button
												type="button"
												onclick={() => deleteCue(row.cue.id)}
												class="cursor-pointer rounded-lg px-2 py-0.5 font-medium text-slate-400 transition hover:bg-red-50 hover:text-red-600"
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
								class="cursor-pointer rounded-xl border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-700 shadow-xs hover:bg-slate-50"
							>
								Show {Math.min(RENDER_STEP, filteredCues.length - displayedCues.length)} more ({filteredCues.length -
									displayedCues.length} remaining)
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
		class="fixed bottom-4 z-40 flex max-w-sm items-center gap-3 rounded-xl border border-emerald-200 bg-white px-4 py-3 text-xs font-medium text-slate-800 shadow-lg ring-1 ring-slate-900/5 {isFloating
			? 'left-4'
			: 'right-4'}"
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
					class="cursor-pointer rounded-xl border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-700 transition hover:bg-slate-50"
				>
					Stay Here
				</button>
				<button
					type="button"
					onclick={confirmLeave}
					class="cursor-pointer rounded-xl bg-red-600 px-4 py-2 text-xs font-semibold text-white shadow-xs transition hover:bg-red-700"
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

			<!-- Modal Footer -->
			<div
				class="flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 bg-slate-50/60 px-5 py-3"
			>
				<button
					type="button"
					onclick={applyFilterFromInspector}
					class="cursor-pointer rounded-xl border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 transition hover:bg-slate-100"
				>
					Filter Editor List
				</button>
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
