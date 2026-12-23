#!/usr/bin/env bash
#
# HTTP smoke test for the drive-zip-publisher server.
#
#   bash smoke.sh                                   # runs server.ts with bun
#   DRIVE_ZIP_PUBLISHER_IMAGE=<tag> bash smoke.sh   # runs a built image with docker
#
# The Drive fixture (fakeDrive.ts) runs inside smokeCheck.ts and is reached through
# DRIVE_API_ORIGIN. With docker, the container reaches the host through host.docker.internal.

set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
image="${DRIVE_ZIP_PUBLISHER_IMAGE:-}"
server_port="${DRIVE_ZIP_SMOKE_PORT:-18080}"
fixture_port="${DRIVE_ZIP_FIXTURE_PORT:-18081}"
work_root="$(mktemp -d)"
container_name="drive-zip-publisher-smoke-$$"
server_pid=""

if [[ ! -d "$script_dir/node_modules" ]]; then
	echo "Run 'bun install' in $script_dir first" >&2
	exit 1
fi

cleanup() {
	local status=$?
	if [[ -n "$image" ]]; then
		if [[ $status -ne 0 ]]; then
			docker logs "$container_name" 2>&1 | tail -n 40 >&2 || true
		fi
		docker rm -f "$container_name" >/dev/null 2>&1 || true
	fi
	if [[ -n "$server_pid" ]]; then
		kill "$server_pid" 2>/dev/null || true
		wait "$server_pid" 2>/dev/null || true
	fi
	rm -rf "$work_root"
}
trap cleanup EXIT

if [[ -n "$image" ]]; then
	drive_origin="http://host.docker.internal:${fixture_port}"
	fixture_host="0.0.0.0"
	docker run \
		--detach \
		--name "$container_name" \
		--publish "127.0.0.1:${server_port}:8080" \
		--add-host host.docker.internal:host-gateway \
		--env "DRIVE_API_ORIGIN=${drive_origin}" \
		"$image" >/dev/null
else
	drive_origin="http://127.0.0.1:${fixture_port}"
	fixture_host="127.0.0.1"
	PORT="$server_port" \
		DRIVE_API_ORIGIN="$drive_origin" \
		DRIVE_ZIP_WORK_ROOT="$work_root" \
		bun "$script_dir/server.ts" &
	server_pid="$!"
fi

SMOKE_SERVER_URL="http://127.0.0.1:${server_port}" \
	SMOKE_FIXTURE_HOST="$fixture_host" \
	SMOKE_FIXTURE_PORT="$fixture_port" \
	SMOKE_DRIVE_ORIGIN="$drive_origin" \
	bun "$script_dir/smokeCheck.ts"

# The checks above reach whatever listens on the port. When the server this script started has
# already exited (another publisher holds the port, for example), they tested that other process.
if [[ -n "$server_pid" ]] && ! kill -0 "$server_pid" 2>/dev/null; then
	echo "smoke.sh: the server it started is no longer running; port ${server_port} may be held by another process" >&2
	exit 1
fi
