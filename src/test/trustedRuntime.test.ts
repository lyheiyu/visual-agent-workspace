import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'node:path';
import * as os from 'node:os';
import * as fs from 'node:fs';
import { serverEnv } from '../agents/opencode/OpenCodeServer';

test('isolated runtime disables project discovery and does not register experimental hooks', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vaw-trusted-'));
  const env = serverEnv({ homeDir: home, workspaceRoot: home, executable: 'unused', model: 'gpt-oss:20b', ollamaBaseUrl: 'http://127.0.0.1:11434', contextLimit: 32768, outputLimit: 4096, profile: 'approved-write' }, 'test-password');
  assert.equal(env.OPENCODE_DISABLE_PROJECT_CONFIG, '1');
  assert.equal(env.OPENCODE_DISABLE_DEFAULT_PLUGINS, '1');
  assert.equal(env.OPENCODE_DISABLE_EXTERNAL_SKILLS, '1');
  assert.equal(env.XDG_CONFIG_HOME, path.join(home, 'trusted-runtime-v1', 'config'));
  assert.equal(env.USERPROFILE, process.env.USERPROFILE);
  const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT!);
  assert.equal(config.plugin, undefined);
  assert.equal(config.permission.external_directory, 'deny');
  assert.equal(config.permission.bash, 'ask');
  assert.equal(config.permission.edit['*'], 'ask');
  // Retained as an inspectable disposable fixture; no user directories touched.
});
