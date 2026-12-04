# Install a subproject's dev dependencies: just setup [app|swing]
setup PROJECT="app":
    just _setup-{{PROJECT}}

_setup-app:
    cd app && bun install

# The swing game (rope/): bun packages, the asset store, the generators' Python
# and Blender. Safe to re-run; see rope/scripts/setup.sh.
_setup-swing:
    rope/scripts/setup.sh

# Run a subproject's dev server: just run [app|rope|pool|3d]
run PROJECT="app":
    bun run --cwd {{PROJECT}} dev

# --throttle caps the CPU and GPU clocks and opens a separate Chromium on a few
# cores with a memory ceiling, sized like a player's machine from the Steam
# hardware survey: median (144 Hz must hold), floor (60 Hz must hold) or stress
# (the default, about DevTools' 4x). --igpu draws on the CPU's integrated GPU.
# See rope/docs/performance-targets.md and rope/scripts/throttle.sh.
# The swing game's dev server: just swing [--throttle [median|floor|stress] [--igpu]]
swing *FLAGS:
    #!/usr/bin/env bash
    set -euo pipefail
    set -- {{FLAGS}}
    if (($# == 0)); then exec bun run --cwd rope dev; fi
    if [[ "$1" == "--throttle" ]]; then shift; exec rope/scripts/throttle.sh "$@"; fi
    echo "usage: just swing [--throttle [median|floor|stress] [--igpu]]" >&2
    exit 1

# Puts the clocks back if `just swing --throttle` was killed before it could.
# Undo `just swing --throttle`'s CPU and GPU clock caps
swing-unthrottle:
    rope/scripts/throttle.sh --restore

check:
    cd app && bun run typecheck && bun run lint

fmt:
    cd app && bun run format

check-all:
    cd app && bun run format && bun run typecheck && bun run lint

# Optimise a 3D prop, then upload it to the asset release. Paths are relative to
# rope/, since that is where the recipe runs. See "The asset store" in rope/CLAUDE.md.
#   just asset assets-src/rock.glb public/meshes/rock.glb
asset IN OUT:
    cd rope && bun run assets:optimize {{IN}} {{OUT}} && bun run assets:publish {{OUT}}

# The same for one map of a PBR texture set. MAP is base|normal|roughness|metallic|ao,
# and it picks the encoding as well as the slot - an albedo is a picture and is
# encoded lossily, the other four are data and are not.
#   just texture assets-src/stone_col.png public/textures/quarry-stone-base.webp base
texture IN OUT MAP:
    cd rope && bun run assets:optimize-texture {{IN}} {{OUT}} --map {{MAP}} && bun run assets:publish {{OUT}}

# Pull the props, textures and models this checkout's manifests name into rope/public/.
assets:
    cd rope && bun run assets:fetch

# Pull the Blender sources (the .blend files and the pictures their tools
# paint with) into rope/assets-src/. Never overwrites a file with
# unpublished edits. See rope/scripts/sceneSources.ts.
sources:
    cd rope && bun run assets:fetch-sources

# Publish the models the levels' bodies carry to the asset release and pin
# them in rope/src/render3d/modelAssets.json, and their sources (the .blend
# files, pinned in rope/scripts/sceneSources.json), bake every level's roots
# (`just roots`), then upload every other pinned asset (props, texture maps,
# skies, root bakes) the release does not hold yet. The levels' generated
# formations go up as region bundles, pinned in
# rope/src/render3d/formationAssets.json (see rope/docs/formations.md). Run it
# after `just model`, a root edit or a Generate in the editor, then commit the
# pins with the level; run it before pushing any commit that re-pins an asset.
publish:
    cd rope && bun run assets:publish-models && bun run assets:publish-sources && bun run assets:publish-formations && bun run roots:bake && bun run assets:publish-stored

# Regenerate the editor's formation schema (rope/src/level/formationSchema.json)
# from the formations add-on, after a generator parameter changes.
formation-schema:
    cd rope && blender -b --factory-startup --python-exit-code 1 --python tools/blender/formations/schema_export.py -- src/level/formationSchema.json

# Write the decoration add-ons' settings (moss, ivy, foliage) for the editor's
# Decoration panel. See rope/docs/formations.md.
decoration-schema:
    cd rope && blender -b --factory-startup --python-exit-code 1 --python tools/blender/decoration_schema_export.py -- src/level/decorationSchema.json

# Remove what no level file names from the formation store
# (rope/public/generated). See rope/docs/formations.md.
formation-sweep *FLAGS:
    cd rope && bun run formation:sweep {{FLAGS}}

# Grow every level's roots ahead of time into rope/public/roots/<level>.glb and
# pin them in rope/src/render3d/rootBakes.json, so the game draws them rather
# than growing them at load. A level whose roots are unchanged is left alone.
# See rope/docs/roots.md.
#   just roots          every level
#   just roots ball     one level
roots *LEVELS:
    cd rope && bun run roots:bake {{LEVELS}}

# Export a model of the library (rope/assets-src/models/<model>.blend) into
# rope/public/models/<model>/. Every body carrying a `model` object of that name
# draws it; refresh the browser. See rope/docs/blender-models.md.
#   just model lantern
model NAME *FLAGS:
    cd rope && bun run model:export {{NAME}} {{FLAGS}}

# Install the moss add-on (rope/tools/blender/moss): paint painterly moss onto a
# scene's rocks. Links it into the user extensions, enables it and saves the
# preferences; then the Moss tab is in the 3D viewport's sidebar.
# See rope/docs/blender-moss.md.
moss-install:
    cd rope && blender -b --python tools/blender/addon_install.py -- moss

# Install the ivy add-on (rope/tools/blender/ivy; the "moss" add-on until
# 2026-10-02): paint carpets of flat ivy leaves and hang vines. Then the Ivy
# tab is in the 3D viewport's sidebar. See rope/docs/blender-ivy.md.
ivy-install:
    cd rope && blender -b --python tools/blender/addon_install.py -- ivy

# Install the foliage add-on (rope/tools/blender/foliage): place ferns, leaf
# sprig bushes and hanging vines on a scene's meshes and grow them from their
# settings. Then the Foliage tab is in the 3D viewport's sidebar.
# See rope/docs/blender-foliage.md.
foliage-install:
    cd rope && blender -b --python tools/blender/addon_install.py -- foliage

# Install the formations add-on (rope/tools/blender/formations): guides, the
# rock masses generated from them, and what grows on them. Then the Formations
# tab is in the 3D viewport's sidebar.
# See rope/docs/blender-formations.md.
formations-install:
    cd rope && blender -b --python tools/blender/addon_install.py -- formations

# Install the Game add-on (rope/tools/blender/game; needs formations-install
# first): the level's game camera and its look, guides edited through it, and
# guides copied from the collision outlines. Then the Game tab is in the 3D
# viewport's sidebar. See rope/docs/blender-game.md.
game-install:
    cd rope && blender -b --python tools/blender/addon_install.py -- game
