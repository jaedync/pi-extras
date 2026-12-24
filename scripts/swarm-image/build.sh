#!/bin/bash
# Builds the swarm VM's image for one processor, and packs it as the file that
# `/swarm vm setup` downloads. Linux with podman, zstd and mke2fs; no root.
# Usage: GONDOLIN=<folder of the @earendil-works/gondolin package> build.sh <x64|arm64> <name> <folder>
#   <name> is the release, such as swarm-image-1. On an x64 machine, start the arm64 build with emulate.sh.
set -euo pipefail
here=$(dirname "$(realpath "$0")")
cpu=${1:?x64 or arm64} name=${2:?the name of the release} out=$(realpath -m "${3:?the folder for the files}")
gondolin=$(realpath "${GONDOLIN:?the folder of the gondolin package}")
base=docker.io/library/node@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e
case $cpu in
	x64) platform=linux/amd64 arch=x86_64 ;;
	arm64) platform=linux/arm64 arch=aarch64 ;;
	*) echo "The processor is x64 or arm64, not $cpu." >&2; exit 2 ;;
esac
tag=localhost/$name:$cpu
work=$out/$cpu
rm -rf "$work"
mkdir -p "$work/image"

podman build --platform "$platform" --build-arg BASE="$base" -t "$tag" -f "$here/Containerfile" "$here"
node -e 'const [arch, image] = process.argv.slice(1); console.log(JSON.stringify({ arch, distro: "alpine", oci: { image, runtime: "podman", pullPolicy: "never" }, rootfs: { label: "gondolin-root" } }))' "$arch" "$tag" > "$work/build.json"
node --import "$here/cp-shim.mjs" "$gondolin/bin/gondolin.js" build --config "$work/build.json" --output "$work/image"
node "$gondolin/bin/gondolin.js" build --verify "$work/image"

# What is in the image, and where its source code is: many of its licenses ask for that.
{
	echo "Contents of $name-$cpu, built $(date -u +%F) by scripts/swarm-image of https://github.com/jaedync/pi-extras"
	echo
	echo "Base: $base (https://github.com/nodejs/docker-node), Node $(podman run --rm "$tag" node --version), source https://github.com/nodejs/node"
	echo "Gondolin $(node -p 'require(process.argv[1]).version' "$gondolin/package.json"), Apache-2.0: https://github.com/earendil-works/gondolin"
	echo "Kernels: Alpine linux-virt $(podman run --rm --entrypoint /bin/true "$tag"; debugfs -R 'ls -p /lib/modules' "$work/image/rootfs.ext4" 2>/dev/null | awk -F/ '$6 !~ /^\.*$/ { print $6 }' | paste -sd' '), source https://gitlab.alpinelinux.org/alpine/aports; and libkrunfw's, source https://github.com/containers/libkrunfw"
	echo
	echo "Debian packages: package, version, source code. The license of each is in /usr/share/doc/<package>/copyright of the image."
	podman run --rm "$tag" cat /usr/share/swarm-image-packages.tsv | awk -F'\t' '{ print $3 "\t" $4 "\thttps://snapshot.debian.org/package/" $1 "/" $2 "/" }' | sort -u
} > "$out/$name-$cpu-contents.txt"

tar --sort=name --owner=0 --group=0 --numeric-owner --mtime=@0 -C "$work/image" -cf - . | zstd -q -19 -T0 -f -o "$out/$name-$cpu.tar.zst"
(cd "$out" && sha256sum "$name-$cpu.tar.zst" && stat -c '%s bytes to download' "$name-$cpu.tar.zst" && du -sb "$work/image" | awk '{ print $1 " bytes on disk" }') | tee "$out/$name-$cpu.txt"
