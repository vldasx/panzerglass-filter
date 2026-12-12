#!/usr/bin/env bash
# Builds PanzerglassFilter-Setup-<version>.exe (Windows x64) on Linux or in CI.
# Needs: node 22+, npm, makensis (apt install nsis), ImageMagick (convert), curl, unzip.
# Downloads Node.js for Windows from nodejs.org and the Windows builds of onnxruntime-node and koffi from npm.
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT=$PWD
VERSION=$(node -p "require('./package.json').version")
NODE_VERSION=${NODE_VERSION:-22.23.5}
ORT_VERSION=$(node -p "require('./node_modules/onnxruntime-node/package.json').version")
KOFFI_VERSION=$(node -p "require('./node_modules/koffi/package.json').version")
STAGE=$ROOT/build/win
APP=$STAGE/app
CACHE=$ROOT/build/cache

echo "== PanzerglassFilter $VERSION: build"
npm run build
node scripts/build-helper.mjs

rm -rf "$STAGE"; mkdir -p "$APP/dienst" "$APP/erweiterung" "$CACHE"
cp -r dist "$APP/erweiterung/chrome"
cp -r dist-firefox "$APP/erweiterung/firefox"
cp dist-helper/dienst/main.mjs dist-helper/dienst/package.json "$APP/dienst/"
cp installer/files/start-dienst.bat installer/files/modell-herunterladen.bat installer/files/host-chrome.json installer/files/host-firefox.json "$APP/dienst/"
cp installer/files/Anleitung.html "$APP/"

# Store versions (Chrome Web Store, Edge Add-ons): allow their ids to start the helper, and let the installer
# offer the store extension to Chrome/Edge (external-extension registry keys). Empty ids = unpacked only.
CHROME_ID=$(node -p "require('./installer/store-ids.json').chrome")
EDGE_ID=$(node -p "require('./installer/store-ids.json').edge")
node -e "
const f = process.argv[1], j = JSON.parse(require('fs').readFileSync(f, 'utf8'));
for (const id of process.argv.slice(2)) if (id) j.allowed_origins.push('chrome-extension://' + id + '/');
require('fs').writeFileSync(f, JSON.stringify(j, null, 2));
" "$APP/dienst/host-chrome.json" "$CHROME_ID" "$EDGE_ID"

# Node.js runtime for Windows, renamed so Task Manager shows what it is (and the installer can stop only it)
ZIP=$CACHE/node-v$NODE_VERSION-win-x64.zip
[ -f "$ZIP" ] || curl -fsSL -o "$ZIP" "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-win-x64.zip"
unzip -p "$ZIP" "node-v$NODE_VERSION-win-x64/node.exe" > "$APP/dienst/panzerglass-dienst.exe"
unzip -p "$ZIP" "node-v$NODE_VERSION-win-x64/LICENSE" > "$APP/dienst/NODE-LICENSE.txt"

# Native modules, Windows x64 builds only
NM=$CACHE/win-modules-$ORT_VERSION-$KOFFI_VERSION
if [ ! -d "$NM/node_modules" ]; then
  rm -rf "$NM"; mkdir -p "$NM"
  (cd "$NM" && echo '{"private":true}' > package.json && \
    npm install --silent --no-audit --no-fund --ignore-scripts --os=win32 --cpu=x64 "onnxruntime-node@$ORT_VERSION" "koffi@$KOFFI_VERSION")
fi
mkdir -p "$APP/dienst/node_modules/@koromix"
cp -r "$NM/node_modules/onnxruntime-common" "$NM/node_modules/koffi" "$APP/dienst/node_modules/"
cp -r "$NM/node_modules/@koromix/koffi-win32-x64" "$APP/dienst/node_modules/@koromix/"
ORT=$APP/dienst/node_modules/onnxruntime-node
mkdir -p "$ORT/bin/napi-v6/win32"
cp -r "$NM/node_modules/onnxruntime-node/dist" "$NM/node_modules/onnxruntime-node/package.json" "$NM/node_modules/onnxruntime-node/LICENSE" "$ORT/" 2>/dev/null || true
cp -r "$NM/node_modules/onnxruntime-node/bin/napi-v6/win32/x64" "$ORT/bin/napi-v6/win32/"
rm -rf "$APP/dienst/node_modules/koffi/vendor" "$APP/dienst/node_modules/koffi/doc"

# License texts (CRLF for Notepad) and icon
{ cat LICENSE; printf '\n\n----\nModell: bardsai/eu-pii-anonimization-multilang-v3, Lizenz Apache-2.0, wird bei der Installation von Hugging Face geladen.\nLaufzeit: Node.js (MIT, siehe dienst\\NODE-LICENSE.txt), ONNX Runtime (MIT), koffi (MIT).\n'; } | sed 's/$/\r/' > "$APP/LIZENZ.txt"
convert icons/on-16.png icons/on-32.png icons/on-48.png icons/on-128.png "$APP/panzerglass.ico"

OUT=$ROOT/build/PanzerglassFilter-Setup-$VERSION.exe
makensis -V2 -DVERSION="$VERSION" -DCHROME_ID="$CHROME_ID" -DEDGE_ID="$EDGE_ID" -DSTAGE="$STAGE" -DOUTFILE="$OUT" installer/panzerglass.nsi
ls -la "$OUT"
