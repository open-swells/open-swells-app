#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const MOBILE_DIR = path.resolve(SCRIPT_DIR, '..');
const ENV_LOCAL = path.join(MOBILE_DIR, '.env.local');
const ENV_EXAMPLE = path.join(MOBILE_DIR, '.env.example');
const METRO_PORT = '8082';
const BLOCKED_WORK_PATTERN = /enc[o0]re/i;

function parseEnvFile(filePath) {
  const out = {};
  if (!fs.existsSync(filePath)) return out;
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

function loadEnv() {
  const fileEnv = {
    ...parseEnvFile(path.join(MOBILE_DIR, '.env')),
    ...parseEnvFile(ENV_LOCAL),
  };
  // Process env overrides file values, matching Expo CLI precedence.
  return { ...fileEnv, ...process.env };
}

function run(cmd, args, options = {}) {
  const res = spawnSync(cmd, args, {
    cwd: MOBILE_DIR,
    stdio: 'inherit',
    ...options,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) process.exit(res.status ?? 1);
}

function capture(cmd, args, options = {}) {
  return spawnSync(cmd, args, {
    cwd: MOBILE_DIR,
    encoding: 'utf8',
    ...options,
  });
}

function fail(message) {
  console.error(`\n[mobile] ERROR: ${message}\n`);
  process.exit(1);
}

/**
 * Parse a PEM certificate with openssl to extract its SHA-1 fingerprint,
 * Organization (O = Apple Team Name) and Organizational Unit (OU = Apple Team ID).
 * Note: the 10-character ID in parentheses in the CN (e.g. "Apple Development: Name (XXXXXXXXXX)")
 * is the certificate/member ID, NOT the Apple Team ID.
 */
function inspectCertificatePem(pem) {
  const res = capture('openssl', ['x509', '-noout', '-fingerprint', '-sha1', '-subject', '-nameopt', 'sep_multiline'], {
    input: pem,
  });
  if (res.status !== 0 || !res.stdout) return null;
  const fpMatch = /sha1\s+fingerprint=([0-9a-f:]+)/i.exec(res.stdout);
  const sha1 = fpMatch ? fpMatch[1].replace(/:/g, '').toUpperCase() : '';
  const ouMatch = /^\s*OU=(.+)$/m.exec(res.stdout);
  const orgMatch = /^\s*O=(.+)$/m.exec(res.stdout);
  const cnMatch = /^\s*CN=(.+)$/m.exec(res.stdout);
  return {
    sha1,
    teamId: ouMatch ? ouMatch[1].trim() : '',
    teamName: orgMatch ? orgMatch[1].trim() : '',
    cn: cnMatch ? cnMatch[1].trim() : '',
  };
}

/**
 * On macOS, inspect Keychain code-signing identities so we can list available
 * Apple teams (using the certificate's OU / real Team ID and O / org name)
 * and verify the selected APPLE_TEAM_ID is a personal team (not Encore).
 */
function listMacSigningIdentities() {
  if (process.platform !== 'darwin') return [];
  const res = capture('security', ['find-identity', '-v', '-p', 'codesigning']);
  if (res.status !== 0 || !res.stdout) return [];

  const seen = new Map();
  for (const line of res.stdout.split(/\r?\n/)) {
    // Example: 1) 244E7D... "Apple Development: Evan Coons (5PTCC3LRX9)"
    const match = /^\s*\d+\)\s+([0-9A-Fa-f]{40})\s+"([^"]+)"/.exec(line);
    if (!match) continue;
    const sha1 = match[1].toUpperCase();
    const label = match[2];
    const certIdMatch = /\(([A-Z0-9]{10})\)\s*$/.exec(label);
    const certId = certIdMatch ? certIdMatch[1] : '';

    let teamId = '';
    let teamName = '';
    const pemRes = capture('security', ['find-certificate', '-c', label, '-p', '-a']);
    if (pemRes.status === 0 && pemRes.stdout) {
      const pems = pemRes.stdout.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? [];
      for (const pem of pems) {
        const info = inspectCertificatePem(pem);
        if (!info) continue;
        if (info.sha1 === sha1 || pems.length === 1) {
          teamId = info.teamId;
          teamName = info.teamName;
          break;
        }
      }
    }

    if (!teamId) continue;
    const isWork = BLOCKED_WORK_PATTERN.test(label) || BLOCKED_WORK_PATTERN.test(teamName);
    if (!seen.has(teamId)) {
      seen.set(teamId, { teamId, teamName, certId, label, isWork });
    }
  }
  return [...seen.values()];
}

function getProvisioningProfileDirs() {
  if (process.platform !== 'darwin') return [];
  const home = os.homedir();
  return [
    path.join(home, 'Library', 'Developer', 'Xcode', 'UserData', 'Provisioning Profiles'),
    path.join(home, 'Library', 'MobileDevice', 'Provisioning Profiles'),
  ].filter((dir) => fs.existsSync(dir));
}

function hasValidProvisioningProfile(teamId, bundleId, deviceUdid = '') {
  const dirs = getProvisioningProfileDirs();
  const exactAppId = `${teamId}.${bundleId}`;
  const wildcardAppId = `${teamId}.*`;
  const now = Date.now();

  for (const dir of dirs) {
    for (const file of fs.readdirSync(dir)) {
      if (!file.endsWith('.mobileprovision')) continue;
      let raw;
      try {
        raw = fs.readFileSync(path.join(dir, file), 'latin1');
      } catch {
        continue;
      }
      const start = raw.indexOf('<plist');
      const end = raw.indexOf('</plist>');
      if (start === -1 || end === -1) continue;
      const plist = raw.slice(start, end + '</plist>'.length);

      const appIdMatch = /<key>application-identifier<\/key>\s*<string>([^<]+)<\/string>/.exec(plist);
      if (!appIdMatch) continue;
      const appId = appIdMatch[1].trim();
      if (appId !== exactAppId && appId !== wildcardAppId) continue;

      const expMatch = /<key>ExpirationDate<\/key>\s*<date>([^<]+)<\/date>/.exec(plist);
      if (!expMatch || Date.parse(expMatch[1].trim()) <= now) continue;

      if (deviceUdid) {
        const devicesMatch = /<key>ProvisionedDevices<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(plist);
        if (!devicesMatch || !devicesMatch[1].includes(`<string>${deviceUdid}</string>`)) {
          continue;
        }
      }
      return true;
    }
  }
  return false;
}

function findConnectedIosDevice(preferredDevice = '') {
  if (process.platform !== 'darwin') return null;
  const res = capture('xcrun', ['xctrace', 'list', 'devices']);
  if (res.status !== 0 || !res.stdout) return null;

  const devices = [];
  let inDevicesSection = false;
  for (const line of res.stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === '== Devices ==') {
      inDevicesSection = true;
      continue;
    }
    if (trimmed.startsWith('== ')) {
      inDevicesSection = false;
      continue;
    }
    if (!inDevicesSection || !trimmed) continue;
    // Physical iOS devices include an OS version before the UDID:
    // "My iPhone (18.4) (00008140-001055D10A8B001C)"
    // The host Mac does not have an OS version in parentheses.
    const match = /^(.+?)\s+\(\d+(?:\.\d+)+\)\s+\(([0-9A-Fa-f-]+)\)$/.exec(trimmed);
    if (match) {
      devices.push({ name: match[1].trim(), udid: match[2].trim() });
    }
  }
  if (devices.length === 0) return null;
  if (preferredDevice) {
    const wanted = preferredDevice.toLowerCase();
    const matched = devices.find((d) => d.udid.toLowerCase() === wanted || d.name.toLowerCase() === wanted);
    if (matched) return matched;
  }
  return devices[0];
}

function readIosProjectSigning() {
  const iosDir = path.join(MOBILE_DIR, 'ios');
  if (!fs.existsSync(iosDir)) return null;
  const xcodeproj = fs.readdirSync(iosDir).find((name) => name.endsWith('.xcodeproj'));
  if (!xcodeproj) return null;
  const pbxprojPath = path.join(iosDir, xcodeproj, 'project.pbxproj');
  if (!fs.existsSync(pbxprojPath)) return null;
  const content = fs.readFileSync(pbxprojPath, 'utf8');
  const teams = [...new Set([...content.matchAll(/DEVELOPMENT_TEAM\s*=\s*"?([A-Z0-9]{10})"?;/g)].map((m) => m[1]))];
  const bundles = [
    ...new Set([...content.matchAll(/PRODUCT_BUNDLE_IDENTIFIER\s*=\s*"?([^";\s]+)"?;/g)].map((m) => m[1])),
  ];
  return { pbxprojPath, teams, bundles };
}

function cmdSetup() {
  if (!fs.existsSync(ENV_LOCAL)) {
    fs.copyFileSync(ENV_EXAMPLE, ENV_LOCAL);
    console.log('[mobile] Created mobile/.env.local from .env.example (git-ignored).');
  } else {
    console.log('[mobile] Found mobile/.env.local.');
  }
  if (!fs.existsSync(path.join(MOBILE_DIR, 'node_modules'))) {
    console.log('[mobile] Installing dependencies...');
    run('bun', ['install']);
  }
  cmdSigningCheck({ requireAppleTeam: false, checkEas: false });
  console.log('\nNext steps:');
  console.log('  1. Open mobile/.env.local and set APPLE_TEAM_ID to your personal Apple Team ID.');
  if (process.platform === 'darwin') {
    console.log('     Run `bun run signing:teams` to see your installed Apple Team IDs.');
  }
  console.log('  2. Start the Go server in another terminal: `cd app && go run ./server`');
  console.log('  3. Run on your iPhone: `bun run ios:device` (or `bun run android` for Android)');
}

function cmdSigningTeams() {
  if (process.platform !== 'darwin') {
    console.log('[mobile] Apple code-signing identities can only be listed on macOS.');
    console.log('         On your Mac, run `bun run signing:teams` or check Xcode -> Settings -> Accounts.');
    return;
  }
  const identities = listMacSigningIdentities();
  if (identities.length === 0) {
    console.log('[mobile] No Apple Development signing identities found in Keychain yet.');
    console.log('         Open Xcode -> Settings -> Accounts, sign in with your personal Apple ID,');
    console.log('         select your Personal Team, and click "Manage Certificates..." -> "+" -> Apple Development.');
    return;
  }
  console.log('Installed Apple code-signing teams:\n');
  for (const item of identities) {
    const tag = item.isWork ? ' [WORK / DO NOT USE]' : ' [personal candidate]';
    const org = item.teamName ? ` (${item.teamName})` : '';
    console.log(`  ${item.teamId}  ${item.label}${org}${tag}`);
  }
  console.log('\nCopy your personal 10-character Team ID into mobile/.env.local as APPLE_TEAM_ID=...');
}

function cmdSigningCheck({ requireAppleTeam = false, checkEas = false } = {}) {
  const env = loadEnv();
  const teamId = (env.APPLE_TEAM_ID || '').trim();
  const bundleId = (env.IOS_BUNDLE_IDENTIFIER || '').trim() || 'com.openswells.app';
  const expoOwner = (env.EXPO_OWNER || '').trim();
  const blockedIds = (env.BLOCKED_APPLE_TEAM_IDS || '')
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);

  if (expoOwner && BLOCKED_WORK_PATTERN.test(expoOwner)) {
    fail(`EXPO_OWNER="${expoOwner}" looks like a work/Encore org. Set EXPO_OWNER in mobile/.env.local to your personal Expo account.`);
  }

  if (teamId) {
    if (!/^[A-Z0-9]{10}$/i.test(teamId)) {
      fail(`APPLE_TEAM_ID="${teamId}" does not look like a 10-character Apple Team ID. Check Xcode -> Settings -> Accounts.`);
    }
    if (blockedIds.includes(teamId.toUpperCase())) {
      fail(`APPLE_TEAM_ID="${teamId}" is listed in BLOCKED_APPLE_TEAM_IDS. Switch mobile/.env.local to your personal Apple Team ID.`);
    }
    const identities = listMacSigningIdentities();
    const matchedByCertId = identities.find(
      (id) => id.certId && id.certId.toUpperCase() === teamId.toUpperCase() && id.teamId.toUpperCase() !== teamId.toUpperCase(),
    );
    if (matchedByCertId) {
      if (matchedByCertId.isWork) {
        fail(
          `APPLE_TEAM_ID="${teamId}" is a certificate member ID (not a Team ID) belonging to work org "${matchedByCertId.teamName}" (Team ID: ${matchedByCertId.teamId}).\n` +
            'Run `bun run signing:teams` and set APPLE_TEAM_ID in mobile/.env.local to your personal Team ID.',
        );
      }
      fail(
        `APPLE_TEAM_ID="${teamId}" is a certificate member ID, not an Apple Team ID.\n` +
          `Set APPLE_TEAM_ID=${matchedByCertId.teamId} in mobile/.env.local (Team: ${matchedByCertId.teamName || matchedByCertId.label}).`,
      );
    }
    const matched = identities.find((id) => id.teamId.toUpperCase() === teamId.toUpperCase());
    if (matched?.isWork) {
      fail(
        `APPLE_TEAM_ID="${teamId}" resolves to "${matched.teamName || matched.label}" (Encore). Use your personal Apple Team ID instead.`,
      );
    }
  } else if (requireAppleTeam) {
    fail(
      'APPLE_TEAM_ID is not set in mobile/.env.local.\n' +
        'Set APPLE_TEAM_ID to your free Personal Team ID (NOT Encore) so Xcode never picks a work team.\n' +
        'Tip: run `bun run signing:teams` on macOS or check Xcode -> Settings -> Accounts.',
    );
  }

  const iosProject = readIosProjectSigning();
  if (iosProject) {
    if (teamId && (iosProject.teams.length === 0 || iosProject.teams.some((t) => t.toUpperCase() !== teamId.toUpperCase()))) {
      console.log(
        `[mobile] NOTE: mobile/ios/ uses DEVELOPMENT_TEAM=[${iosProject.teams.join(', ') || 'unset'}], ` +
          `but .env.local specifies APPLE_TEAM_ID=${teamId}. Run \`bun run prebuild:ios\` (or \`bun run ios:device\` to auto-sync).`,
      );
    }
    if (iosProject.teams.some((t) => blockedIds.includes(t.toUpperCase()))) {
      fail(`mobile/ios/ still contains a blocked Apple Team ID (${iosProject.teams.join(', ')}). Run \`bun run prebuild:ios\`.`);
    }
    if (iosProject.bundles.length > 0 && !iosProject.bundles.includes(bundleId)) {
      console.log(
        `[mobile] NOTE: mobile/ios/ uses bundle ID [${iosProject.bundles.join(', ')}], ` +
          `but .env.local specifies ${bundleId}. Run \`bun run prebuild:ios\` (or \`bun run ios:device\` to auto-sync).`,
      );
    }
  }

  if (checkEas) {
    const whoami = capture('bunx', ['eas-cli', 'whoami'], { env });
    if (whoami.status !== 0) {
      fail('Not logged in to EAS. Run `bunx eas-cli login` with your PERSONAL Expo account (not Encore).');
    }
    const account = (whoami.stdout || '').trim();
    if (BLOCKED_WORK_PATTERN.test(account)) {
      fail(`EAS CLI is logged in as "${account}". Run \`bunx eas-cli logout && bunx eas-cli login\` with your personal Expo account.`);
    }
    console.log(`[mobile] EAS account OK: ${account}`);
  }

  console.log(
    `[mobile] Signing check OK (iOS team: ${teamId || 'unset (simulator only)'}, bundle: ${bundleId}${expoOwner ? `, expo owner: ${expoOwner}` : ''})`,
  );
  return { env, teamId, bundleId, iosProject };
}

function parseFlagValue(args, names) {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    for (const name of names) {
      if (arg === name && i + 1 < args.length && !args[i + 1].startsWith('-')) {
        return args[i + 1];
      }
      if (arg.startsWith(`${name}=`)) {
        return arg.slice(name.length + 1);
      }
    }
  }
  return '';
}

function cmdIosDevice(extraArgs) {
  if (process.platform !== 'darwin') {
    fail('`bun run ios:device` requires macOS with Xcode to build and sign with a free Personal Team.');
  }
  const { env, teamId, bundleId, iosProject } = cmdSigningCheck({ requireAppleTeam: true, checkEas: false });

  const needsPrebuild =
    !iosProject ||
    iosProject.teams.length === 0 ||
    iosProject.teams.some((t) => t.toUpperCase() !== teamId.toUpperCase()) ||
    !iosProject.bundles.includes(bundleId);

  if (needsPrebuild) {
    console.log(`[mobile] Regenerating ios/ project with APPLE_TEAM_ID=${teamId} (${bundleId})...`);
    run('bunx', ['expo', 'prebuild', '--platform', 'ios', '--clean'], { env });
  }

  // Expo CLI omits `-allowProvisioningUpdates` when DEVELOPMENT_TEAM is already
  // set in project.pbxproj, which causes xcodebuild to fail on first builds,
  // 7-day Personal Team renewals, or new devices/bundle IDs. When no valid
  // local provisioning profile matches (teamId, bundleId, device), run
  // xcodebuild once with provisioning updates enabled so Xcode creates/downloads
  // the profile and warms DerivedData before `expo run:ios` installs & launches.
  const preferredDevice = parseFlagValue(extraArgs, ['--device', '-d']);
  const configuration = parseFlagValue(extraArgs, ['--configuration']) || 'Debug';
  const device = findConnectedIosDevice(preferredDevice);
  const workspace = path.join(MOBILE_DIR, 'ios', 'OpenSwells.xcworkspace');

  if (fs.existsSync(workspace) && !hasValidProvisioningProfile(teamId, bundleId, device?.udid || '')) {
    const destination = device ? `id=${device.udid}` : 'generic/platform=iOS';
    console.log(
      `[mobile] No valid provisioning profile found for ${teamId}.${bundleId}` +
        `${device ? ` on ${device.name}` : ''}; running xcodebuild with -allowProvisioningUpdates...`,
    );
    const res = spawnSync(
      'xcodebuild',
      [
        '-workspace',
        workspace,
        '-configuration',
        configuration,
        '-scheme',
        'OpenSwells',
        '-destination',
        destination,
        `DEVELOPMENT_TEAM=${teamId}`,
        '-allowProvisioningUpdates',
        '-allowProvisioningDeviceRegistration',
        'COCOAPODS_PARALLEL_CODE_SIGN=true',
        'COMPILER_INDEX_STORE_ENABLE=NO',
      ],
      { cwd: MOBILE_DIR, stdio: 'inherit', env },
    );
    if (res.error) throw res.error;
    if (res.status !== 0) {
      fail(
        `xcodebuild provisioning/build failed (exit ${res.status}).\n` +
          `If Xcode reported that "${bundleId}" is unavailable for team ${teamId}, set a unique\n` +
          'IOS_BUNDLE_IDENTIFIER (e.g. com.yourname.openswells) in mobile/.env.local and re-run `bun run ios:device`.',
      );
    }
  }

  // Expo rejects a repeated device flag, so only add ours (which opens the
  // device picker) when the caller didn't pass one.
  const hasDeviceFlag = extraArgs.some((arg) => /^(--device|-d)(=|$)/.test(arg));
  const deviceArgs = hasDeviceFlag ? [] : ['--device'];
  run('bunx', ['expo', 'run:ios', ...deviceArgs, '--port', METRO_PORT, ...extraArgs], { env });
}

function cmdEasBuild(args) {
  const [profile = 'preview', platform = 'android', ...rest] = args;
  const { env } = cmdSigningCheck({ requireAppleTeam: false, checkEas: true });
  run('bunx', ['eas-cli', 'build', '--profile', profile, '--platform', platform, ...rest], { env });
}

const [command, ...args] = process.argv.slice(2);

switch (command) {
  case 'setup':
    cmdSetup();
    break;
  case 'signing:teams':
    cmdSigningTeams();
    break;
  case 'signing:check':
    cmdSigningCheck({
      requireAppleTeam: args.includes('--require-apple-team'),
      checkEas: args.includes('--eas'),
    });
    break;
  case 'ios:device':
    cmdIosDevice(args);
    break;
  case 'eas:build':
    cmdEasBuild(args);
    break;
  default:
    console.log('Usage: node scripts/mobile.mjs <setup|signing:teams|signing:check|ios:device|eas:build>');
    process.exit(1);
}
