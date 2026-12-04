#!/usr/bin/env bash
# `just swing --throttle [median|floor|stress] [--igpu]`: the game on a machine
# like a player's. The targets and the Steam survey figures behind each preset
# are in docs/performance-targets.md; what each knob does:
#
#   - The CPU's clock is capped for the whole machine (every thread slows, the
#     sim's worker included, which DevTools' CPU throttle never touches).
#   - The NVIDIA GPU's graphics clock is locked low and, for median and floor,
#     its memory clock too (the graphics lock alone leaves the full 504 GB/s of
#     bandwidth, about 4x a GTX 1650's, which flatters every fill-bound pass).
#   - A separate Chromium is started on a few cores with a memory ceiling, its
#     own profile, so the everyday browser is left alone.
#   - --igpu draws that Chromium on the CPU's integrated Radeon instead of the
#     RTX (Mesa's EGL on the iGPU's render node; the frames are composited by
#     sway on the NVIDIA card, a copy across GPUs like a hybrid laptop's).
#   - The dev server runs on the cores Chromium is not on.
#
# Presets (on a Ryzen 9 9950X + RTX 4070 SUPER; Steam Hardware & Software
# Survey, November 2026, all platforms):
#
#   median  144 Hz must hold. The middle Steam machine: 6-8 cores (56% of
#           users), a Ryzen 5 5600 / i5-12400 class CPU (~0.65x this one's
#           single thread = 3700 MHz), 16 GB of RAM (41%), an RTX 3060 / 4060
#           class GPU (the 50th percentile, ~45% of a 4070 SUPER: 1200 of
#           ~2700 MHz, and half the memory clock = ~250 GB/s like a 4060).
#   floor   60 Hz must hold. Around the 10th-25th percentile: 4 cores (the
#           floor for 97% of users), Skylake / Zen 2 / Steam Deck class
#           (~0.42x = 2400 MHz), 8 GB of RAM (7% of users have 8, 11% 12 or
#           less, so Chromium gets 3 GB), a GTX 1650 / 1660 class GPU (the 25th
#           percentile, 14-22% of a 4070 SUPER: 500 MHz, half bandwidth, still
#           ~2x a 1650's, so the clock errs low).
#   stress  The old defaults: about DevTools' 4x CPU throttle (1400 MHz is
#           ~0.25x), slower than nearly every CPU in the survey. Not a tier:
#           the game must stay playable here, no frame rate is promised.
#
# --igpu goes with any preset (the GPU locks are then left alone): the 2-CU
# Radeon is ~3% of a 4070 SUPER, weaker than Iris Xe, about where Steam's 10th
# percentile and its integrated-graphics tail are (10-20% of users).
#
# Everything is put back when Chromium is closed or on Ctrl-C. If this script
# is killed before it can, `just swing-unthrottle` puts it back (so does a
# reboot).
#
# Knobs (environment; each overrides the preset's value):
#   THROTTLE_CPU_MHZ   CPU clock cap                  (5757 is full)
#   THROTTLE_GPU_MHZ   GPU graphics clock ceiling     (3105 is full)
#   THROTTLE_GPU_MEM   GPU memory clock, or "full"    (10501 is full; 5001, 810, 405)
#   THROTTLE_CORES     cores Chromium runs on, one thread each
#   THROTTLE_MEM       Chromium's memory ceiling
#   SWING_PORT         dev server port                (default 3100)
#   SWING_URL          path opened                    (default /?level=ball&hud=1)
set -euo pipefail

cd "$(dirname "$0")/.."

usage() {
  echo "usage: throttle.sh [median|floor|stress] [--igpu]" >&2
  echo "       throttle.sh --restore" >&2
  exit 1
}

preset=stress
igpu=0
restore_only=0
for arg in "$@"; do
  case "$arg" in
    median|floor|stress) preset=$arg ;;
    --igpu) igpu=1 ;;
    --restore) restore_only=1 ;;
    *) usage ;;
  esac
done

#                   CPU MHz  GPU MHz  GPU mem  cores  memory
case "$preset" in
  median) defaults=(3700     1200     5001     6      6G) ;;
  floor)  defaults=(2400     500      5001     4      3G) ;;
  stress) defaults=(1400     600      full     3      8G) ;;
esac
CPU_MHZ=${THROTTLE_CPU_MHZ:-${defaults[0]}}
GPU_MHZ=${THROTTLE_GPU_MHZ:-${defaults[1]}}
GPU_MEM=${THROTTLE_GPU_MEM:-${defaults[2]}}
CORES=${THROTTLE_CORES:-${defaults[3]}}
MEM=${THROTTLE_MEM:-${defaults[4]}}
PORT=${SWING_PORT:-3100}
URL_PATH=${SWING_URL:-/?level=ball&hud=1}
PROFILE="${XDG_CACHE_HOME:-$HOME/.cache}/swing-throttled-chromium"

# Logical CPUs: Chromium gets the first CORES physical cores (one thread each),
# and the dev server everything that does not share a core with them.
mapfile -t cpu_core < <(lscpu -p=CPU,CORE | grep -v '^#')
chromium_cpus=()
declare -A chromium_core=()
for row in "${cpu_core[@]}"; do
  cpu=${row%%,*}
  core=${row##*,}
  if ((${#chromium_core[@]} < CORES)) && [[ -z "${chromium_core[$core]:-}" ]]; then
    chromium_core[$core]=1
    chromium_cpus+=("$cpu")
  fi
done
server_cpus=()
for row in "${cpu_core[@]}"; do
  cpu=${row%%,*}
  core=${row##*,}
  [[ -z "${chromium_core[$core]:-}" ]] && server_cpus+=("$cpu")
done
join() { local IFS=,; echo "$*"; }

full_khz=$(cat /sys/devices/system/cpu/cpu0/cpufreq/cpuinfo_max_freq)

restore() {
  echo "throttle: restoring CPU clock and GPU clocks"
  echo "$full_khz" | sudo tee /sys/devices/system/cpu/cpu*/cpufreq/scaling_max_freq >/dev/null || true
  if command -v nvidia-smi >/dev/null; then
    sudo nvidia-smi -rgc >/dev/null || true
    sudo nvidia-smi -rmc >/dev/null 2>&1 || true
  fi
}

if ((restore_only)); then
  restore
  exit 0
fi

# --igpu: the render node of the GPU that is not NVIDIA's.
chromium_gpu_args=()
chromium_gpu_env=()
if ((igpu)); then
  igpu_node=""
  for node in /sys/class/drm/renderD*; do
    if [[ "$(cat "$node/device/vendor")" != "0x10de" ]]; then
      igpu_node=/dev/dri/$(basename "$node")
      break
    fi
  done
  if [[ -z "$igpu_node" ]]; then
    echo "throttle: --igpu, but no GPU other than NVIDIA's has a render node" >&2
    exit 1
  fi
  # Mesa's EGL, not NVIDIA's, and Chromium's own pick of render node: DRI_PRIME
  # alone does not do it (Mesa is handed the compositor's NVIDIA device and the
  # GPU process dies).
  chromium_gpu_args=(--render-node-override="$igpu_node")
  chromium_gpu_env=(__EGL_VENDOR_LIBRARY_FILENAMES=/usr/share/glvnd/egl_vendor.d/50_mesa.json)
fi

if ss -ltn "sport = :$PORT" | grep -q LISTEN; then
  echo "throttle: port $PORT is already in use (a dev server already running?)." >&2
  echo "          Stop it, or pick another port: SWING_PORT=3101 just swing --throttle" >&2
  exit 1
fi

if ((igpu)); then
  echo "throttle: preset $preset, on the integrated GPU"
else
  echo "throttle: preset $preset"
fi
echo "throttle: sudo is needed to cap the CPU and GPU clocks"
sudo -v
# Keep sudo's ticket alive, so putting things back at the end does not ask again.
(while sleep 60; do sudo -n -v 2>/dev/null || exit; done) >/dev/null 2>&1 &
keepalive=$!

server=""
cleanup() {
  # Nothing here may stop the clocks being put back.
  set +e
  trap - EXIT INT TERM
  if [[ -n "$server" ]]; then
    kill "$server" 2>/dev/null
    wait "$server" 2>/dev/null
  fi
  restore
  kill "$keepalive" 2>/dev/null
  exit 0
}
trap cleanup EXIT
trap 'exit 130' INT TERM

echo "throttle: CPU clock capped at ${CPU_MHZ} MHz (full $((full_khz / 1000)) MHz)"
echo "$((CPU_MHZ * 1000))" | sudo tee /sys/devices/system/cpu/cpu*/cpufreq/scaling_max_freq >/dev/null

if ((igpu)); then
  echo "throttle: Chromium draws on $igpu_node; NVIDIA clocks left alone"
elif command -v nvidia-smi >/dev/null; then
  echo "throttle: GPU graphics clock locked to 210-${GPU_MHZ} MHz"
  sudo nvidia-smi -lgc "210,$GPU_MHZ" >/dev/null
  if [[ "$GPU_MEM" != "full" ]]; then
    if sudo nvidia-smi -lmc "$GPU_MEM,$GPU_MEM" >/dev/null; then
      echo "throttle: GPU memory clock locked to ${GPU_MEM} MHz"
    else
      echo "throttle: WARNING the GPU memory clock could not be locked; bandwidth is full" >&2
    fi
  fi
else
  echo "throttle: no nvidia-smi, GPU left at full speed"
fi

echo "throttle: dev server on CPUs $(join "${server_cpus[@]}"), port $PORT"
taskset -c "$(join "${server_cpus[@]}")" bun run dev --port "$PORT" --strictPort &
server=$!
for _ in $(seq 1 120); do
  ss -ltn "sport = :$PORT" | grep -q LISTEN && break
  kill -0 "$server" 2>/dev/null || { echo "throttle: the dev server exited" >&2; exit 1; }
  sleep 0.5
done

echo "throttle: Chromium on CPUs $(join "${chromium_cpus[@]}") with ${MEM} of memory (profile $PROFILE)"
echo "throttle: close that Chromium window, or press Ctrl-C, to put everything back"
mkdir -p "$PROFILE"
systemd-run --user --scope --quiet -p MemoryMax="$MEM" -p MemorySwapMax=0 \
  env "${chromium_gpu_env[@]}" \
  taskset -c "$(join "${chromium_cpus[@]}")" \
  chromium-browser --user-data-dir="$PROFILE" --no-first-run --no-default-browser-check \
  "${chromium_gpu_args[@]}" \
  "http://localhost:$PORT$URL_PATH" || true
