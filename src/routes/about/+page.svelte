<script lang="ts">
	import { resolve } from '$app/paths';
	import avatar from '#lib/assets/125743117.webp';

	interface DependencyCredit {
		name: string;
		role: string;
		description: string;
		license: string;
		url: string;
	}

	const developer = {
		bio: 'See me more here ↓',
		avatarUrl: avatar,
		githubUrl: 'https://github.com/bgst-p',
		linkedinUrl: 'https://www.linkedin.com/in/bagas-satria-pambudi/'
	};

	const specs = [
		{
			label: 'Formats',
			value: '.srt (SubRip) & .vtt (WebVTT) · UTF-8 / BOM · LF / CRLF'
		},
		{
			label: 'Waveform Timeline',
			value: 'Web Audio API + virtualized Canvas 2D (60 MB auto / 180 MB max)'
		},
		{
			label: 'FPS Presets',
			value: '23.976 (24000/1001), 24, 25, and 29.97 (30000/1001) fps'
		},
		{
			label: 'QA Defaults (Customizable)',
			value: '0.8s–7.0s duration · 20 CPS · 42 chars/line · max 2 lines'
		}
	];

	const dependencies: DependencyCredit[] = [
		{
			name: 'SvelteKit & Svelte 5',
			role: 'Application Framework',
			description:
				'Provides fine-grained reactivity with Runes for live issue filtering, undo/redo history, synced caption preview, and static prerendering via @sveltejs/adapter-static.',
			license: 'MIT',
			url: 'https://svelte.dev'
		},
		{
			name: 'Tailwind CSS',
			role: 'UI Styling',
			description:
				'Utility-first CSS framework powering the clean, responsive editor workspace and layout components.',
			license: 'MIT',
			url: 'https://tailwindcss.com'
		}
	];
</script>

<div class="mx-auto w-full max-w-4xl px-4 py-10">
	<header class="mb-8">
		<h1 class="text-3xl font-bold tracking-tight text-slate-900">
			About Subtitle Syncer &amp; Editor
		</h1>
		<p class="mt-2 text-base text-slate-600">
			A lightweight, privacy-first SRT &amp; VTT timing, quality-check, and conversion tool built to
			run entirely inside your web browser.
		</p>
	</header>

	<section class="mb-8 rounded-xl border border-slate-200 bg-white p-6 shadow-sm">
		<h2 class="text-lg font-semibold text-slate-900">How It Works &amp; Key Features</h2>
		<p class="mt-2 text-sm leading-relaxed text-slate-600">
			<strong>Subtitle Syncer &amp; Editor</strong> runs strictly in browser memory using
			<strong>pure TypeScript</strong> and native Web APIs (<code>File</code>, <code>Blob</code>,
			and local Object URLs). No WebAssembly downloads, no <code>COOP/COEP</code> setup, and zero uploads.
		</p>

		<div class="mt-5 grid grid-cols-1 gap-4 sm:grid-cols-2">
			<div class="rounded-lg border border-slate-100 bg-slate-50/80 p-4">
				<h3 class="text-sm font-semibold text-slate-900">100% Private &amp; Instant Startup</h3>
				<p class="mt-1 text-xs leading-relaxed text-slate-600">
					Both subtitle files and optional preview media stay on your device. Because there are no
					runtime libraries or WASM blobs, the app opens immediately and works offline once loaded.
				</p>
			</div>

			<div class="rounded-lg border border-slate-100 bg-slate-50/80 p-4">
				<h3 class="text-sm font-semibold text-slate-900">Precision Shift, Drift &amp; FPS Sync</h3>
				<p class="mt-1 text-xs leading-relaxed text-slate-600">
					Stores cues as integer milliseconds to prevent cumulative floating-point drift. Supports
					global <code>±ms</code> offsets, two-point linear drift correction, and exact rational NTSC/PAL
					framerate conversions.
				</p>
			</div>

			<div class="rounded-lg border border-slate-100 bg-slate-50/80 p-4">
				<h3 class="text-sm font-semibold text-slate-900">Live Quality Checker &amp; Quick Fixes</h3>
				<p class="mt-1 text-xs leading-relaxed text-slate-600">
					Automatically detects invalid times, overlaps, short or long durations, fast reading
					speeds (CPS), wide lines, and extra lines—paired with one-click sort, overlap repair, tag
					stripping, split, and Undo/Redo.
				</p>
			</div>

			<div class="rounded-lg border border-slate-100 bg-slate-50/80 p-4">
				<h3 class="text-sm font-semibold text-slate-900">Clean SRT ↔ VTT &amp; Safe Preview</h3>
				<p class="mt-1 text-xs leading-relaxed text-slate-600">
					Handles UTF-8 BOM, CRLF/LF line endings, skips WebVTT <code>NOTE</code>/<code>
						STYLE
					</code>/<code>REGION</code> blocks, and preserves cue settings. Attached video overlays strip
					markup and render plain text to prevent XSS.
				</p>
			</div>

			<div class="rounded-lg border border-slate-100 bg-slate-50/80 p-4 sm:col-span-2">
				<h3 class="text-sm font-semibold text-slate-900">
					Waveform, Find &amp; Replace &amp; Shortcuts
				</h3>
				<p class="mt-1 text-xs leading-relaxed text-slate-600">
					Drag and resize cues directly on a local Web Audio waveform timeline, use playback speed
					controls and keyboard shortcuts (<code>Space</code>, <code>[</code>/<code>]</code>), and
					run plain-text or regex Find &amp; Replace with full Undo/Redo.
				</p>
			</div>
		</div>

		<div class="mt-5 grid grid-cols-1 gap-3 border-t border-slate-100 pt-5 sm:grid-cols-2">
			{#each specs as item (item.label)}
				<div class="rounded-lg bg-slate-50/70 px-3.5 py-2.5 ring-1 ring-slate-200/70 ring-inset">
					<p class="text-[11px] font-semibold tracking-wide text-slate-500 uppercase">
						{item.label}
					</p>
					<p class="mt-0.5 text-xs font-medium text-slate-800">{item.value}</p>
				</div>
			{/each}
		</div>
	</section>

	<section class="mb-8 rounded-xl border border-slate-200 bg-white p-6 shadow-sm">
		<h2 class="text-lg font-semibold text-slate-900">Tech Stack &amp; Open-Source Credits</h2>
		<p class="mt-1 text-sm text-slate-600">
			All subtitle parsing and timing logic is written in-house with zero third-party runtime
			dependencies. The application itself is built with these open-source frameworks:
		</p>

		<div class="mt-5 divide-y divide-slate-100">
			{#each dependencies as dep (dep.name)}
				<div class="py-4 first:pt-0 last:pb-0">
					<div class="flex flex-wrap items-center justify-between gap-2">
						<div class="flex flex-wrap items-center gap-2">
							<a
								href={dep.url}
								target="_blank"
								rel="noopener noreferrer"
								class="font-semibold text-indigo-600 hover:text-indigo-700 hover:underline"
							>
								{dep.name}
							</a>
							<span class="rounded-md bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-700">
								{dep.role}
							</span>
						</div>
						<span class="text-xs text-slate-400">License: {dep.license}</span>
					</div>
					<p class="mt-1.5 text-sm leading-relaxed text-slate-600">
						{dep.description}
					</p>
				</div>
			{/each}
		</div>

		<p class="mt-5 rounded-lg bg-indigo-50/70 p-3 text-xs leading-relaxed text-indigo-900">
			Built around open captioning standards including SubRip (<code>.srt</code>) and the W3C
			<a
				href="https://developer.mozilla.org/en-US/docs/Web/API/WebVTT_API"
				target="_blank"
				rel="noopener noreferrer"
				class="font-medium underline hover:text-indigo-700"
			>
				WebVTT
			</a>
			specification. Application source code is released under the <strong>MIT License</strong>.
		</p>
	</section>

	<section class="mb-8 rounded-xl border border-slate-200 bg-white p-6 shadow-sm">
		<h2 class="text-lg font-semibold text-slate-900">About Me</h2>

		<div class="mt-4 flex flex-col items-center gap-6 sm:flex-row sm:items-start">
			<div
				class="h-24 w-24 shrink-0 overflow-hidden rounded-2xl border border-slate-200 bg-slate-50 shadow-sm"
			>
				<img src={developer.avatarUrl} alt="developer" class="h-full w-full object-cover" />
			</div>

			<div class="flex-1 text-center sm:text-left">
				<p class="mt-2.5 text-sm leading-relaxed text-slate-600">
					{developer.bio}
				</p>

				<div class="mt-4 flex flex-wrap justify-center gap-2.5 sm:justify-start">
					<a
						href={developer.githubUrl}
						target="_blank"
						rel="noopener noreferrer"
						class="inline-flex items-center gap-2 rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-medium text-white transition hover:bg-slate-800"
					>
						<svg
							xmlns="http://www.w3.org/2000/svg"
							viewBox="0 0 24 24"
							fill="currentColor"
							class="h-4 w-4"
							aria-hidden="true"
						>
							<path
								fill-rule="evenodd"
								d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.53 1.032 1.53 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0112 6.844c.85.004 1.705.115 2.504.337 1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.019 10.019 0 0022 12.017C22 6.484 17.522 2 12 2z"
								clip-rule="evenodd"
							/>
						</svg>
						<span>GitHub</span>
					</a>

					<a
						href={developer.linkedinUrl}
						target="_blank"
						rel="noopener noreferrer"
						class="inline-flex items-center gap-2 rounded-lg bg-[#0A66C2] px-3.5 py-2 text-xs font-medium text-white transition hover:bg-[#004182]"
					>
						<svg
							xmlns="http://www.w3.org/2000/svg"
							viewBox="0 0 24 24"
							fill="currentColor"
							class="h-4 w-4"
							aria-hidden="true"
						>
							<path
								d="M19 3a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h14m-.5 15.5v-5.3a3.26 3.26 0 0 0-3.26-3.26c-.85 0-1.84.52-2.28 1.3v-1.11h-2.79v8.37h2.79v-4.93c0-.77.62-1.4 1.39-1.4a1.4 1.4 0 0 1 1.4 1.4v4.93h2.75M6.88 8.56a1.68 1.68 0 0 0 1.68-1.68c0-.93-.75-1.69-1.68-1.69a1.69 1.69 0 0 0-1.69 1.69c0 .93.76 1.68 1.69 1.68m1.39 9.94v-8.37H5.5v8.37h2.77z"
							/>
						</svg>
						<span>LinkedIn</span>
					</a>
				</div>
			</div>
		</div>
	</section>

	<div>
		<a
			href={resolve('/')}
			class="inline-flex items-center gap-2 rounded-lg bg-slate-900 px-4 py-2 text-sm font-medium text-white transition hover:bg-slate-800"
		>
			<span>← Back to Editor</span>
		</a>
	</div>
</div>
