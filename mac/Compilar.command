#!/bin/zsh
# osc[AV]lab Ferro para Mac: compila la app y la instala en /Applications/osc[AV]lab/Ferro.app
set -e
cd "${0:A:h}"
command -v npm >/dev/null || { echo "Falta Node. Instálalo con:  brew install node"; exit 1; }
echo "→ Instalando herramientas (electron y packager, versiones fijas)…"
npm install --no-audit --no-fund
echo "→ Icono…"
rm -rf build && mkdir -p build/Ferro.iconset
for s in 16 32 128 256 512; do
  sips -z $s $s iconos/icono-1024.png --out build/Ferro.iconset/icon_${s}x${s}.png >/dev/null
  sips -z $((s*2)) $((s*2)) iconos/icono-1024.png --out build/Ferro.iconset/icon_${s}x${s}@2x.png >/dev/null
done
iconutil -c icns build/Ferro.iconset -o build/Ferro.icns
echo "→ Empaquetando…"
npx electron-packager . Ferro --platform=darwin --arch=arm64 --out=dist --overwrite \
  --icon=build/Ferro.icns --app-bundle-id=lab.oscav.ferro \
  --app-version="$(node -p "require('./package.json').version")" \
  --extend-info=info-extra.plist --ignore='^/(dist|build)($|/)' --ignore='\.command$'
codesign --force --deep -s - dist/Ferro-darwin-arm64/Ferro.app
DESTINO="/Applications/osc[AV]lab"
echo "→ Instalando en $DESTINO…"
osascript -e 'tell application "Ferro" to quit' 2>/dev/null || true
sleep 1
mkdir -p "$DESTINO"
rm -rf "/Applications/Ferro.app" "$DESTINO/Ferro.app"   # sin copias fuera de la carpeta osc[AV]lab
ditto dist/Ferro-darwin-arm64/Ferro.app "$DESTINO/Ferro.app"
xattr -dr com.apple.quarantine "$DESTINO/Ferro.app"
open "$DESTINO/Ferro.app"
echo "✓ Ferro instalada en $DESTINO"
