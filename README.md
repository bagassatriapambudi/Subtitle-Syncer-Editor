# Subtitle Syncer & Editor

A fast, privacy-first subtitle editor and timing synchronizer that runs completely in your browser. Shift timings, fix linear drift, drag cues directly on a live Web Audio waveform, run regex find & replace, inspect readability issues, and convert between `.srt` and `.vtt` — with **zero uploads**.

**Live Demo:** [subtitlesyncereditor.netlify.app/](https://subtitlesyncereditor.netlify.app/)

## Features

### Import & Privacy

- **100% Client-Side**: All parsing, waveform decoding, editing, and exporting happen in browser memory with no server uploads.
- **Format Support**: Drag-and-drop or open `.srt` and `.vtt` files (UTF-8 / BOM supported, integer millisecond timing, skips invalid blocks with a summary count).
- **Sample File**: Built-in **Load Sample SRT** option (with test issues) for quick testing.
- **Unsaved Edit Guard**: Prompts for confirmation before navigating away if cues or media are loaded.

### Media Preview & Waveform Timeline

- **Local Video/Audio Preview**: Attach local video or audio files (`video/*`, `audio/*`, `.mkv`, `.mov`, `.m4a`; MP4 H.264/AAC or WebM recommended for broad browser codec support).
- **Live Subtitle Overlay**: Renders active cues directly over the video preview (or beneath the audio player).
- **Playback Speed Control**: `0.5×`, `0.75×`, `1×`, `1.25×`, `1.5×`, and `2×`.
- **Interactive Web Audio Waveform**: Decodes the audio track using the Web Audio API so you can click to seek, select cues, and drag/resize cue boundaries directly on the timeline. Large files prompt before decoding to protect browser memory.

### Timing Synchronization

- **Global Shift**: Apply a custom millisecond offset (negative = earlier) or use quick buttons (`-1000`, `-500`, `-100`, `+100`, `+500`, `+1000` ms).
- **Two-Point Drift**: Linear drift correction using an early cue (Point A) and a late cue (Point B), complete with live scale/offset preview and **Use Player** timecode capture.
- **FPS Convert**: Convert timings between common frame rates (including 23.976, 24, 25, and 29.97 fps) using rational ratios.

### Find & Replace

- Supports plain text and **Regex** (including capture references like `$1` and `$&`).
- Options for **Case sensitive** matching and limiting replacement to **Filtered cues only**.
- Displays live match counts, affected cue counts, and regex validation errors.

### Quick Fixes & Quality Assurance (QA)

- **One-Click Cleanup**:
  - Sort cues chronologically by start time.
  - Fix overlapping cues (50 ms gap; flags identical start times for manual review).
  - Auto-balance line breaks (≤ configured CPL / 2 lines).
  - Extend short cues below the minimum duration threshold.
  - Strip formatting tags (`<i>`, `<b>`, `{\...}`).
- **Error & Readability Checks**:
  - Critical errors (`Invalid time`, `Overlap`) are always tracked.
  - Optional **Readability check** toggle (off by default) enables warnings for duration, CPS (characters per second), CPL (characters per line), and line count.
- **Customizable QA Thresholds** (defaults):
  - Min duration: `800 ms`
  - Max duration: `7000 ms`
  - Max CPS: `20`
  - Max CPL: `42`
  - Max lines: `2`
- **Issue Inspector Modal**: Click the error/warning badges in the top summary bar to inspect issues grouped by type, filter by severity, apply the filter to the editor list, or **Jump to Cue**.

### Cue Editing & History

- Inline editing of start/end timecodes (`HH:MM:SS,mmm` or `MM:SS.mmm`) and dialogue text, plus **In** / **Out** buttons synced to the media playhead.
- Per-cue live **CPS** and **CPL** badges alongside issue labels.
- **Split**, **Merge ↓**, **+ Below**, and **Delete** actions on every cue.
- **Undo / Redo** history (up to 50 steps).
- Live dialogue search and filter buttons (`All`, `Issues`, `Errors`, `Warnings`).
- Progressive rendering in batches of 200 cues for smooth editing on large files.

### Export

- Export to `.srt` or `.vtt` with a customizable filename (extension appended automatically).
- Toggle **CRLF endings** (enabled by default for `.srt`) and **UTF-8 BOM**.
- **Download** directly or **Copy** the serialized output to clipboard.

## Keyboard Shortcuts

Active when focus is outside input fields, textareas, and selects:

| Shortcut                                             | Action                                         |
| ---------------------------------------------------- | ---------------------------------------------- |
| `Ctrl+Z` / `Cmd+Z`                                   | Undo                                           |
| `Ctrl+Shift+Z` / `Cmd+Shift+Z` or `Ctrl+Y` / `Cmd+Y` | Redo                                           |
| `Space`                                              | Play / Pause media                             |
| `Shift + ← / →`                                      | Seek ±0.5 seconds                              |
| `Alt + ← / →`                                        | Seek ±2 seconds                                |
| `[`                                                  | Set selected cue start time (`In`) from player |
| `]`                                                  | Set selected cue end time (`Out`) from player  |
| `Esc`                                                | Close active modal                             |

## Tech Stack

- **Svelte 5** (runes) & **SvelteKit**
- **TypeScript**
- **Tailwind CSS**
- **Web Audio API** & HTML5 Media Elements

## Core Source Structure

```text
src/
├── routes/
│   └── +page.svelte                    # Main editor workspace & modals
└── lib/
    ├── components/
    │   └── WaveformTimeline.svelte     # Interactive waveform & cue dragging
    ├── types/
    │   └── subtitle.ts                 # Shared subtitle & QA types
    └── utils/
        ├── subtitleIO.ts               # .srt / .vtt parsing & serialization
        ├── subtitleOps.ts              # Sync, drift, FPS, find/replace, cleanup & QA
        ├── timecode.ts                 # Timecode parsing & formatting helpers
        └── waveform.ts                 # Web Audio peak extraction & size limits
```

## Getting Started

```bash
# Clone the repository
git clone [https://github.com/bgst-p/Subtitle-Syncer-Editor.git](https://github.com/bgst-p/Subtitle-Syncer-Editor.git)
cd Subtitle-Syncer-Editor

# Install dependencies
npm install

# Start the development server
npm run dev
```

To build for production:

```bash
npm run build
npm run preview
```

## License

This project is licensed under the [MIT License](LICENSE).
