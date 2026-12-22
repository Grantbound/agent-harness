#!/usr/bin/env sh
set -eu

REPO="${GRANTBOUND_REPO:-Grantbound/agent-harness}"
VERSION="${GRANTBOUND_VERSION:-}"
SITE_BASE="${GRANTBOUND_SITE_URL:-https://grantbound.com}"
APP_NAME="Grantbound Studio.app"
NO_OPEN="${GRANTBOUND_NO_OPEN:-0}"

OS="$(uname -s)"
if [ "$OS" != "Darwin" ]; then
  echo "This installer is for macOS (.dmg). For Windows (.exe) and Linux (.AppImage / .deb), download from:" >&2
  echo "  ${SITE_BASE}/download/" >&2
  exit 1
fi

ARCH="$(uname -m)"
case "$ARCH" in
  arm64|aarch64) ARCH="arm64" ;;
  x86_64|amd64) ARCH="x64" ;;
  *) echo "Unsupported macOS architecture: $ARCH" >&2; exit 1 ;;
esac

DMG_ASSET="grantbound-studio-macos-${ARCH}.dmg"
if [ -n "$VERSION" ]; then
  TAG="$VERSION"
  case "$TAG" in
    v*) ;;
    *) TAG="v${TAG}" ;;
  esac
  RELEASE_BASE="https://github.com/${REPO}/releases/download/${TAG}"
else
  RELEASE_BASE="https://github.com/${REPO}/releases/latest/download"
fi

INSTALL_DIR="${GRANTBOUND_APP_DIR:-/Applications}"
if [ ! -d "$INSTALL_DIR" ] || [ ! -w "$INSTALL_DIR" ]; then
  if [ -z "${GRANTBOUND_APP_DIR:-}" ]; then
    INSTALL_DIR="${HOME}/Applications"
    mkdir -p "$INSTALL_DIR"
  else
    echo "Error: Target directory is not writable: ${INSTALL_DIR}" >&2
    exit 1
  fi
fi

TMP_DIR="$(mktemp -d)"
MNT_DIR="${TMP_DIR}/mnt"
MOUNTED=0

cleanup() {
  if [ "$MOUNTED" = "1" ]; then
    hdiutil detach -force "$MNT_DIR" >/dev/null 2>&1 || true
  fi
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT INT TERM

DMG_PATH="${TMP_DIR}/${DMG_ASSET}"
CHECKSUMS_PATH="${TMP_DIR}/checksums.txt"

echo "Downloading Grantbound Studio Desktop (${DMG_ASSET})..."
if [ -t 2 ]; then
  curl --proto '=https' --tlsv1.2 -fL --progress-bar "${RELEASE_BASE}/${DMG_ASSET}" -o "$DMG_PATH"
else
  curl --proto '=https' --tlsv1.2 -fsSL "${RELEASE_BASE}/${DMG_ASSET}" -o "$DMG_PATH"
fi

echo "Verifying SHA-256 checksum..."
curl --proto '=https' --tlsv1.2 -fsSL "${RELEASE_BASE}/checksums.txt" -o "$CHECKSUMS_PATH"
EXPECTED="$(awk -v f="$DMG_ASSET" '{name=$2; sub(/^\*/, "", name); if (name == f) { print $1; exit }}' "$CHECKSUMS_PATH" || true)"
if [ -z "$EXPECTED" ]; then
  echo "Error: Could not find ${DMG_ASSET} in checksums.txt." >&2
  exit 1
fi
ACTUAL="$(shasum -a 256 "$DMG_PATH" | awk '{print $1}')"
if [ "$ACTUAL" != "$EXPECTED" ]; then
  echo "Error: SHA-256 checksum mismatch for ${DMG_ASSET}!" >&2
  echo "  expected: ${EXPECTED}" >&2
  echo "  actual:   ${ACTUAL}" >&2
  exit 1
fi
echo "SHA-256 verified (${ACTUAL})."

echo "Mounting disk image..."
mkdir -p "$MNT_DIR"
hdiutil attach -nobrowse -readonly -mountpoint "$MNT_DIR" "$DMG_PATH" >/dev/null
MOUNTED=1

SRC_APP="${MNT_DIR}/${APP_NAME}"
if [ ! -d "$SRC_APP" ]; then
  echo "Error: Expected ${APP_NAME} inside ${DMG_ASSET}." >&2
  exit 1
fi

DEST_APP="${INSTALL_DIR}/${APP_NAME}"
STAGING_APP="${INSTALL_DIR}/.${APP_NAME}.new.$$"

echo "Installing ${APP_NAME} to ${INSTALL_DIR}..."
rm -rf "$STAGING_APP"
ditto "$SRC_APP" "$STAGING_APP"

if command -v codesign >/dev/null 2>&1; then
  echo "Verifying app bundle signature before installation..."
  if ! codesign --verify --deep --strict "$STAGING_APP"; then
    rm -rf "$STAGING_APP"
    echo "Error: App bundle code signature verification failed!" >&2
    exit 1
  fi
fi

rm -rf "$DEST_APP"
mv "$STAGING_APP" "$DEST_APP"

if command -v xattr >/dev/null 2>&1; then
  xattr -dr com.apple.quarantine "$DEST_APP" 2>/dev/null || true
fi

hdiutil detach "$MNT_DIR" >/dev/null 2>&1 || hdiutil detach -force "$MNT_DIR" >/dev/null 2>&1 || true
MOUNTED=0

echo ""
echo "Installed Grantbound Studio Desktop to:"
echo "  ${DEST_APP}"

if [ "$NO_OPEN" != "1" ]; then
  echo "Launching Grantbound Studio..."
  open "$DEST_APP"
fi
