/**
 * Zero-dependency Web Audio API waveform peak extractor with memory guards.
 */
import type { WaveformData } from '../types/subtitle';

/** Files above 60 MB wait for explicit user confirmation before decoding. */
export const WAVEFORM_AUTO_LIMIT_BYTES = 60 * 1024 * 1024;
/** Hard cap to avoid exhausting browser memory during decodeAudioData(). */
export const WAVEFORM_HARD_LIMIT_BYTES = 180 * 1024 * 1024;

function getAudioContextConstructor(): typeof AudioContext | null {
	if (typeof window === 'undefined') return null;
	const win = window as Window & { webkitAudioContext?: typeof AudioContext };
	return window.AudioContext ?? win.webkitAudioContext ?? null;
}

export async function extractWaveformPeaks(file: File): Promise<WaveformData> {
	if (file.size > WAVEFORM_HARD_LIMIT_BYTES) {
		throw new Error('File exceeds 180 MB safe limit for in-browser waveform decoding.');
	}

	const AudioCtx = getAudioContextConstructor();
	if (!AudioCtx) {
		throw new Error('Web Audio API is not supported in this browser.');
	}

	const arrayBuffer = await file.arrayBuffer();
	const audioContext = new AudioCtx();

	try {
		const buffer = await audioContext.decodeAudioData(arrayBuffer);
		const totalSamples = buffer.length;
		const channelCount = buffer.numberOfChannels;
		const durationMs = Math.round(buffer.duration * 1000);

		if (totalSamples === 0 || channelCount === 0 || durationMs <= 0) {
			return { peaks: new Float32Array(0), durationMs, channels: channelCount };
		}

		// ~80 peaks/second capped at 60k peaks (~240 KB) keeps rendering crisp and lightweight
		const peakCount = Math.min(
			totalSamples,
			Math.min(60_000, Math.max(800, Math.ceil(buffer.duration * 80)))
		);
		const blockSize = totalSamples / peakCount;
		const peaks = new Float32Array(peakCount);

		const channels: Float32Array[] = [];
		for (let c = 0; c < channelCount; c++) {
			channels.push(buffer.getChannelData(c));
		}

		let globalMax = 0;
		for (let i = 0; i < peakCount; i++) {
			const start = Math.floor(i * blockSize);
			const end = Math.min(totalSamples, Math.max(start + 1, Math.floor((i + 1) * blockSize)));
			const stride = Math.max(1, Math.floor((end - start) / 64));

			let peak = 0;
			for (let s = start; s < end; s += stride) {
				let sum = 0;
				for (let c = 0; c < channelCount; c++) {
					sum += Math.abs(channels[c][s]);
				}
				const avg = sum / channelCount;
				if (avg > peak) peak = avg;
			}
			peaks[i] = peak;
			if (peak > globalMax) globalMax = peak;
		}

		if (globalMax > 0) {
			for (let i = 0; i < peakCount; i++) {
				peaks[i] /= globalMax;
			}
		}

		return { peaks, durationMs, channels: channelCount };
	} finally {
		await audioContext.close().catch(() => {});
	}
}
