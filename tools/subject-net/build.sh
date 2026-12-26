#!/bin/sh
# js/subject.wasm (needs clang with wasm32 and wasm-ld) and js/subject.bin (needs u2netp.onnx, see convert.py)
# usage: build.sh [u2netp.onnx]
set -e; cd "$(dirname "$0")"
clang --target=wasm32 -O3 -ffast-math -msimd128 -mbulk-memory -nostdlib -Wl,--no-entry -Wl,-z,stack-size=65536 -Wl,--strip-all -o ../../js/subject.wasm net.c
[ -z "$1" ] || python3 convert.py "$1" ../../js/subject.bin
ls -l ../../js/subject.*
