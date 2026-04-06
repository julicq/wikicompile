#!/bin/sh
set -e

PROJECT_DIR="${WIKICOMPILE_PROJECT:-/data}"

# Auto-initialize if the project dir doesn't have .wikicompile yet
if [ ! -d "$PROJECT_DIR/.wikicompile" ]; then
  echo "Initializing wikicompile project at $PROJECT_DIR"
  wikicompile init -p "$PROJECT_DIR"
fi

exec "$@"
