#!/usr/bin/env node
/**
 * Bundles the entire Grantbound CLI (src/bin.ts + engine + server + tui + @grantbound/core)
 * into a single self-contained file under dist/bundle/ alongside the built Studio GUI assets.
 * Output can be published directly to npm as a zero-workspace CLI or compiled into a Node 22 SEA binary.
 */
import { cp, mkdir, chmod, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = resolve(import.meta.dirname, '..');
const outDir = resolve(root, 'dist', 'bundle');
const entry = resolve(root, 'dist', 'src', 'bin.js');

if (!existsSync(entry)) {
  console.error('Missing dist/src/bin.js — run `npm run build:all` first.');
  process.exit(1);
}

let esbuild;
try {
  esbuild = require('esbuild');
} catch {
  console.error('esbuild not found. Install devDependencies (`npm install`) first.');
  process.exit(1);
}

await mkdir(outDir, { recursive: true });

// 1. Standalone ESM bundle (supports ink/yoga-layout top-level await & Node 22+ SEA asset loading)
const esmOut = resolve(outDir, 'grantbound.mjs');
const stubDevtoolsPlugin = {
  name: 'stub-react-devtools',
  setup(build) {
    build.onResolve({ filter: /^react-devtools-core$/ }, () => ({
      path: 'react-devtools-core',
      namespace: 'stub-devtools',
    }));
    build.onLoad({ filter: /.*/, namespace: 'stub-devtools' }, () => ({
      contents: 'export default { connectToDevTools() {} };',
      loader: 'js',
    }));
  },
};

const rootPkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
const pkgVersion = typeof rootPkg.version === 'string' ? rootPkg.version : '1.3.0';

await esbuild.build({
  entryPoints: [entry],
  outfile: esmOut,
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  external: ['node:*'],
  plugins: [stubDevtoolsPlugin],
  define: {
    'process.env.NODE_ENV': '"production"',
    '__GRANTBOUND_PKG_VERSION__': JSON.stringify(pkgVersion),
  },
  banner: {
    js: [
      'import { createRequire as __gbCreateRequire } from "node:module";',
      'import { pathToFileURL as __gbPathToFileURL } from "node:url";',
      'const require = __gbCreateRequire(import.meta.url.startsWith("file:") ? import.meta.url : __gbPathToFileURL(process.execPath).href);',
    ].join('\n') + '\n',
  },
  logLevel: 'info',
});
await chmod(esmOut, 0o755);

// 2. Emit POSIX & Windows wrapper scripts that verify Node.js >= 22.5 (and auto-discover Homebrew/nvm/fnm/volta/mise Node 22+)
const posixWrapper = `#!/usr/bin/env sh
set -eu
SOURCE="$0"
while [ -L "$SOURCE" ]; do
  DIR="$(CDPATH= cd -P "$(dirname "$SOURCE")" && pwd)"
  TARGET="$(readlink "$SOURCE")"
  case "$TARGET" in
    /*) SOURCE="$TARGET" ;;
    *) SOURCE="$DIR/$TARGET" ;;
  esac
done
DIR="$(CDPATH= cd -P "$(dirname "$SOURCE")" && pwd)"

node_version_ok() {
  CAND="$1"
  [ -x "$CAND" ] || return 1
  VER="$("$CAND" -p 'process.versions.node' 2>/dev/null || true)"
  [ -n "$VER" ] || return 1
  MAJ="$(printf '%s' "$VER" | cut -d. -f1)"
  MIN="$(printf '%s' "$VER" | cut -d. -f2)"
  case "$MAJ" in ''|*[!0-9]*) return 1 ;; esac
  case "$MIN" in ''|*[!0-9]*) return 1 ;; esac
  [ "$MAJ" -gt 22 ] || { [ "$MAJ" -eq 22 ] && [ "$MIN" -ge 5 ]; }
}

NODE_BIN=""
if [ -n "\${GRANTBOUND_NODE:-}" ] && node_version_ok "$GRANTBOUND_NODE"; then
  NODE_BIN="$GRANTBOUND_NODE"
elif [ -f "$DIR/.node-path" ]; then
  SAVED_NODE="$(cat "$DIR/.node-path" 2>/dev/null || true)"
  if [ -n "$SAVED_NODE" ] && node_version_ok "$SAVED_NODE"; then
    NODE_BIN="$SAVED_NODE"
  fi
fi

if [ -z "$NODE_BIN" ] && command -v node >/dev/null 2>&1; then
  SYS_NODE="$(command -v node)"
  if node_version_ok "$SYS_NODE"; then
    NODE_BIN="$SYS_NODE"
  fi
fi

if [ -z "$NODE_BIN" ]; then
  for CAND in \\
    /opt/homebrew/opt/node@22/bin/node \\
    /opt/homebrew/opt/node/bin/node \\
    /usr/local/opt/node@22/bin/node \\
    /usr/local/opt/node/bin/node \\
    "$HOME"/.nvm/versions/node/v24.*/bin/node \\
    "$HOME"/.nvm/versions/node/v23.*/bin/node \\
    "$HOME"/.nvm/versions/node/v22.*/bin/node \\
    "$HOME"/.fnm/node-versions/v24.*/installation/bin/node \\
    "$HOME"/.fnm/node-versions/v23.*/installation/bin/node \\
    "$HOME"/.fnm/node-versions/v22.*/installation/bin/node \\
    "$HOME"/.volta/tools/image/node/24.*/bin/node \\
    "$HOME"/.volta/tools/image/node/23.*/bin/node \\
    "$HOME"/.volta/tools/image/node/22.*/bin/node \\
    "$HOME"/.local/share/mise/installs/node/24.*/bin/node \\
    "$HOME"/.local/share/mise/installs/node/23.*/bin/node \\
    "$HOME"/.local/share/mise/installs/node/22.*/bin/node; do
    if node_version_ok "$CAND"; then
      NODE_BIN="$CAND"
      break
    fi
  done
fi

if [ -z "$NODE_BIN" ]; then
  FOUND_VER="$(node -v 2>/dev/null || echo 'not installed')"
  echo "Error: Grantbound JS bundle requires Node.js >= 22.5 (for built-in node:sqlite)." >&2
  echo "  Detected node on PATH: $FOUND_VER" >&2
  echo "" >&2
  echo "Fix one of:" >&2
  echo "  1. Re-run the native installer (bundles Node 22+, no system Node required):" >&2
  echo "       curl -fsSL https://grantbound.com/install.sh | sh" >&2
  echo "  2. Or install Node 22+:" >&2
  echo "       brew install node@22   (macOS)" >&2
  echo "       nvm install 22         (nvm)" >&2
  echo "       https://nodejs.org/" >&2
  exit 1
fi

exec "$NODE_BIN" --no-warnings=ExperimentalWarning "$DIR/grantbound.mjs" "$@"
`;
const posixWrapperPath = resolve(outDir, 'grantbound');
await writeFile(posixWrapperPath, posixWrapper, 'utf8');
await chmod(posixWrapperPath, 0o755);

const cmdWrapper = [
  '@echo off',
  'setlocal',
  'where node >nul 2>&1 || (',
  '  echo Error: Grantbound JS bundle requires Node.js ^>= 22.5 ^(for built-in node:sqlite^). 1>&2',
  '  exit /b 1',
  ')',
  'node -e "const [a,b]=process.versions.node.split(\'.\').map(Number); if(a<22||(a===22&&b<5)) process.exit(1);" >nul 2>&1 || (',
  '  echo Error: Grantbound JS bundle requires Node.js ^>= 22.5 ^(for built-in node:sqlite^). 1>&2',
  '  exit /b 1',
  ')',
  'node --no-warnings=ExperimentalWarning "%~dp0grantbound.mjs" %*',
  '',
].join('\r\n');
await writeFile(resolve(outDir, 'grantbound.cmd'), cmdWrapper, 'utf8');

// 3. Copy built Studio GUI bundle next to the bundled CLI so `grantbound ui` / `serve` finds it
const guiDist = resolve(root, 'packages', 'gui', 'dist');
const bundleGuiDir = resolve(outDir, 'gui');
if (existsSync(guiDist)) {
  await cp(guiDist, bundleGuiDir, { recursive: true, force: true });
}

console.log(`Bundled CLI ready:\n  CLI: ${esmOut}\n  Wrapper: ${posixWrapperPath}\n  GUI: ${existsSync(bundleGuiDir) ? bundleGuiDir : '(not built)'}`);
