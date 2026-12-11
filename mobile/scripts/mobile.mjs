#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const MOBILE_DIR = path.resolve(SCRIPT_DIR, '..');
const ENV_LOCAL = path.join(MOBILE_DIR, '.env.local');
const ENV_EXAMPLE = path.join(MOBILE_DIR, '.env.example');
const METRO_PORT = '8082';
const BLOCKED_WORK_PATTERN = /encore/i;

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
 * On macOS, inspect Keychain code-signing identities so we can list available
 * Apple teams and verify the selected APPLE_TEAM_ID is a personal team (not Encore).
 */
function listMacSigningIdentities() {
  if (process.platform !== 'darwin') return [];
  const res = capture('security', ['find-identity', '-v', '-p', 'codesigning']);
  if (res.status !== 0 || !res.stdout) return [];
  const seen = new Map();
  for (const line of res.stdout.split(/\r?\n/)) {
    // Example: 1) ABC... "Apple Development: Evan Coons (ABCDE12345)"
    const match = /"([^"]+\(([A-Z0-9]{10})\))"/.exec(line);
    if (!match) continue;
    const [, label, teamId] = match;
    if (!seen.has(teamId)) {
      seen.set(teamId, { teamId, label, isWork: BLOCKED_WORK_PATTERN.test(label) });
    }
  }
  return [...seen.values()];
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
    console.log(`  ${item.teamId}  ${item.label}${tag}`);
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
    const matched = identities.find((id) => id.teamId.toUpperCase() === teamId.toUpperCase());
    if (matched?.isWork) {
      fail(`APPLE_TEAM_ID="${teamId}" resolves to "${matched.label}" (Encore). Use your personal Apple Team ID instead.`);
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

  run('bunx', ['expo', 'run:ios', '--device', '--port', METRO_PORT, ...extraArgs], { env });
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
