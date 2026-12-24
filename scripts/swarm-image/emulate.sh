#!/bin/bash
# Runs a command in podman's user namespace, where programs for arm64 start
# through QEMU. It needs no root and registers nothing on the host.
# Usage: QEMU_AARCH64=<static qemu-aarch64> emulate.sh <command>...
set -euo pipefail
qemu=$(realpath "${QEMU_AARCH64:?the path of a static qemu-aarch64, for example from docker.io/tonistiigi/binfmt}")
exec podman unshare unshare -m bash -c '
	mount -t binfmt_misc binfmt_misc /proc/sys/fs/binfmt_misc
	printf "%s" ":qemu-aarch64:M::\x7fELF\x02\x01\x01\x00\x00\x00\x00\x00\x00\x00\x00\x00\x02\x00\xb7\x00:\xff\xff\xff\xff\xff\xff\xff\x00\xff\xff\xff\xff\xff\xff\xff\xff\xfe\xff\xff\xff:$1:POCF" > /proc/sys/fs/binfmt_misc/register
	shift
	exec "$@"' bash "$qemu" "$@"
