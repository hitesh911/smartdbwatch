#!/usr/bin/env bash
# Rebuilds plugin/ui and plugin/dist from source. Needs Node 22+ and git.
#   ./build.sh            use ./chartdb if it is there, else clone ChartDB and apply our patch
set -euo pipefail
cd "$(dirname "$0")"
CHARTDB_COMMIT=ee95448
if [ ! -d chartdb ]; then
  git clone https://github.com/chartdb/chartdb.git chartdb
  git -C chartdb checkout -q "$CHARTDB_COMMIT"
  git -C chartdb apply ../chartdb-live-panel.patch
fi
(cd chartdb && { [ -d node_modules ] || npm ci --ignore-scripts; } && VITE_HIDE_CHARTDB_CLOUD=true VITE_DISABLE_ANALYTICS=true NODE_OPTIONS=--max-old-space-size=${BUILD_MEMORY_MB:-4096} npx vite build)
rm -rf plugin/ui && cp -r chartdb/dist plugin/ui
# Marketing images and editor languages that the viewer never opens.
rm -f plugin/ui/*.gif plugin/ui/chartdb.png plugin/ui/assets/{star-us,ts.worker,css.worker,html.worker}*
(cd engine && { [ -d node_modules ] || npm ci; } && node build.mjs)
