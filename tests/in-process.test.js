// The fork's opt-in single-process render (CLAUDE_HUD_IN_PROCESS=1 under Bun). It must show what the caged
// render shows and, unlike Bun's default relay to Node, run in the one process. Skipped without Bun.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { fileURLToPath } from 'node:url';
import { cageEnv, scrubEnv } from '../hud.mjs';

const entry = fileURLToPath(new URL('../hud.mjs', import.meta.url));
const collectorEntry = fileURLToPath(new URL('../collector.mjs', import.meta.url));
const bun = spawnSync('bun', ['--version'], { encoding: 'utf8' }).status === 0;

async function render(runtime, env, { config = {}, entries = [], git = false } = {}) {
  const home = await mkdtemp(path.join(tmpdir(), 'hud-in-process-'));
  try {
    const configDir = path.join(home, '.claude');
    const hudDir = path.join(configDir, 'plugins', 'claude-hud');
    const project = path.join(home, 'my-project');
    const transcript = path.join(home, 'transcript.jsonl');
    await mkdir(hudDir, { recursive: true });
    await mkdir(project);
    if (git) spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: project, env: { PATH: process.env.PATH, HOME: home } });
    await writeFile(path.join(hudDir, 'config.json'), JSON.stringify(config));
    await writeFile(transcript, entries.map((entry) => `${JSON.stringify(entry)}\n`).join(''));
    const stdin = JSON.stringify({
      model: { display_name: 'Opus' },
      cwd: project,
      workspace: { current_dir: project },
      transcript_path: transcript,
      context_window: { used_percentage: 45, context_window_size: 200_000 },
      rate_limits: { five_hour: { used_percentage: 25 } },
    });
    const run = spawnSync(runtime, runtime === 'bun' ? ['--env-file', '/dev/null', entry] : [entry], {
      input: stdin,
      encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: home, CLAUDE_CONFIG_DIR: configDir, COLUMNS: '120', ...env },
    });
    const heartbeat = JSON.parse(await readFile(path.join(hudDir, 'heartbeat.json'), 'utf8'));
    return { ...run, home: home.replaceAll(home, '<HOME>'), runtime: heartbeat.runtime, stdout: run.stdout.replaceAll(home, '<HOME>') };
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

const tools = [
  { type: 'assistant', timestamp: '2026-10-01T00:00:00.000Z', message: { content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/a/b.ts' } }] } },
  { type: 'user', timestamp: '2026-10-01T00:00:01.000Z', message: { content: [{ type: 'tool_result', tool_use_id: 't1' }] } },
];

test('scrubEnv cuts process.env to the cage list, keeping the real PATH and normalised Anthropic variables', () => {
  const env = {
    PATH: '/usr/bin:/bin',
    HOME: '/home/u',
    COLUMNS: '120',
    CLAUDE_CONFIG_DIR: '/home/u/.claude',
    ANTHROPIC_API_KEY: 'sk-secret',
    ANTHROPIC_BASE_URL: 'https://user:pw@proxy.example/v1?token=x',
    ANTHROPIC_API_BASE_URL: 'not a url',
    ANTHROPIC_AUTH_TOKEN: 'tok',
    CLAUDE_CODE_OAUTH_TOKEN: 'oauth',
    GITHUB_TOKEN: 'ghp',
    SSH_AUTH_SOCK: '/tmp/agent',
  };
  const caged = cageEnv(env);
  scrubEnv(env);
  assert.deepEqual(env, { ...caged, PATH: '/usr/bin:/bin' });
  assert.equal(env.ANTHROPIC_API_KEY, 'set');
  assert.equal(env.ANTHROPIC_BASE_URL, 'https://proxy.example/v1');

  const bare = { ANTHROPIC_API_KEY: ' ', OTHER: '1' };
  scrubEnv(bare);
  assert.deepEqual(bare, {}, 'no PATH to keep, no key to report');
});

test('in-process logic cannot see a planted token variable', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'hud-in-process-'));
  const script = `
    import { runInProcess } from ${JSON.stringify(entry)};
    import { claudePaths } from ${JSON.stringify(collectorEntry)};
    const seen = {};
    const load = async () => ({ respond: async () => { Object.assign(seen, process.env); return { lines: [] }; } });
    await runInProcess({ stdin: null, now: 0, probes: async () => ({}), paths: claudePaths(process.env), env: process.env }, load);
    process.stdout.write(JSON.stringify(seen));
  `;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      HOME: home,
      ANTHROPIC_AUTH_TOKEN: 'planted-secret',
      CLAUDE_CODE_OAUTH_TOKEN: 'planted-secret',
      ANTHROPIC_API_KEY: 'sk-planted',
      CLAUDE_HUD_IN_PROCESS: '1',
    },
  });
  await rm(home, { recursive: true, force: true });
  assert.equal(run.status, 0, run.stderr);
  const seen = JSON.parse(run.stdout);
  assert.deepEqual(Object.keys(seen).sort(), ['ANTHROPIC_API_KEY', 'HOME', 'PATH']);
  assert.equal(seen.ANTHROPIC_API_KEY, 'set');
  assert.doesNotMatch(run.stdout, /planted/);
});

test('under Bun the opt-in renders in one process and shows what the caged render shows', { skip: !bun }, async () => {
  const options = { config: { display: { showTools: true, usageValue: 'remaining' } }, entries: tools, git: true };
  const caged = await render('node', {}, options);
  const relayed = await render('bun', {}, options);
  const single = await render('bun', { CLAUDE_HUD_IN_PROCESS: '1' }, options);

  assert.equal(caged.status, 0, caged.stderr);
  assert.equal(single.status, 0, single.stderr);
  assert.match(single.stdout, /\[Opus\]/);
  assert.match(single.stdout, /Read/);
  assert.match(single.stdout, /75% left/);
  assert.match(stripVTControlCharacters(single.stdout), /git:\(main\)/, 'git probes still find git after the environment is cut');
  assert.equal(single.stdout, caged.stdout);
  assert.equal(relayed.stdout, caged.stdout);
  assert.match(single.runtime, /^bun /, 'rendered by Bun itself');
  assert.match(relayed.runtime, /^v\d/, 'without the opt-in Bun relays to Node');
});

test('the opt-in changes nothing under Node, where the cage stays', async () => {
  const caged = await render('node', {});
  const flagged = await render('node', { CLAUDE_HUD_IN_PROCESS: '1' });
  assert.equal(flagged.stdout, caged.stdout);
  assert.match(flagged.runtime, /^v\d/);
});
