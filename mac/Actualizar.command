#!/bin/zsh
# Trae la última versión de GitHub y vuelve a instalar Ferro.app
set -e
cd "${0:A:h}/.."
git pull --ff-only
zsh mac/Compilar.command
