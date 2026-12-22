#!/usr/bin/env node
/**
 * Verifies every built macOS .dmg installer under packages/desktop/release:
 *  1. Runs `hdiutil verify` to check UDIF disk image integrity.
 *  2. Mounts the .dmg read-only and verifies `Grantbound Studio.app` with
 *     `codesign --verify --deep --strict --verbose=2`.
 *  3. Inspects `codesign -dv --verbose=4` to ensure the app bundle has a bound
 *     Identifier (`dev.grantbound.studio`), sealed resources (not `none`), and
 *     matching nested framework signatures (no `runtime` flag on ad-hoc builds,
 *     which would trigger a dyld Team ID mismatch crash on Apple Silicon).
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

if (process.platform !== 'darwin') {
  console.log('Skipping macOS DMG verification on non-darwin host.');
  process.exit(0);
}

const pkgDir = resolve(import.meta.dirname, '..');
const releaseDir = resolve(pkgDir, 'release');
const expectedId = 'dev.grantbound.studio';
const appName = 'Grantbound Studio.app';

if (!existsSync(releaseDir)) {
  console.error(`Release directory not found: ${releaseDir}`);
  process.exit(1);
}

const dmgs = readdirSync(releaseDir)
  .filter(name => name.endsWith('.dmg'))
  .sort()
  .map(name => join(releaseDir, name));

if (dmgs.length === 0) {
  console.error(`No .dmg artifacts found in ${releaseDir}`);
  process.exit(1);
}

function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, {
    encoding: 'utf8',
    ...opts,
  });
  return res;
}

function assertCmd(cmd, args, label) {
  const res = run(cmd, args);
  if (res.status !== 0) {
    const details = [res.stdout, res.stderr].filter(Boolean).join('\n').trim();
    throw new Error(`[FAIL] ${label} (${cmd} ${args.join(' ')})${details ? `\n${details}` : ''}`);
  }
  return `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
}

try {
  for (const dmgPath of dmgs) {
    console.log(`\nVerifying ${dmgPath}...`);
    assertCmd('hdiutil', ['verify', dmgPath], 'hdiutil verify');

    const mountDir = mkdtempSync(join(tmpdir(), 'grantbound-dmg-verify-'));
    let attached = false;
    try {
      assertCmd(
        'hdiutil',
        ['attach', '-nobrowse', '-readonly', '-mountpoint', mountDir, dmgPath],
        'hdiutil attach',
      );
      attached = true;

      const appPath = join(mountDir, appName);
      if (!existsSync(appPath)) {
        throw new Error(`[FAIL] Expected "${appName}" inside ${dmgPath}`);
      }

      const verifyOut = assertCmd(
        'codesign',
        ['--verify', '--deep', '--strict', '--verbose=2', appPath],
        'codesign --verify --deep --strict',
      );
      console.log(verifyOut.trim());

      const details = assertCmd(
        'codesign',
        ['-dv', '--verbose=4', appPath],
        'codesign -dv (app)',
      );
      console.log(details.trim());

      if (!details.includes(`Identifier=${expectedId}`)) {
        throw new Error(`[FAIL] Expected Identifier=${expectedId} on ${appPath}`);
      }
      if (details.includes('Sealed Resources=none') || !details.includes('Sealed Resources')) {
        throw new Error(`[FAIL] App bundle resources are not sealed on ${appPath}`);
      }
      if (details.includes('Info.plist=not bound')) {
        throw new Error(`[FAIL] Info.plist is not bound in signature on ${appPath}`);
      }

      const isAdhoc = details.includes('Signature=adhoc');
      if (isAdhoc) {
        const flagsLine = details.split('\n').find(l => l.includes('flags=')) ?? '';
        if (/\bruntime\b/.test(flagsLine)) {
          throw new Error(`[FAIL] Ad-hoc signed app must not enable hardened runtime (${flagsLine})`);
        }

        const fwPath = join(appPath, 'Contents', 'Frameworks', 'Electron Framework.framework');
        const fwDetails = assertCmd(
          'codesign',
          ['-dv', '--verbose=4', fwPath],
          'codesign -dv (Electron Framework)',
        );
        if (!fwDetails.includes('Signature=adhoc')) {
          throw new Error(`[FAIL] Electron Framework must also be ad-hoc signed to match main app Team ID:\n${fwDetails}`);
        }
      } else {
        const hasNotarizeCreds = Boolean(
          (process.env.APPLE_ID && process.env.APPLE_APP_SPECIFIC_PASSWORD && process.env.APPLE_TEAM_ID)
          || (process.env.APPLE_API_KEY && process.env.APPLE_API_KEY_ID && process.env.APPLE_API_ISSUER)
          || process.env.APPLE_KEYCHAIN_PROFILE,
        );
        if (hasNotarizeCreds) {
          const staplerOut = assertCmd(
            'xcrun',
            ['stapler', 'validate', appPath],
            'xcrun stapler validate (notarization ticket)',
          );
          console.log(staplerOut.trim());
          const spctlOut = assertCmd(
            'spctl',
            ['--assess', '--type', 'execute', '--verbose=4', appPath],
            'spctl Gatekeeper assessment',
          );
          console.log(spctlOut.trim());
        }
      }

      console.log(`[PASS] ${dmgPath} (${isAdhoc ? 'ad-hoc signed, sealed' : 'Developer ID signed & notarized'})`);
    } finally {
      if (attached) {
        run('hdiutil', ['detach', '-force', mountDir]);
      }
      rmSync(mountDir, { recursive: true, force: true });
    }
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}

console.log(`\nVerified ${dmgs.length} macOS DMG artifact(s) cleanly.`);
