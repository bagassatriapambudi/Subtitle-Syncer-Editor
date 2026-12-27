<script lang="ts">
	import { untrack } from 'svelte';
	import type { SubtitleCue } from '../types/subtitle';
	import { stripFormattingTags } from '../utils/subtitleOps';
	import { formatShortTime } from '../utils/timecode';

	interface Props {
		cues: SubtitleCue[];
		peaks: Float32Array | null;
		waveformLoading: boolean;
		waveformError: string | null;
		largeFileNotice?: { sizeLabel: string; canForce: boolean } | null;
		mediaDurationMs: number;
		currentTimeMs: number;
		selectedCueId: string | null;
		onForceDecode?: () => void;
		onSeek: (ms: number) => void;
		onSelectCue: (cueId: string) => void;
		onCueTimingCommit: (cueId: string, startMs: number, endMs: number) => void;
	}

	type DragMode = 'scrub' | 'move' | 'start' | 'end';

	interface DragState {
		mode: DragMode;
		cueId: string | null;
		startClientX: number;
		origStartMs: number;
		origEndMs: number;
		currStartMs: number;
		currEndMs: number;
		moved: boolean;
	}

	interface CueRect {
		cueId: string;
		x: number;
		w: number;
		y: number;
		h: number;
		origStartMs: number;
		origEndMs: number;
	}

	const RULER_H = 22;
	const CANVAS_H = 112;
	const TRACK_TOP = RULER_H + 6;
	const TRACK_H = CANVAS_H - RULER_H - 12;
	const MIN_CUE_DURATION_MS = 100;
	const EDGE_HIT_PX = 7;
	const ZOOM_STEPS = [20, 40, 60, 80, 120, 180, 260, 360];

	let {
		cues,
		peaks,
		waveformLoading,
		waveformError,
		largeFileNotice = null,
		mediaDurationMs,
		currentTimeMs,
		selectedCueId,
		onForceDecode,
		onSeek,
		onSelectCue,
		onCueTimingCommit
	}: Props = $props();

	let wrapperEl = $state<HTMLDivElement>();
	let canvasEl = $state<HTMLCanvasElement>();
	let containerWidth = $state(800);
	let pxPerSec = $state(80);
	let viewStartMs = $state(0);
	let followPlayhead = $state(true);
	let cursorStyle = $state<'pointer' | 'grab' | 'grabbing' | 'ew-resize'>('pointer');
	let dragState = $state<DragState | null>(null);

	// Non-reactive hit-test cache populated strictly inside draw()
	let cueRects: CueRect[] = [];

	let effectiveDurationMs = $derived.by(() => {
		let maxEnd = 0;
		for (const cue of cues) {
			if (cue.endMs > maxEnd) maxEnd = cue.endMs;
		}
		return Math.max(mediaDurationMs, maxEnd, currentTimeMs, 10_000);
	});

	let viewDurationMs = $derived(Math.max(1000, (containerWidth / pxPerSec) * 1000));
	let maxViewStartMs = $derived(Math.max(0, effectiveDurationMs - viewDurationMs));
	let clampedViewStartMs = $derived(Math.min(Math.max(0, viewStartMs), maxViewStartMs));

	let activeDragLabel = $derived.by(() => {
		if (!dragState || dragState.mode === 'scrub') return null;
		return `${formatShortTime(dragState.currStartMs)} → ${formatShortTime(dragState.currEndMs)}`;
	});

	// Keep canvas responsive to container width
	$effect(() => {
		if (!wrapperEl) return;
		const updateSize = () => {
			if (wrapperEl) {
				containerWidth = Math.max(200, Math.floor(wrapperEl.clientWidth));
			}
		};
		updateSize();
		const ro = new ResizeObserver(updateSize);
		ro.observe(wrapperEl);
		return () => ro.disconnect();
	});

	// Auto-scroll timeline window to follow playhead without causing reactive loops
	$effect(() => {
		const t = currentTimeMs;
		if (!followPlayhead) return;
		untrack(() => {
			if (dragState) return;
			const winStart = Math.min(Math.max(0, viewStartMs), maxViewStartMs);
			const winDur = viewDurationMs;
			const rightMargin = winDur * 0.12;
			if (t < winStart || t > winStart + winDur - rightMargin) {
				viewStartMs = Math.min(Math.max(0, t - winDur * 0.15), maxViewStartMs);
			}
		});
	});

	// Attach non-passive wheel listener for smooth zoom & horizontal pan
	$effect(() => {
		const el = canvasEl;
		if (!el) return;

		const handleWheel = (e: WheelEvent) => {
			if (e.ctrlKey || e.metaKey) {
				e.preventDefault();
				const rect = el.getBoundingClientRect();
				const cursorX = Math.max(0, Math.min(rect.width, e.clientX - rect.left));
				const anchorMs = clampedViewStartMs + (cursorX / pxPerSec) * 1000;
				const nextPxPerSec =
					e.deltaY < 0
						? Math.min(480, Math.round(pxPerSec * 1.25))
						: Math.max(10, Math.round(pxPerSec / 1.25));
				pxPerSec = nextPxPerSec;
				viewStartMs = Math.max(0, anchorMs - (cursorX / nextPxPerSec) * 1000);
			} else if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
				e.preventDefault();
				const deltaPx = Math.abs(e.deltaX) > 0 ? e.deltaX : e.deltaY;
				viewStartMs = Math.min(
					maxViewStartMs,
					Math.max(0, clampedViewStartMs + (deltaPx / pxPerSec) * 1000)
				);
			}
		};

		el.addEventListener('wheel', handleWheel, { passive: false });
		return () => el.removeEventListener('wheel', handleWheel);
	});

	// Draw visible viewport slice onto Canvas 2D
	$effect(() => {
		const canvas = canvasEl;
		if (!canvas) return;

		const width = containerWidth;
		const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
		const targetW = Math.round(width * dpr);
		const targetH = Math.round(CANVAS_H * dpr);

		if (canvas.width !== targetW || canvas.height !== targetH) {
			canvas.width = targetW;
			canvas.height = targetH;
		}

		const ctx = canvas.getContext('2d');
		if (!ctx) return;

		const winStart = clampedViewStartMs;
		const winDur = viewDurationMs;
		const winEnd = winStart + winDur;
		const pxPerMs = pxPerSec / 1000;
		const activeDrag = dragState;
		const activePeaks = peaks;
		const peakDuration = mediaDurationMs > 0 ? mediaDurationMs : effectiveDurationMs;
		const selId = selectedCueId;
		const playheadMs = currentTimeMs;

		ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
		ctx.clearRect(0, 0, width, CANVAS_H);

		// Background & ruler band
		ctx.fillStyle = '#0f172a';
		ctx.fillRect(0, 0, width, CANVAS_H);
		ctx.fillStyle = '#1e293b';
		ctx.fillRect(0, 0, width, RULER_H);

		// Ruler ticks
		const tickCandidates = [
			500, 1000, 2000, 5000, 10_000, 15_000, 30_000, 60_000, 120_000, 300_000
		];
		const tickStep =
			tickCandidates.find((step) => step * pxPerMs >= 72) ??
			tickCandidates[tickCandidates.length - 1];
		const firstTick = Math.ceil(winStart / tickStep) * tickStep;

		ctx.strokeStyle = '#475569';
		ctx.fillStyle = '#cbd5e1';
		ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, monospace';
		ctx.textBaseline = 'middle';

		for (let t = firstTick; t <= winEnd; t += tickStep) {
			const x = Math.round((t - winStart) * pxPerMs) + 0.5;
			ctx.beginPath();
			ctx.moveTo(x, RULER_H - 7);
			ctx.lineTo(x, RULER_H);
			ctx.stroke();
			ctx.fillText(formatShortTime(t), x + 4, RULER_H / 2);

			// Subtle vertical grid line
			ctx.strokeStyle = 'rgba(148, 163, 184, 0.08)';
			ctx.beginPath();
			ctx.moveTo(x, RULER_H);
			ctx.lineTo(x, CANVAS_H);
			ctx.stroke();
			ctx.strokeStyle = '#475569';
		}

		// Centerline
		const centerY = TRACK_TOP + TRACK_H / 2;
		ctx.strokeStyle = 'rgba(148, 163, 184, 0.22)';
		ctx.beginPath();
		ctx.moveTo(0, centerY);
		ctx.lineTo(width, centerY);
		ctx.stroke();

		// Waveform bars
		if (activePeaks && activePeaks.length > 0 && peakDuration > 0) {
			ctx.fillStyle = 'rgba(129, 140, 248, 0.55)';
			const maxHalfH = TRACK_H * 0.44;
			const barStep = 2;
			for (let x = 0; x < width; x += barStep) {
				const t0 = winStart + x / pxPerMs;
				const t1 = winStart + (x + barStep) / pxPerMs;
				if (t0 >= peakDuration || t1 <= 0) continue;

				const i0 = Math.max(0, Math.floor((t0 / peakDuration) * activePeaks.length));
				const i1 = Math.min(
					activePeaks.length - 1,
					Math.floor((t1 / peakDuration) * activePeaks.length)
				);
				let maxVal = 0;
				for (let k = i0; k <= i1; k++) {
					if (activePeaks[k] > maxVal) maxVal = activePeaks[k];
				}
				const halfH = Math.max(1, maxVal * maxHalfH);
				ctx.fillRect(x, centerY - halfH, 1.5, halfH * 2);
			}
		}

		// Visible cues with basic overlap lane stacking
		const visible = cues
			.map((cue) => {
				const isDraggingThis = activeDrag && activeDrag.cueId === cue.id;
				const startMs = isDraggingThis ? activeDrag.currStartMs : cue.startMs;
				const endMs = isDraggingThis ? activeDrag.currEndMs : cue.endMs;
				return { cue, startMs, endMs };
			})
			.filter((item) => item.endMs >= winStart && item.startMs <= winEnd)
			.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);

		const rects: CueRect[] = [];
		let lane0End = -1;
		let lane1End = -1;
		const laneH = (TRACK_H - 6) / 2;

		ctx.font = '11px system-ui, -apple-system, sans-serif';
		ctx.textBaseline = 'middle';

		for (let i = 0; i < visible.length; i++) {
			const { cue, startMs, endMs } = visible[i];
			const x = (startMs - winStart) * pxPerMs;
			const rawW = (endMs - startMs) * pxPerMs;
			const w = Math.max(6, rawW);
			const overlapsPrev = startMs < lane0End;

			let lane = 0;
			let y = TRACK_TOP + 2;
			let h = TRACK_H - 4;

			if (overlapsPrev && startMs >= lane1End) {
				lane = 1;
				y = TRACK_TOP + laneH + 4;
				h = laneH;
				lane1End = Math.max(lane1End, endMs);
			} else if (overlapsPrev) {
				lane = 1;
				y = TRACK_TOP + laneH + 4;
				h = laneH;
				lane1End = Math.max(lane1End, endMs);
			} else {
				const overlapsNext = i < visible.length - 1 && visible[i + 1].startMs < endMs;
				if (overlapsNext) {
					y = TRACK_TOP + 2;
					h = laneH;
				}
				lane0End = Math.max(lane0End, endMs);
			}

			const isSelected = cue.id === selId;
			const isOverlapping = lane === 1;

			if (isSelected) {
				ctx.fillStyle = 'rgba(79, 70, 229, 0.58)';
				ctx.strokeStyle = '#a5b4fc';
			} else if (isOverlapping) {
				ctx.fillStyle = 'rgba(220, 38, 38, 0.42)';
				ctx.strokeStyle = '#fca5a5';
			} else {
				ctx.fillStyle = 'rgba(16, 185, 129, 0.34)';
				ctx.strokeStyle = '#6ee7b7';
			}

			ctx.lineWidth = isSelected ? 1.5 : 1;
			ctx.fillRect(x, y, w, h);
			ctx.strokeRect(x + 0.5, y + 0.5, Math.max(1, w - 1), h - 1);

			// Resize handles when wide enough
			if (w >= 18) {
				ctx.fillStyle = isSelected ? '#e0e7ff' : isOverlapping ? '#fecaca' : '#d1fae5';
				ctx.fillRect(x + 1, y + 3, 2, h - 6);
				ctx.fillRect(x + w - 3, y + 3, 2, h - 6);
			}

			// Clipped dialogue snippet
			if (w >= 34) {
				const label = stripFormattingTags(cue.text).replace(/\n/g, ' ').trim();
				if (label) {
					ctx.save();
					ctx.beginPath();
					ctx.rect(x + 5, y, Math.max(0, w - 10), h);
					ctx.clip();
					ctx.fillStyle = '#f8fafc';
					ctx.fillText(label, x + 6, y + h / 2);
					ctx.restore();
				}
			}

			rects.push({
				cueId: cue.id,
				x,
				w,
				y,
				h,
				origStartMs: cue.startMs,
				origEndMs: cue.endMs
			});
		}

		cueRects = rects;

		// Playhead
		if (playheadMs >= winStart && playheadMs <= winEnd) {
			const px = (playheadMs - winStart) * pxPerMs;
			ctx.strokeStyle = '#f43f5e';
			ctx.lineWidth = 1.5;
			ctx.beginPath();
			ctx.moveTo(px, 0);
			ctx.lineTo(px, CANVAS_H);
			ctx.stroke();

			ctx.fillStyle = '#f43f5e';
			ctx.beginPath();
			ctx.moveTo(px - 5, 0);
			ctx.lineTo(px + 5, 0);
			ctx.lineTo(px, 7);
			ctx.closePath();
			ctx.fill();
		}
	});

	function hitTest(x: number, y: number): { rect: CueRect; mode: 'move' | 'start' | 'end' } | null {
		// Check topmost/latest rendered cue first
		for (let i = cueRects.length - 1; i >= 0; i--) {
			const r = cueRects[i];
			if (x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h) {
				if (r.w >= 20) {
					if (x <= r.x + EDGE_HIT_PX) return { rect: r, mode: 'start' };
					if (x >= r.x + r.w - EDGE_HIT_PX) return { rect: r, mode: 'end' };
				}
				return { rect: r, mode: 'move' };
			}
		}
		return null;
	}

	function msAtClientX(clientX: number): number {
		if (!canvasEl) return 0;
		const rect = canvasEl.getBoundingClientRect();
		const x = Math.max(0, Math.min(rect.width, clientX - rect.left));
		return Math.max(0, Math.round(clampedViewStartMs + (x / pxPerSec) * 1000));
	}

	function handlePointerDown(e: PointerEvent) {
		if (!canvasEl || e.button !== 0) return;
		const bounds = canvasEl.getBoundingClientRect();
		const x = e.clientX - bounds.left;
		const y = e.clientY - bounds.top;

		canvasEl.setPointerCapture(e.pointerId);

		if (y >= RULER_H) {
			const hit = hitTest(x, y);
			if (hit) {
				onSelectCue(hit.rect.cueId);
				cursorStyle = hit.mode === 'move' ? 'grabbing' : 'ew-resize';
				dragState = {
					mode: hit.mode,
					cueId: hit.rect.cueId,
					startClientX: e.clientX,
					origStartMs: hit.rect.origStartMs,
					origEndMs: hit.rect.origEndMs,
					currStartMs: hit.rect.origStartMs,
					currEndMs: hit.rect.origEndMs,
					moved: false
				};
				return;
			}
		}

		// Otherwise scrub playhead
		dragState = {
			mode: 'scrub',
			cueId: null,
			startClientX: e.clientX,
			origStartMs: 0,
			origEndMs: 0,
			currStartMs: 0,
			currEndMs: 0,
			moved: false
		};
		onSeek(msAtClientX(e.clientX));
	}

	function handlePointerMove(e: PointerEvent) {
		if (!canvasEl) return;

		if (!dragState) {
			const bounds = canvasEl.getBoundingClientRect();
			const x = e.clientX - bounds.left;
			const y = e.clientY - bounds.top;
			if (y < RULER_H) {
				cursorStyle = 'pointer';
				return;
			}
			const hit = hitTest(x, y);
			if (!hit) {
				cursorStyle = 'pointer';
			} else {
				cursorStyle = hit.mode === 'move' ? 'grab' : 'ew-resize';
			}
			return;
		}

		if (dragState.mode === 'scrub') {
			onSeek(msAtClientX(e.clientX));
			return;
		}

		const deltaPx = e.clientX - dragState.startClientX;
		const deltaMs = Math.round((deltaPx / pxPerSec) * 1000);
		if (Math.abs(deltaPx) > 2) dragState.moved = true;

		if (dragState.mode === 'move') {
			const duration = Math.max(MIN_CUE_DURATION_MS, dragState.origEndMs - dragState.origStartMs);
			const nextStart = Math.max(0, dragState.origStartMs + deltaMs);
			dragState = {
				...dragState,
				currStartMs: nextStart,
				currEndMs: nextStart + duration
			};
		} else if (dragState.mode === 'start') {
			const nextStart = Math.min(
				dragState.origEndMs - MIN_CUE_DURATION_MS,
				Math.max(0, dragState.origStartMs + deltaMs)
			);
			dragState = { ...dragState, currStartMs: nextStart };
		} else if (dragState.mode === 'end') {
			const nextEnd = Math.max(
				dragState.origStartMs + MIN_CUE_DURATION_MS,
				dragState.origEndMs + deltaMs
			);
			dragState = { ...dragState, currEndMs: nextEnd };
		}
	}

	function handlePointerUp(e: PointerEvent) {
		if (!canvasEl || !dragState) return;
		if (canvasEl.hasPointerCapture(e.pointerId)) {
			canvasEl.releasePointerCapture(e.pointerId);
		}

		const finished = dragState;
		dragState = null;
		cursorStyle = 'pointer';

		if (
			finished.mode !== 'scrub' &&
			finished.cueId &&
			finished.moved &&
			(finished.currStartMs !== finished.origStartMs || finished.currEndMs !== finished.origEndMs)
		) {
			onCueTimingCommit(finished.cueId, finished.currStartMs, finished.currEndMs);
		}
	}

	function zoomIn() {
		const next = ZOOM_STEPS.find((z) => z > pxPerSec) ?? Math.min(480, pxPerSec + 60);
		const centerMs = clampedViewStartMs + viewDurationMs / 2;
		pxPerSec = next;
		viewStartMs = Math.max(0, centerMs - (containerWidth / next) * 500);
	}

	function zoomOut() {
		const reversed = [...ZOOM_STEPS].reverse();
		const next = reversed.find((z) => z < pxPerSec) ?? Math.max(10, Math.round(pxPerSec / 1.5));
		const centerMs = clampedViewStartMs + viewDurationMs / 2;
		pxPerSec = next;
		viewStartMs = Math.max(0, centerMs - (containerWidth / next) * 500);
	}

	function zoomFit() {
		const sec = Math.max(1, effectiveDurationMs / 1000);
		pxPerSec = Math.max(10, Math.min(360, containerWidth / sec));
		viewStartMs = 0;
	}
</script>

<div class="mt-3 rounded-lg border border-slate-200 bg-slate-900/5 p-2.5">
	<div class="mb-2 flex flex-wrap items-center justify-between gap-2 text-[11px]">
		<div class="flex flex-wrap items-center gap-2 text-slate-600">
			<span class="font-semibold text-slate-800">Waveform Timeline</span>
			{#if waveformLoading}
				<span class="rounded bg-indigo-50 px-2 py-0.5 font-medium text-indigo-700">
					Decoding audio track...
				</span>
			{:else if activeDragLabel}
				<span class="rounded bg-indigo-600 px-2 py-0.5 font-mono font-semibold text-white">
					{activeDragLabel}
				</span>
			{:else if peaks && peaks.length > 0}
				<span class="text-slate-500">
					Drag cue body to move · Drag edges to trim · Click ruler to seek
				</span>
			{:else}
				<span class="text-slate-500">Drag cue blocks or click ruler to seek</span>
			{/if}
		</div>

		<div class="flex flex-wrap items-center gap-1.5">
			<label class="mr-1 flex cursor-pointer items-center gap-1 text-slate-600">
				<input
					type="checkbox"
					bind:checked={followPlayhead}
					class="h-3.5 w-3.5 rounded text-indigo-600"
				/>
				<span>Follow</span>
			</label>
			<button
				type="button"
				onclick={zoomOut}
				class="cursor-pointer rounded border border-slate-300 bg-white px-2 py-0.5 font-semibold text-slate-700 hover:bg-slate-50"
				title="Zoom out"
			>
				−
			</button>
			<span class="min-w-14 text-center font-mono text-slate-600 tabular-nums">
				{Math.round(pxPerSec)} px/s
			</span>
			<button
				type="button"
				onclick={zoomIn}
				class="cursor-pointer rounded border border-slate-300 bg-white px-2 py-0.5 font-semibold text-slate-700 hover:bg-slate-50"
				title="Zoom in"
			>
				+
			</button>
			<button
				type="button"
				onclick={zoomFit}
				class="cursor-pointer rounded border border-slate-300 bg-white px-2 py-0.5 font-semibold text-slate-700 hover:bg-slate-50"
			>
				Fit
			</button>
		</div>
	</div>

	{#if largeFileNotice}
		<div
			class="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-[11px] text-amber-800"
		>
			<span>
				Media is large ({largeFileNotice.sizeLabel}).
				{largeFileNotice.canForce
					? 'Auto-decode paused to keep browser memory light.'
					: 'Exceeds safe 180 MB in-browser waveform limit (cue timeline still works).'}
			</span>
			{#if largeFileNotice.canForce && onForceDecode}
				<button
					type="button"
					onclick={onForceDecode}
					class="cursor-pointer rounded bg-amber-600 px-2.5 py-0.5 font-semibold text-white hover:bg-amber-700"
				>
					Decode Waveform Anyway
				</button>
			{/if}
		</div>
	{/if}

	{#if waveformError}
		<div
			class="mb-2 rounded-md border border-red-200 bg-red-50 px-2.5 py-1.5 text-[11px] text-red-700"
		>
			{waveformError}
		</div>
	{/if}

	<div bind:this={wrapperEl} class="w-full overflow-hidden rounded-md ring-1 ring-slate-700/20">
		<canvas
			bind:this={canvasEl}
			aria-label="Interactive audio waveform and subtitle cue timeline"
			onpointerdown={handlePointerDown}
			onpointermove={handlePointerMove}
			onpointerup={handlePointerUp}
			onpointercancel={handlePointerUp}
			style="width: 100%; height: {CANVAS_H}px; cursor: {cursorStyle}; touch-action: none; display: block;"
		></canvas>
	</div>

	{#if maxViewStartMs > 0}
		<div class="mt-2 flex items-center gap-2">
			<span class="font-mono text-[10px] text-slate-500 tabular-nums">
				{formatShortTime(clampedViewStartMs)}
			</span>
			<input
				type="range"
				aria-label="Scroll waveform timeline"
				min={0}
				max={Math.ceil(maxViewStartMs)}
				step={50}
				value={Math.round(clampedViewStartMs)}
				oninput={(e) => {
					followPlayhead = false;
					viewStartMs = Number(e.currentTarget.value);
				}}
				class="h-1.5 flex-1 cursor-pointer accent-indigo-600"
			/>
			<span class="font-mono text-[10px] text-slate-500 tabular-nums">
				{formatShortTime(Math.min(effectiveDurationMs, clampedViewStartMs + viewDurationMs))}
			</span>
		</div>
	{/if}
</div>
