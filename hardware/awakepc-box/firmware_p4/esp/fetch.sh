#!/bin/bash
# Makes the source tree to compile: ESP-KVM at one fixed commit + this folder.
# usage: fetch.sh DIR   (DIR is made; about 200 MB with its parts)
set -e; H="$(cd "$(dirname "$0")" && pwd)"; D=$1; C=66281a3
[ -n "$D" ] || { echo "usage: fetch.sh DIR"; exit 2; }
if [ ! -d "$D/.git" ]; then git clone -q "${ESPKVM:-https://github.com/espkvm/espkvm.git}" "$D"; fi
git -C "$D" checkout -q "$C"; git -C "$D" submodule update -q --init --recursive
mkdir -p "$D/components/boxcore"; cp "$H"/../core/*.[ch] "$D/components/boxcore/"; cp "$H"/boxcore.cmake "$D/components/boxcore/CMakeLists.txt"
cp "$H"/main/* "$D/main/"; cp "$H"/NOTICE "$D/NOTICE.awakepc"; cp "$H"/partitions_awakepc.csv "$H"/awakepc.defaults "$D/"
cp "$H"/VERSION "$D/VERSION.awakepc"
