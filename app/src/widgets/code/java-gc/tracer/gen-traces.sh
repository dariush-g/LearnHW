#!/usr/bin/env bash
# Regenerate ../traces/*.json from examples/*.java with the JDI tracer.
# The tracer itself lives in ../server/runner/,
# shared with the server that traces code students type in.
# Only needed when an example changes; the site build never runs this.
# Requires JDK 25+ (examples use compact source files with `void main()`).
#
#   ./gen-traces.sh                 # every example
#   ./gen-traces.sh Cycle           # just one
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
traces="$here/../traces"
runner="$here/../server/runner"
build="$(mktemp -d)"
trap 'rm -rf "$build"' EXIT

javac -d "$build/bin" "$runner"/Tracer.java "$runner"/JvmTraceRunner.java

if [ $# -eq 0 ]; then set -- "$here"/examples/*.java; fi

for src in "$@"; do
  [ -f "$src" ] || src="$here/examples/$src.java"
  name="$(basename "$src" .java)"
  out="$build/examples/$name"
  mkdir -p "$out"
  javac -g -d "$out" "$src"
  java -cp "$build/bin" Tracer "$name" "$build/bin:$out" "$src" "$traces/$name.json"
done
