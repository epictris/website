# Performance targets

The hardware the game must hold its frame rate on, where those numbers come from, and how to play on a machine like it (`just swing --throttle`).

The source is the [Steam Hardware & Software Survey](https://store.steampowered.com/hwsurvey/), November 2026, the Combined (all platforms) view, read on 2026-12-04.
Steam's users are not the game's players: a browser game is played on more laptops, integrated GPUs and Macs (2.3% of Steam) than Steam sees, so the survey's low end is the optimistic one.

## The targets

| Tier | Hardware | Resolution | Must hold | Emulated by |
|---|---|---|---|---|
| **Main** (the median Steam machine) | 6-8 cores, Ryzen 5 5600 / i5-12400 class, 16 GB, RTX 3060 / 4060 class | 1080p and 1440p | 144 Hz | `just swing --throttle median` |
| **Floor** (10th-25th percentile) | 4 cores, Skylake / Zen 2 / Steam Deck class, 8 GB, GTX 1650 / 1660 class with 4 GB | 1080p, lower settings | a steady 60 | `just swing --throttle floor` |
| **Integrated** (the 10-20% on integrated graphics) | Iris Xe, Radeon 680M / 780M, Intel UHD | 720p-900p, or a lower render scale, low settings | 60 | `just swing --throttle floor --igpu` |
| **Stress** (not a tier) | about DevTools' 4x CPU throttle, slower than nearly every CPU in the survey | any | stays playable; no frame rate is promised | `just swing --throttle` (`stress`, the default) |

Budgets that follow:

- **Frame time**: 6.9 ms at 144 Hz under `median`, CPU and GPU each; 16.7 ms at 60 Hz under `floor`.
- **Memory**: the whole browser at most 3 GB under `floor` (an 8 GB machine with Windows and other tabs open), 6 GB under `median`; the presets enforce both as Chromium's memory ceiling, and going over kills the tab rather than paging, which is the point.
- **GPU memory**: at most ~2 GB, so 4 GB cards and integrated GPUs (whose memory is the system's) are safe.
- **Threads**: 4 hardware threads, the floor for 97% of users (the main thread, the sim's worker, the GPU process, the compositor and audio).

The [4x CPU throttle work](render3d.md#at-4x-cpu-throttle-2026-12-03) aimed for 144 Hz under `stress`, which is stricter than any tier: a player with a CPU that slow does not have a 144 Hz display.

## What the survey says

**GPU.**
The survey does not rank cards by speed, so the percentiles below weight each card's share by a rough raster speed relative to an RTX 4070 SUPER (= 100).
Those speeds are estimates from public benchmarks, not survey data.

| Percentile | Cards | Speed (4070 SUPER = 100) |
|---|---|---|
| 90th | 4070 SUPER, RX 9070 | ~100 |
| 75th | 5060 Ti, 3070, RX 9060 XT | 60-70 |
| 50th | RTX 3060, 4060, 4060 Laptop | 40-45 |
| 25th | GTX 1650, 1650 SUPER, 1660 | 14-22 |
| 10th | Iris Xe, Radeon integrated, Intel UHD | 2-8 |

- The five most common cards: RTX 5070 (3.68%), 3060 (3.57%), 4060 Laptop (3.41%), 4060 (3.25%), 3050 (3.07%).
- Integrated GPUs named in the list add up to 10.9% (12.9% with Apple M2), and more of them hide in the 9.3% "Other"; laptop GPUs are 14.3%.
- 20-27% of users have something slower than a GTX 1650 (the range is where "Other" is assumed to fall).
- **VRAM**: 8 GB 35.0%, 12 GB 20.8%, 16 GB 17.1%; 6 GB or less 19.9%, of it 4 GB 5.6%.

**CPU.**
- Physical cores: 8 29.0%, 6 27.1%, 10 7.5%, 16 5.9%, 4 12.1%, 2 2.7%; 85% have 6 or more, 97% have 4 or more.
- Vendor: Intel 53.1%, AMD 46.9% on Windows.
- The survey's clock tables are base clocks, which say nothing about single-thread speed (the 2.3-2.69 GHz Intel bucket, 19%, is mostly desktop chips that boost past 4.4 GHz), so the class is read from the core counts and the GPUs they come with.

**RAM**: 16 GB 41.4%, 32 GB 37.4%, 64 GB 4.0%; 12 GB or less 11.0%, of it 8 GB 7.3%.

**Display**: 1920x1080 49.9%, 2560x1440 22.3%, 2560x1600 5.4%, 3840x2160 5.1%, 3440x1440 3.3%, 1920x1200 3.1%.
The survey does not report refresh rate.

**OS**: Windows 93.6% (Windows 11 73.2%), Linux 4.2% (SteamOS 0.9%), macOS 2.3%.

## How the presets were sized

On this machine, a Ryzen 9 9950X (5.76 GHz) and an RTX 4070 SUPER (boosting to roughly 2.7 GHz in games, 504 GB/s).

| Preset | CPU clock | Chromium's cores | Chromium's memory | GPU clock | GPU memory clock |
|---|---|---|---|---|---|
| `median` | 3700 MHz | 6 | 6 GB | 1200 MHz | 5001 MHz |
| `floor` | 2400 MHz | 4 | 3 GB | 500 MHz | 5001 MHz |
| `stress` | 1400 MHz | 3 | 8 GB | 600 MHz | full |

- **CPU**: a Ryzen 5 5600 or i5-12400 has ~0.65x the 9950X's single-thread speed (3700 MHz), a Skylake i5 or the Steam Deck ~0.42x (2400 MHz), and 1400 MHz is ~0.25x, about DevTools' 4x.
  The cap slows every thread of the machine, the sim's worker included; DevTools' throttle slows only the page's main thread.
- **Cores**: Chromium gets one thread on each of its cores and the dev server the rest, so the server's work is not charged to the game.
- **GPU clock**: 1200 of ~2700 MHz is ~45% of the shader throughput (the 50th percentile); 500 MHz is ~19%, between a GTX 1650 (14) and a 1660 (22).
- **GPU memory clock**: the graphics lock alone leaves the full 504 GB/s, about 4x a GTX 1650's 128 GB/s, which flatters every fill-bound pass (depth of field, shadow maps, MSAA resolve).
  5001 MHz is half of it, ~250 GB/s, a 4060's (272); it is the lowest useful step on this card (the next is 810 MHz, ~40 GB/s), so `floor` still has about twice a 1650's bandwidth and its graphics clock errs low to make up for it.
  If the driver refuses the memory lock, the script says so and carries on at full bandwidth.
- **`--igpu`**: the 9950X's own GPU, a 2-CU RDNA2 Radeon at ~3% of the 4070 SUPER, weaker than Iris Xe: the survey's "AMD Radeon Graphics" line (1.6%) is largely this chip.
  Chromium is given Mesa's EGL and the Radeon's render node (`--render-node-override`), and sway on the NVIDIA card composites what it draws, one copy across GPUs a frame like a hybrid laptop's.
  `DRI_PRIME` alone does not work: Mesa is handed the compositor's NVIDIA device and the GPU process dies.
  Checked 2026-12-04 in a private headless sway rendering on the NVIDIA card: WebGL reports `ANGLE (AMD, AMD Radeon Graphics (radeonsi raphael_mendocino ...))` and the page's frames reach the screen.
  The NVIDIA clocks are left alone under `--igpu`.

Every value can be overridden from the environment (`THROTTLE_CPU_MHZ`, `THROTTLE_GPU_MHZ`, `THROTTLE_GPU_MEM`, `THROTTLE_CORES`, `THROTTLE_MEM`); `rope/scripts/throttle.sh` lists them.
`just swing-unthrottle` puts the clocks back if the script was killed before it could.

## What the presets cannot show

- **Windows.** 93.6% of players run Chrome or Edge on Windows, where WebGL goes through ANGLE to Direct3D 11, not OpenGL: compiling and linking a program is much slower there, so the load's `Scene3D.prewarm` ([loading-screen](loading-screen.md)) takes longer and anything it misses stutters harder than on this machine. Profile on Windows Chrome now and then.
- **An older CPU.** A capped Zen 5 keeps its caches, branch predictor and memory latency, so pointer-chasing and allocation-heavy code (the sim's object graph, GC) runs better than on the chip the clock stands in for. Read a near miss under a preset as a miss.
- **An older GPU.** The capped 4070 SUPER keeps its 48 MB L2 (a GTX 1650 has 1 MB) and its architecture, which hides bandwidth even with the memory clock halved.
- **A first visit.** The throttled Chromium keeps its profile (`~/.cache/swing-throttled-chromium`), so after the first run its shader cache is warm. Delete the profile to see what a new player's first load is like.
- **Refresh rate**, which the survey does not report, and a player's other tabs and apps.

## Keeping it current

The survey is monthly; re-read it once a year, or when a target is in doubt.
The pages: [the summary](https://store.steampowered.com/hwsurvey/) (RAM, VRAM, cores, displays, OS, cards), [the cards](https://store.steampowered.com/hwsurvey/videocard/), [vendors and clocks](https://store.steampowered.com/hwsurvey/processormfg/), [cores per OS](https://store.steampowered.com/hwsurvey/cpus/).
Change a preset in `throttle.sh` and this file together.
