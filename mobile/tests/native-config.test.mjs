import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../node_modules/expo-modules-autolinking/scripts/ios/precompiled_modules.rb', import.meta.url), 'utf8');
const selection = source.match(/config_detect = <<~SH\.chomp\n([\s\S]*?)\n\s*SH/)[1];

for (const [configuration, definitions, expected] of [
  ['Debug', 'COCOAPODS=1 EXPO_MODULES_CORE_VERSION=56.0.17', 'debug'],
  ['Release', 'COCOAPODS=1', 'release'],
  ['Development', 'COCOAPODS=1 DEBUG=1', 'debug'],
]) {
  test(`Expo framework selection: ${configuration} (${definitions})`, () => {
    const result = spawnSync('/bin/sh', ['-c', `${selection}\nprintf '%s' "$CONFIG"`], {
      encoding: 'utf8',
      env: { ...process.env, CONFIGURATION: configuration, GCC_PREPROCESSOR_DEFINITIONS: definitions },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, expected);
  });
}

for (const [path, functionName] of [
  ['scripts/replace-rncore-version.js', 'shouldReplaceRnCoreConfiguration'],
  ['third-party-podspecs/replace_dependencies_version.js', 'shouldReplaceRnDepsConfiguration'],
]) {
  const script = readFileSync(new URL(`../node_modules/react-native/${path}`, import.meta.url), 'utf8');
  const start = script.indexOf(`function ${functionName}(`);
  const selector = script.slice(start, script.indexOf('\nfunction ', start + 1));

  for (const [installed, requested, expected] of [
    [null, 'Debug', true],
    [null, 'Release', true],
    ['Debug', 'Debug', false],
    ['Release', 'Release', false],
    ['Release', 'Debug', true],
    ['Debug', 'Release', true],
  ]) {
    test(`${functionName}: ${installed ?? 'missing marker'} → ${requested}`, () => {
      const replace = runInNewContext(`${selector}\n${functionName}(${JSON.stringify(requested)})`, {
        LAST_BUILD_FILENAME: 'configuration-marker',
        fs: {
          existsSync: () => installed !== null,
          readFileSync: () => Buffer.from(installed),
        },
        console: { log() {} },
      });
      assert.equal(replace, expected);
    });
  }
}
