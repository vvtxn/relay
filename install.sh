#!/bin/sh
# Relay installer.
#
# Downloads the latest Linux x64 release executable, verifies its checksum, and
# installs it to ~/.local/bin (override with RELAY_INSTALL_DIR).
#
#   curl -fsSL https://raw.githubusercontent.com/vvtxn/relay/main/install.sh | sh
#
# Pin a version with RELAY_VERSION=v0.9.0. Uninstall with `relay remove`
# (add --purge to delete ~/.relay as well).
set -eu

REPO="${RELAY_REPO:-vvtxn/relay}"
INSTALL_DIR="${RELAY_INSTALL_DIR:-$HOME/.local/bin}"
VERSION="${RELAY_VERSION:-}"

say() { printf '%s\n' "$*"; }
fail() {
	printf 'relay: %s\n' "$*" >&2
	exit 1
}

OS=$(uname -s 2>/dev/null || echo unknown)
ARCH=$(uname -m 2>/dev/null || echo unknown)
[ "$OS" = "Linux" ] || fail "Relay currently ships a Linux x64 executable only (detected $OS)."
case "$ARCH" in
	x86_64 | amd64) ;;
	*) fail "Relay currently ships a Linux x64 executable only (detected $ARCH)." ;;
esac

command -v curl >/dev/null 2>&1 || fail "curl is required."
command -v sha256sum >/dev/null 2>&1 || fail "sha256sum is required."

if [ -z "$VERSION" ]; then
	say "Resolving the latest Relay release..."
	release_json=$(curl -fsSL "https://api.github.com/repos/$REPO/releases/latest") ||
		fail "could not fetch the latest release from GitHub."
	VERSION=$(printf '%s' "$release_json" |
		sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)
	[ -n "$VERSION" ] || fail "could not determine the latest release tag."
fi
case "$VERSION" in
	v*) TAG="$VERSION" ;;
	*) TAG="v$VERSION" ;;
esac

base="https://github.com/$REPO/releases/download/$TAG"
tmp_dir=$(mktemp -d) || fail "could not create a temporary directory."
trap 'rm -rf "$tmp_dir"' EXIT INT TERM

say "Downloading relay $TAG..."
curl -fsSL "$base/relay" -o "$tmp_dir/relay" || fail "download failed: $base/relay"
curl -fsSL "$base/relay.sha256" -o "$tmp_dir/relay.sha256" || fail "download failed: $base/relay.sha256"

expected=$(awk 'NR == 1 { print $1 }' "$tmp_dir/relay.sha256")
[ -n "$expected" ] || fail "the checksum file is empty."
actual=$(sha256sum "$tmp_dir/relay" | awk 'NR == 1 { print $1 }')
[ "$expected" = "$actual" ] || fail "checksum mismatch (expected $expected, got $actual)."

mkdir -p "$INSTALL_DIR" || fail "could not create $INSTALL_DIR."
target="$INSTALL_DIR/relay"
mv "$tmp_dir/relay" "$target" || fail "could not install to $target."
chmod 0755 "$target"
say "Installed relay $TAG to $target."

case ":$PATH:" in
	*":$INSTALL_DIR:"*) ;;
	*)
		say ""
		say "$INSTALL_DIR is not on your PATH. Add it to your shell profile:"
		say "  export PATH=\"$INSTALL_DIR:\$PATH\""
		;;
esac

say ""
say "Run \`relay\` to start, or \`relay login\` to sign in to a server."
say "Uninstall with \`relay remove\` (add --purge to delete ~/.relay)."
