<div align="center">

# CallMixer
### Discord-Style Per-Participant Volume Mixer (`0%`–`200%`) for Google Meet & Microsoft Teams Web

[![Author: Yiğit Mert YILMAZ](https://img.shields.io/badge/Author-Yiğit_Mert_YILMAZ-1081c2)](https://www.linkedin.com/in/yigitm/) [![Manifest V3](https://img.shields.io/badge/Manifest-V3-4285F4?logo=googlechrome&logoColor=white)](#browser-compatibility-and-installation) [![WXT + TypeScript](https://img.shields.io/badge/TypeScript-WXT-3178C6?logo=typescript&logoColor=white)](#technology-stack) [![Web Audio API](https://img.shields.io/badge/Audio-Web_Audio_API-5865F2)](#audio-pipeline-and-perceptual-gain-curve) [![Tests: 60 Passing](https://img.shields.io/badge/Vitest-60%2F60_Passing-6E9F18?logo=vitest&logoColor=white)](#quantitative-verification-and-tests) [![Bundle: 25.6 KB gzip](https://img.shields.io/badge/Bundle-25.6_KB_gzip-20b486)](#quantitative-verification-and-tests) [![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

**A lightweight, zero-PII, cross-browser MV3 extension that brings Discord-style right-click per-user volume control (`0%`–`200%`), soft-limited audio boosting, and instant local muting directly to Google Meet and Microsoft Teams Web.**

<br>

<img src="docs/assets/context-menu-showcase.png" alt="CallMixer Shadow DOM Context Menu - Normal (100%), Boosted (160%), and Muted states" width="100%" style="border-radius: 8px; border: 1px solid #30363d; box-shadow: 0 8px 24px rgba(0,0,0,0.45);" />

<br>

[Overview](#problem-context-and-engineering-motivation) · [Directory Structure](#project-directory-structure) · [Architecture](#system-architecture-and-dual-world-pipeline) · [Audio DSP](#audio-pipeline-and-perceptual-gain-curve) · [Privacy & Security](#zero-pii-privacy-and-security-guarantees) · [Verification](#quantitative-verification-and-tests) · [Installation](#browser-compatibility-and-installation)

</div>

> [!NOTE]
> **Zero-PII & Platform Scope:** CallMixer runs with **zero background service workers** and **zero external network requests**. Participant preferences are stored locally in `storage.local` strictly under `SHA-256` hashed keys (never raw display names or IDs). On **Microsoft Teams Web**, Microsoft mixes simultaneous remote speakers server-side into a single inbound audio stream; CallMixer dynamically ramps gain for the active speaker and applies overlap prioritization automatically.

---

<details>
<summary><b>Table of Contents (Click to expand)</b></summary>
<br>

- [Problem Context and Engineering Motivation](#problem-context-and-engineering-motivation)
- [Key Features](#key-features)
- [Project Directory Structure](#project-directory-structure)
- [Technology Stack](#technology-stack)
- [System Architecture and Dual-World Pipeline](#system-architecture-and-dual-world-pipeline)
- [Audio Pipeline and Perceptual Gain Curve](#audio-pipeline-and-perceptual-gain-curve)
- [Platform Audio Modes (Google Meet vs. Microsoft Teams)](#platform-audio-modes-google-meet-vs-microsoft-teams)
- [Zero-PII Privacy and Security Guarantees](#zero-pii-privacy-and-security-guarantees)
- [Quantitative Verification and Tests](#quantitative-verification-and-tests)
- [Engineering Decisions and Trade-offs](#engineering-decisions-and-trade-offs)
- [Browser Compatibility and Installation](#browser-compatibility-and-installation)
- [Development and Build Commands](#development-and-build-commands)
- [License and Author](#license-and-author)

</details>

---

## Problem Context and Engineering Motivation

In multi-participant browser calls, audio levels are rarely balanced: one colleague whispers on a quiet laptop mic while another clips at maximum gain. Native web meeting clients only offer an all-or-nothing tab mute or global OS volume slider.

```text
┌───────────────────────────────────────────────────────────────────────────────────┐
│                        THE BROWSER MEETING AUDIO GAP                              │
│                                                                                   │
│  [DEFAULT BROWSER / OS CONTROLS]          [CALLMIXER DESIGN]                      │
│  • Single global volume for whole tab     • Independent 0%–200% gain per user     │
│  • Cannot boost quiet microphones         • Perceptual boost (+12 dB) + limiter   │
│  • Muting affects the entire call         • Instant local mute per participant    │
│  • Heavy tabCapture / background bloat    • Zero background worker, 25.6 KB gzip  │
└───────────────────────────────────────────────────────────────────────────────────┘
```

**CallMixer** intercepts remote WebRTC audio streams and `AudioWorklet` outputs directly inside the meeting tab using native C++ Web Audio nodes, correlating active audio slots with semantic DOM participant tiles - with no UI framework, no external server, and no persistent background process.

---

## Key Features

- **Right-Click Discord-Style Popover:** Right-click any remote participant tile (or roster entry) to open an isolated Shadow DOM volume menu. Hold **`Shift + Right-Click`** at any time to pass through to the native browser/platform context menu.
- **Perceptual `0%`–`200%` Gain & Magnetic Detent:** Smooth logarithmic-style volume control from silence up to `+12 dB` boost, with a magnetic snap to `100%` within `95%–105%`.
- **Click-Free Ramping & Per-Stream Soft Limiting:** Every gain change ramps smoothly via `setTargetAtTime` (`15 ms` time constant) and passes through an independent `DynamicsCompressorNode` soft limiter so boosting one quiet speaker never clips or ducks other participants.
- **Instant Local Mute & One-Click Reset:** Mute a participant locally while preserving their previous slider level, reset an individual participant to `100%`, or reset the entire call at once.
- **Automatic EN / TR Localization:** Zero-dependency typed dictionary (`src/core/i18n.ts`) auto-detecting English (`en`) and Turkish (`tr`) from `navigator.language` with locale-aware percentage formatting (`120%` vs `%120`).
- **Privacy-First Persistence:** Remembers customized participant levels across sessions using `SHA-256` hashed keys in `storage.local` with default-value pruning and a 500-entry LRU cap.

---

## Project Directory Structure

```text
callmixer/
├── docs/
│   └── assets/
│       └── context-menu-showcase.png       # 2x HiDPI real Shadow DOM UI showcase
├── public/
│   └── icon/                               # Extension icons (16, 32, 48, 128 px PNG)
│       ├── 16.png
│       ├── 32.png
│       ├── 48.png
│       └── 128.png
├── src/
│   ├── adapters/
│   │   ├── base-adapter.ts                 # MeetingAdapter interface & shared DOM/key helpers
│   │   ├── google-meet.ts                  # Google Meet semantic DOM & speaking detector
│   │   └── ms-teams.ts                     # MS Teams Web tile/roster & MRI identity adapter
│   ├── core/
│   │   ├── audio-engine.ts                 # Web Audio graph, perceptual curve, CSRC polling
│   │   ├── bridge.ts                       # XrayWrapper-safe JSON CustomEvent bridge (cm_v1)
│   │   ├── correlator.ts                   # CSRC <-> DOM participant auto-learning correlator
│   │   ├── i18n.ts                         # Zero-dependency EN/TR localization dictionary
│   │   ├── mixer-controller.ts             # Orchestrator: storage, rAF dispatch, UI bindings
│   │   ├── storage.ts                      # SHA-256 Zero-PII storage.local manager (500 LRU)
│   │   └── types.ts                        # Shared contracts, bridge payloads, audio limits
│   ├── entrypoints/
│   │   ├── main-hook.content.ts            # MAIN world (document_start): WebRTC & Worklet hook
│   │   └── ui-bridge.content.ts            # ISOLATED world (document_idle): adapter + UI host
│   └── ui/
│       ├── context-menu.ts                 # Trusted-Types-safe Shadow DOM popover controller
│       └── styles.ts                       # Scoped Discord-inspired dark UI CSS
├── tests/
│   ├── audio-curve.test.ts                 # Perceptual gain curve & clamping specs
│   ├── audio-engine-teams.test.ts          # Teams single-mixed overlap priority specs
│   ├── audio-engine.test.ts                # Multi-slot AudioEngine lifecycle & ramp specs
│   ├── bridge.test.ts                      # MAIN <-> ISOLATED JSON event bridge specs
│   ├── context-menu.test.ts                # Shadow DOM menu interactions & Escape hatch specs
│   ├── correlator.test.ts                  # CSRC learning, slot migration & takeover specs
│   ├── google-meet-adapter.test.ts         # Meet tile parsing, self-exclusion & pulse specs
│   ├── i18n.test.ts                        # EN/TR locale detection & percent formatting specs
│   ├── mixer-controller.test.ts            # End-to-end controller & fallback orchestration
│   ├── ms-teams-adapter.test.ts            # Teams MRI identity, stage & roster tile specs
│   ├── phase3-ui-helpers.test.ts           # Magnetic snap, clamping & popover math specs
│   ├── sanity.test.ts                      # Test runner sanity verification
│   └── storage.test.ts                     # SHA-256 hashing, pruning, LRU & debounce specs
├── .gitignore                              # Build, dependency, and internal docs ignore rules
├── LICENSE                                 # MIT License
├── package.json                            # Scripts and WXT/Vitest/TypeScript dependencies
├── package-lock.json                       # Locked dependency tree
├── README.md                               # Primary documentation
├── tsconfig.json                           # Strict TypeScript compiler configuration
├── vitest.config.ts                        # Vitest JSDOM unit test configuration
└── wxt.config.ts                           # WXT MV3 manifest (Chrome & Firefox targets)
```

---

## Technology Stack

| Layer | Technology | Purpose |
| :--- | :--- | :--- |
| **Extension Build** | WXT (`wxt.config.ts`), Manifest V3 | Zero-warning dual builds for Chromium (`chrome-mv3`) and Firefox (`firefox-mv3`) |
| **Language** | Strict Vanilla TypeScript | Zero frontend framework overhead (no React, Vue, Svelte, Tailwind, or WASM) |
| **Audio Processing** | Native Web Audio API (`GainNode`, `DynamicsCompressorNode`, `AnalyserNode`) | Real-time per-stream gain ramping, soft limiting, and pre-gain RMS metering |
| **UI Isolation** | Native Shadow DOM + Pure DOM API | Zero CSS leakage into host apps; 100% Trusted Types / CSP compliant |
| **Testing** | Vitest + jsdom | 13 test suites covering 60 automated unit tests across all core and adapter modules |

---

## System Architecture and Dual-World Pipeline

CallMixer injects strictly two lightweight content scripts **only on matched meeting origins**, with no background service worker:

```text
┌─────────────────────────────────────────────────────────────────────────────────────────┐
│                           CALLMIXER DUAL-WORLD TOPOLOGY                                 │
│                                                                                         │
│  [MAIN WORLD - document_start]                  [ISOLATED WORLD - document_idle]        │
│  ┌──────────────────────────────────────────┐   ┌────────────────────────────────────┐  │
│  │ main-hook.content.ts                     │   │ ui-bridge.content.ts               │  │
│  │ • Wraps RTCPeerConnection & MediaElement │   │ • Selects GoogleMeet / MsTeams     │  │
│  │ • Splices neteq-processor Worklet outputs│   │   MeetingAdapter (semantic DOM)    │  │
│  │ • Runs AudioEngine (Gain + Soft Limiter) │   │ • Runs CsrcCorrelator (auto-learn) │  │
│  │ • Polls RTP CSRC & pre-gain RMS (100 ms) │   │ • Runs MixerController (rAF batch) │  │
│  │ • Virtualizes host muted/volume/setSinkId│   │ • SHA-256 storage.local (500 LRU)  │  │
│  └────────────────────┬─────────────────────┘   │ • Shadow DOM Right-Click Popover   │  │
│                       │                         └──────────────────┬─────────────────┘  │
│                       └────── JSON CustomEvent Bridge (cm_v1) ─────┘                    │
│                               (XrayWrapper-safe across MV3)                             │
└─────────────────────────────────────────────────────────────────────────────────────────┘
```

### Runtime Audio Correlation & Volume Control Flow

```mermaid
flowchart TD
    subgraph Page ["Host Meeting Tab (Google Meet / MS Teams Web)"]
        RTC["RTCPeerConnection / AudioWorklet (neteq-processor)"]
        DOM["Participant Tiles & Speaking Indicators (Semantic data-*/aria-*)"]
    end

    subgraph MainWorld ["MAIN World (main-hook.content.ts)"]
        Hook["WebRTC & AudioNode.connect Splicer"]
        Engine["AudioEngine (GainNode -> Soft Limiter -> Destination)"]
        Meter["100 ms CSRC & Pre-Gain RMS Poller"]
    end

    subgraph IsolatedWorld ["ISOLATED World (ui-bridge.content.ts)"]
        Adapter["Platform Adapter (GoogleMeetAdapter / MsTeamsAdapter)"]
        Corr["CsrcCorrelator (DOM Speaker <-> Active Audio Slot)"]
        Ctrl["MixerController (rAF Coalesced Dispatch)"]
        Store["ParticipantStorage (SHA-256 Keys, 500 LRU)"]
        Menu["CallMixerContextMenu (Shadow DOM Popover)"]
    end

    RTC -->|Intercepted Audio Streams / Outputs| Hook
    Hook --> Engine
    Engine --> Meter
    Meter -->|AUDIO_SLOTS_UPDATE via JSON CustomEvent| Corr

    DOM -->|MutationObserver| Adapter
    Adapter -->|Participant Snapshots| Corr
    Corr -->|Locked CSRC / Slot Mapping| Ctrl
    Store <-->|Hashed Volume Prefs| Ctrl
    Menu <-->|Right-Click Slider & Mute Events| Ctrl
    Ctrl -->|SET_CSRC_GAIN / SET_SLOT_GAIN / RESET_ALL| Hook
```

### Right-Click & Active Speaker Sequence

```mermaid
sequenceDiagram
    autonumber
    participant User as User (Right-Click)
    participant UI as Shadow DOM Menu (ISOLATED)
    participant Ctrl as MixerController + Correlator
    participant Bridge as JSON CustomEvent Bridge
    participant Audio as AudioEngine / Worklet Chain (MAIN)

    Audio->>Bridge: AUDIO_SLOTS_UPDATE (slotId, csrc, audioLevel)
    Bridge->>Ctrl: Correlate active CSRC with DOM speaking tile
    Ctrl->>Bridge: Apply saved SHA-256 preference (if present)
    User->>UI: Right-click remote participant tile
    UI->>Ctrl: Drag slider to 160% (or click Mute)
    Ctrl->>Bridge: Coalesced rAF dispatch (SET_CSRC_GAIN / SET_SLOT_GAIN)
    Bridge->>Audio: setTargetAtTime(uiGainToAudioGain(1.6), now, 0.015)
    Audio-->>Audio: DynamicsCompressorNode soft-limits peaks at -1.5 dB
```

---

## Audio Pipeline and Perceptual Gain Curve

Every intercepted remote audio track or spliced `neteq-processor` output channel is routed through an isolated native Web Audio chain:

```text
Remote Audio Source (WebRTC Track or neteq-processor Output)
  ├──> Pre-Gain AnalyserNode (fftSize = 256, RMS speech activity detection)
  └──> GainNode (click-free 15 ms exponential ramp)
         └──> DynamicsCompressorNode (per-stream soft limiter)
                └──> AudioContext.destination (syncs with host setSinkId)
```

### Perceptual Gain Mapping (`uiGainToAudioGain`)

Human hearing perceives loudness logarithmically rather than linearly. CallMixer maps the `0%`–`200%` UI slider ($x \in [0, 2]$) to linear audio gain $G(x)$ as follows:

$$G(x) = \begin{cases} 0 & x \le 0 \\ x^{1.6} & 0 < x \le 1 \\ 4^{x - 1} & 1 < x \le 2 \end{cases}$$

- **`0%`–`100%`:** Smooth attenuation curve ($x^{1.6}$) providing fine control at low volumes without abrupt drop-offs.
- **`100%`–`200%`:** True boost up to **`4.0×` (`+12 dB`)** linear amplification at `200%`, protected by a dedicated per-stream soft limiter (`threshold: -1.5 dB`, `knee: 3 dB`, `ratio: 12:1`, `attack: 2 ms`, `release: 120 ms`).
- **Click-Free Transitions:** Every slider update schedules `gain.setTargetAtTime(target, ctx.currentTime, 0.015)` to eliminate audio pops and zipper noise.

---

## Platform Audio Modes (Google Meet vs. Microsoft Teams)

| Aspect | Google Meet (`multi-slot-csrc`) | Microsoft Teams Web (`single-mixed-csrc`) |
| :--- | :--- | :--- |
| **Supported Hosts** | `https://meet.google.com/*` | `teams.microsoft.com`, `teams.cloud.microsoft`, `teams.live.com` |
| **Inbound Audio Topology** | Up to 3 concurrent inbound audio slots / `neteq-processor` outputs | 1 server-mixed inbound audio stream with active speaker CSRC metadata |
| **Simultaneous Speakers** | Independent per-participant gain & mute across parallel slots | Dynamic active-speaker gain ramping; overlap prioritizes unmuted speaker |
| **Participant Identity Seed** | `google-meet:<normalizedDisplayName>` (hashed via SHA-256) | Stable `ms-teams:mri:<data-person-mri>` (fallback: normalized display name) |
| **DOM Strategy** | Semantic `[data-participant-id]`, `[data-requested-participant-id]`, speaking pulse bursts | Semantic `[data-cid="calling-participant-stream"]`, `[data-person-mri]`, `[data-tid="voice-level-stream-outline"]` |
| **Self-Tile Protection** | Automatically excludes local preview tiles (`You` / `Siz` / self attributes) | Automatically excludes `[data-tid="myself-video"]` and local preview areas |

---

## Zero-PII Privacy and Security Guarantees

| Security / Privacy Layer | CallMixer Guarantee | Implementation Detail |
| :--- | :--- | :--- |
| **Manifest Permissions** | Strictly `["storage"]` + 4 meeting host patterns | No `tabs`, `tabCapture`, `activeTab`, `<all_urls>`, or microphone (`getUserMedia`) access |
| **Zero-PII Disk Storage** | Never writes names, emails, or platform IDs to disk | Keys hashed with `crypto.subtle.digest('SHA-256', ...)` under `cm_volumes_v1` |
| **Storage Hygiene** | Bounded footprint, automatic cleanup | Default values (`100%`, unmuted) are pruned; capped at 500 entries with LRU eviction |
| **Network Isolation** | 0 external network requests | 100% local in-tab execution; zero telemetry, analytics, or remote fetches |
| **Trusted Types & CSP** | Strict DOM construction compliance | Zero `innerHTML`, `outerHTML`, `insertAdjacentHTML`, or `eval` across the codebase |
| **Cross-Browser Bridge** | Firefox MV3 XrayWrapper-safe | `CustomEvent.detail` serialized as JSON strings with signature check (`sig: 'cm_v1'`) |
| **Production Hardening** | Zero debug leakage in release builds | Dev-only diagnostics (`__callmixerDiag` / `__callmixerDeepDiag`) stripped via `import.meta.env.DEV` DCE |

---

## Quantitative Verification and Tests

All measurements below are verified directly against the production build and automated Vitest suite:

| Metric | Measured Result | Verification Source |
| :--- | :--- | :--- |
| **Automated Unit Tests** | **60 / 60 passing** across **13 test files** | `npm run test` (Vitest + jsdom) |
| **Type Safety** | **0 TypeScript errors** (strict mode) | `npm run typecheck` |
| **Production JS Size (`main-hook.js`)** | **21,810 B** raw / **7,367 B** gzip | `npm run build` (`chrome-mv3` & `firefox-mv3`) |
| **Production JS Size (`ui-bridge.js`)** | **64,189 B** raw / **17,927 B** gzip | `npm run build` (`chrome-mv3` & `firefox-mv3`) |
| **Total Code + Manifest Size** | **86.88 kB** raw / **25.6 KB** gzip | `99.93 kB` total with 4 PNG icons (`13.05 kB`) |
| **Background Service Worker** | **0 workers** (`0 KB` idle memory outside meetings) | `manifest.json` (`content_scripts` only) |
| **Obfuscated CSS Class Selectors** | **0** | Semantic `data-*`, `aria-*`, and `role` selectors only |
| **Build Warnings (Chrome & Firefox)** | **0 warnings** | `npm run build` & `npm run build:firefox` |

---

## Engineering Decisions and Trade-offs

<details>
<summary><b>1. Dual Audio Capture Path (<code>RTCPeerConnection</code> + <code>neteq-processor</code> Worklet Splicing)</b></summary>
<br>

Modern Google Meet pipelines frequently route decoded remote audio through Chromium's `neteq-processor` `AudioWorkletNode` rather than playing raw `RTCPeerConnection` tracks through `<audio>` elements. CallMixer intercepts both: when `neteq-processor` outputs connect inside Web Audio, `main-hook.content.ts` lazily splices an isolated `GainNode -> DynamicsCompressorNode` chain onto each output index with parallel pre-gain RMS metering, falling back cleanly to the `RTCPeerConnection` `AudioEngine` pipeline on standard WebRTC paths.
</details>

<details>
<summary><b>2. Per-Stream Soft Limiter Instead of a Master Compressor</b></summary>
<br>

Placing a single compressor on a shared mix bus causes a loud speaker to duck quieter voices. Instantiating an independent `DynamicsCompressorNode` per stream guarantees that boosting a quiet participant up to `200%` (`+12 dB`) prevents harsh digital clipping while keeping every other participant's dynamics untouched.
</details>

<details>
<summary><b>3. Zero-Framework Shadow DOM & Pure DOM API</b></summary>
<br>

Google Meet enforces strict Trusted Types CSP policies that reject `innerHTML` string sinks. Building the popover entirely with `document.createElement` and `textContent` inside an isolated Shadow DOM root keeps the extension fast, immune to host CSS overrides, and compliant with strict enterprise CSP rules without shipping a UI framework runtime.
</details>

<details>
<summary><b>4. Dev-Gated Diagnostics for Clean Production Bundles</b></summary>
<br>

Live WebRTC/Worklet inspection helpers (`__callmixerDiag`, `__callmixerDeepDiag`, and telemetry hook counters) are wrapped behind `import.meta.env.DEV`. Vite's dead-code elimination removes them completely from production builds, verified at `0` residual occurrences in `.output/*/content-scripts/main-hook.js`.
</details>

---

## Browser Compatibility and Installation

| Browser | Target Build | Status |
| :--- | :--- | :--- |
| **Google Chrome / Brave / Microsoft Edge** | `.output/chrome-mv3` | Live-verified in multi-participant Google Meet & MS Teams Web calls |
| **Mozilla Firefox (`v128+`)** | `.output/firefox-mv3` | Zero-warning MV3 build & XrayWrapper-safe bridge verified (community live testing welcome) |

### Prerequisites
- **Node.js:** `20+` and `npm`

### 1. Clone and Build
```bash
git clone [https://github.com/rbvwolf/callmixer.git](https://github.com/rbvwolf/callmixer.git)
cd callmixer
npm ci
npm run build           # Produces .output/chrome-mv3
npm run build:firefox   # Produces .output/firefox-mv3
```

### 2. Load in Chrome / Brave / Edge
1. Open `chrome://extensions` (or `brave://extensions` / `edge://extensions`).
2. Enable **Developer mode** in the top-right corner.
3. Click **Load unpacked** and select `.output/chrome-mv3`.
4. *(Optional)* If you join meetings in Incognito/Private windows, open CallMixer's **Details** page and enable **Allow in Incognito**.

### 3. Load in Firefox (`v128+`)
1. Open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on...** and select `.output/firefox-mv3/manifest.json`.
3. Open `about:addons` -> **CallMixer** -> **Permissions** and ensure host data access is enabled for `meet.google.com` and Microsoft Teams domains.

---

## Development and Build Commands

```bash
npm run dev             # WXT dev mode (Chromium, dev diagnostics enabled)
npm run dev:firefox     # WXT dev mode (Firefox)
npm run typecheck       # Strict TypeScript type checking (tsc --noEmit)
npm run test            # Run all 13 Vitest suites (60 unit tests)
npm run build           # Production build -> .output/chrome-mv3
npm run build:firefox   # Production build -> .output/firefox-mv3
npm run zip             # Package Chromium release zip
npm run zip:firefox     # Package Firefox release zip
```

---

## License and Author

This project is licensed under the **MIT License**. See the [LICENSE](LICENSE) file for complete details.

<div align="center">
<br>

**Developed by [Yiğit Mert YILMAZ](https://www.linkedin.com/in/yigitm/)**  
[LinkedIn Profile](https://www.linkedin.com/in/yigitm/) · [GitHub Profile](https://github.com/rbvwolf)

</div>