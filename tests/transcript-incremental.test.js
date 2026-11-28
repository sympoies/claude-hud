import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseTranscript, _setTranscriptCacheLimitsForTests } from '../dist/transcript.js';

// A refresh must cost roughly the same however large the transcript is, and
// must show exactly what a from-scratch parse of the same bytes would show.

const T0 = Date.parse('2024-01-01T00:00:00.000Z');
const iso = (seconds) => new Date(T0 + seconds * 1000).toISOString();

function line(entry) {
  return `${JSON.stringify(entry)}\n`;
}

// One conversational turn exercising every kind of state the parser carries:
// tools with results, an MCP tool that fails, a todo list, an agent, token
// usage keyed by message id, a compaction, an advisor model and a title.
function turn(n, padding = 0) {
  const at = n * 10;
  const blob = 'x'.repeat(padding);
  const out = [
    { type: 'user', timestamp: iso(at), message: { content: `prompt ${n} ${blob}` } },
    {
      type: 'assistant',
      timestamp: iso(at + 1),
      requestId: `req-${n}`,
      advisorModel: n % 7 === 0 ? 'claude-opus-4-7' : undefined,
      message: {
        id: `msg-${n}`,
        model: 'claude-sonnet-4-5',
        usage: {
          input_tokens: 10 + n,
          output_tokens: 5,
          cache_creation_input_tokens: 3,
          cache_read_input_tokens: 100,
          cache_creation: { ephemeral_5m_input_tokens: n % 2 === 0 ? 3 : 0 },
        },
        content: [
          { type: 'tool_use', id: `read-${n}`, name: 'Read', input: { file_path: `/src/file-${n}.ts` } },
          { type: 'tool_use', id: `mcp-${n}`, name: `mcp__srv${n % 3}__lookup`, input: {} },
        ],
      },
    },
    {
      type: 'user',
      timestamp: iso(at + 2),
      message: {
        content: [
          { type: 'tool_result', tool_use_id: `read-${n}`, content: blob },
          { type: 'tool_result', tool_use_id: `mcp-${n}`, is_error: n % 4 === 0, content: 'r' },
        ],
      },
    },
  ];
  if (n % 5 === 0) {
    out.push({
      type: 'assistant',
      timestamp: iso(at + 3),
      requestId: `req-${n}b`,
      message: {
        id: `msg-${n}b`,
        usage: { input_tokens: 1, output_tokens: 1 },
        content: [
          {
            type: 'tool_use',
            id: `todo-${n}`,
            name: 'TodoWrite',
            input: { todos: [{ content: `step ${n}`, status: 'in_progress' }, { content: 'ship', status: 'pending' }] },
          },
          { type: 'tool_use', id: `agent-${n}`, name: 'Agent', input: { subagent_type: 'explore', description: `look ${n}` } },
        ],
      },
    });
    out.push({
      type: 'user',
      timestamp: iso(at + 4),
      toolUseResult: { resolvedModel: 'claude-haiku-4-5' },
      message: { content: [{ type: 'tool_result', tool_use_id: `agent-${n}` }] },
    });
  }
  if (n % 11 === 0) {
    out.push({
      type: 'system',
      subtype: 'compact_boundary',
      timestamp: iso(at + 5),
      compactMetadata: { trigger: 'auto', postTokens: 1000 + n },
    });
  }
  if (n === 3) {
    out.push({ type: 'custom-title', customTitle: 'incremental fixture' });
  }
  return out.map(line).join('');
}

function turns(from, to, padding) {
  let text = '';
  for (let n = from; n < to; n += 1) text += turn(n, padding);
  return text;
}

async function withEnv(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), 'claude-hud-incr-'));
  const configDir = path.join(dir, '.claude-test');
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = configDir;
  try {
    return await fn({
      dir,
      configDir,
      cacheDir: path.join(configDir, 'plugins', 'claude-hud', 'transcript-cache'),
    });
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previous;
    _setTranscriptCacheLimitsForTests(null);
    await rm(dir, { recursive: true, force: true });
  }
}

// What a refresh with no usable cache shows for these exact bytes.
async function parseFresh(content) {
  return withEnv(async ({ dir }) => {
    const file = path.join(dir, 'fresh.jsonl');
    fs.writeFileSync(file, content);
    return parseTranscript(file);
  });
}

// The cache stores JSON, which drops keys holding undefined; the renderer cannot
// tell the difference, so equality is judged on the JSON form.
function normalize(data) {
  return JSON.parse(JSON.stringify(data));
}

function readAll(file) {
  return fs.readFileSync(file);
}

async function assertMatchesFresh(file, message) {
  const actual = await parseTranscript(file);
  const expected = await parseFresh(readAll(file));
  assert.deepEqual(normalize(actual), normalize(expected), message);
  return actual;
}

async function countBytesRead(fn) {
  const realRead = fs.read;
  const realReadSync = fs.readSync;
  let bytes = 0;
  fs.read = function patchedRead(...args) {
    const last = args.length - 1;
    const callback = args[last];
    if (typeof callback === 'function') {
      args[last] = function counted(err, n, ...rest) {
        if (!err) bytes += n;
        return callback.call(this, err, n, ...rest);
      };
    }
    return realRead.apply(this, args);
  };
  fs.readSync = function patchedReadSync(...args) {
    const n = realReadSync.apply(this, args);
    bytes += n;
    return n;
  };
  syncBuiltinESMExports();
  try {
    await fn();
  } finally {
    fs.read = realRead;
    fs.readSync = realReadSync;
    syncBuiltinESMExports();
  }
  return bytes;
}

test('a refresh after a small append reads only the appended bytes', async () => {
  await withEnv(async ({ dir }) => {
    const file = path.join(dir, 'big.jsonl');
    fs.writeFileSync(file, turns(0, 4000, 3000));
    const size = fs.statSync(file).size;
    assert.ok(size > 12 * 1024 * 1024, `fixture should be large, got ${size}`);

    await parseTranscript(file);

    const unchanged = await countBytesRead(() => parseTranscript(file));
    assert.ok(unchanged < 1024 * 1024, `an unchanged transcript read ${unchanged} bytes`);

    const appended = turn(4000, 3000);
    fs.appendFileSync(file, appended);
    const afterAppend = await countBytesRead(() => parseTranscript(file));
    assert.ok(
      afterAppend < Buffer.byteLength(appended) + 1024 * 1024,
      `a ${Buffer.byteLength(appended)}-byte append read ${afterAppend} bytes of a ${size}-byte transcript`,
    );

    await assertMatchesFresh(file, 'incremental result must equal a full parse');
  });
});

test('appends in any chunking show the same data as a full parse', async () => {
  await withEnv(async ({ dir }) => {
    const file = path.join(dir, 'appends.jsonl');
    const all = turns(0, 30, 50);
    // Cut at arbitrary byte offsets, including inside lines.
    const cuts = [0, 1, 700, 701, 1900, 4096, 9001, Buffer.byteLength(all)];
    const bytes = Buffer.from(all);
    fs.writeFileSync(file, '');
    for (let i = 1; i < cuts.length; i += 1) {
      fs.appendFileSync(file, bytes.subarray(cuts[i - 1], cuts[i]));
      await assertMatchesFresh(file, `after appending up to byte ${cuts[i]}`);
    }
  });
});

test('an incomplete last line is not consumed and is picked up once completed', async () => {
  await withEnv(async ({ dir }) => {
    const file = path.join(dir, 'partial.jsonl');
    const head = turns(0, 6, 10);
    const next = line({
      type: 'assistant',
      timestamp: iso(1000),
      message: {
        id: 'msg-late',
        usage: { input_tokens: 777, output_tokens: 1 },
        content: [{ type: 'tool_use', id: 'late-1', name: 'Read', input: { file_path: '/late.ts' } }],
      },
    });
    const cut = Math.floor(next.length / 2);

    fs.writeFileSync(file, head + next.slice(0, cut));
    const midWrite = await assertMatchesFresh(file, 'while the last line is half written');
    assert.equal(midWrite.tools.some((tool) => tool.id === 'late-1'), false);

    fs.appendFileSync(file, next.slice(cut));
    const completed = await assertMatchesFresh(file, 'once the last line is complete');
    assert.equal(completed.tools.at(-1).id, 'late-1');
    assert.equal(completed.sessionTokens.inputTokens - midWrite.sessionTokens.inputTokens, 777);
  });
});

test('a final line without a trailing newline is shown, then not double counted when the newline arrives', async () => {
  await withEnv(async ({ dir }) => {
    const file = path.join(dir, 'no-newline.jsonl');
    const last = JSON.stringify({
      type: 'assistant',
      timestamp: iso(500),
      message: { id: 'msg-x', usage: { input_tokens: 40, output_tokens: 2 } },
    });

    fs.writeFileSync(file, turns(0, 3, 0) + last);
    const before = await assertMatchesFresh(file, 'complete JSON without newline');
    fs.appendFileSync(file, '\n');
    const after = await assertMatchesFresh(file, 'after the newline arrives');
    assert.deepEqual(after.sessionTokens, before.sessionTokens);
  });
});

test('consecutive duplicate usage records are deduplicated across an append boundary', async () => {
  await withEnv(async ({ dir }) => {
    const file = path.join(dir, 'dual-logged.jsonl');
    const dup = line({
      type: 'assistant',
      timestamp: iso(1),
      message: { usage: { input_tokens: 9, output_tokens: 9 } },
    });

    fs.writeFileSync(file, dup);
    await assertMatchesFresh(file, 'first record');
    fs.appendFileSync(file, dup);
    const result = await assertMatchesFresh(file, 'duplicate appended in a later refresh');
    assert.equal(result.sessionTokens.inputTokens, 9);
  });
});

test('truncation rebuilds from the new content', async () => {
  await withEnv(async ({ dir }) => {
    const file = path.join(dir, 'truncated.jsonl');
    fs.writeFileSync(file, turns(0, 40, 20));
    await parseTranscript(file);

    fs.truncateSync(file, 0);
    fs.writeFileSync(file, turns(100, 103, 20));
    const result = await assertMatchesFresh(file, 'after truncation');
    assert.equal(result.tools.at(-1).id, 'mcp-102');
  });
});

test('an in-place rewrite that grows the file rebuilds instead of resuming', async () => {
  await withEnv(async ({ dir }) => {
    const file = path.join(dir, 'rewritten.jsonl');
    fs.writeFileSync(file, turns(0, 10, 20));
    const inode = fs.statSync(file).ino;
    await parseTranscript(file);

    fs.writeFileSync(file, turns(200, 240, 20));
    assert.equal(fs.statSync(file).ino, inode, 'same inode, bigger file');
    const result = await assertMatchesFresh(file, 'after an in-place rewrite');
    assert.equal(result.tools.at(-1).id, 'mcp-239');
  });
});

test('rotation to a new file at the same path rebuilds from the new file', async () => {
  await withEnv(async ({ dir }) => {
    const file = path.join(dir, 'rotated.jsonl');
    fs.writeFileSync(file, turns(0, 10, 20));
    await parseTranscript(file);

    fs.renameSync(file, path.join(dir, 'rotated.jsonl.1'));
    fs.writeFileSync(file, turns(300, 330, 20));
    const result = await assertMatchesFresh(file, 'after rotation');
    assert.equal(result.tools.at(-1).id, 'mcp-329');
  });
});

// An early record rewritten in place, with the bytes just before the old end of
// file left exactly as they were and the file then grown, still has to show what
// a full parse shows.
for (const [name, bulkBytes] of [['small', 10_000], ['large', 3 * 1024 * 1024]]) {
  test(`an early rewrite that leaves the tail intact rebuilds (${name} file)`, async () => {
    await withEnv(async ({ dir }) => {
      const file = path.join(dir, `prefix-rewrite-${name}.jsonl`);
      const first = line({
        type: 'assistant',
        timestamp: iso(1),
        message: { id: 'msg-first', usage: { input_tokens: 100, output_tokens: 1 } },
      });
      const bulk = line({ type: 'user', timestamp: iso(2), message: { content: 'y'.repeat(bulkBytes) } });
      const compaction = line({
        type: 'system',
        subtype: 'compact_boundary',
        timestamp: iso(3),
        compactMetadata: { trigger: 'auto', postTokens: 5 },
      });

      fs.writeFileSync(file, first + bulk);
      const inode = fs.statSync(file).ino;
      assert.equal((await parseTranscript(file)).sessionTokens.inputTokens, 100);

      fs.writeFileSync(file, first.replace('"input_tokens":100', '"input_tokens":900') + bulk + compaction);
      assert.equal(fs.statSync(file).ino, inode);
      const result = await assertMatchesFresh(file, 'after rewriting the first record');
      assert.equal(result.sessionTokens.inputTokens, 900);
    });
  });
}

test('a corrupt cache file rebuilds from the transcript', async () => {
  await withEnv(async ({ dir, cacheDir }) => {
    const file = path.join(dir, 'corrupt.jsonl');
    fs.writeFileSync(file, turns(0, 12, 20));
    await parseTranscript(file);

    const [entry] = fs.readdirSync(cacheDir).filter((name) => name.endsWith('.json'));
    fs.writeFileSync(path.join(cacheDir, entry), '{"version":');
    fs.appendFileSync(file, turn(12, 20));
    await assertMatchesFresh(file, 'after the cache was corrupted');
  });
});

test('cache files are private and concurrent refreshes leave a usable cache', async () => {
  await withEnv(async ({ dir, cacheDir }) => {
    const file = path.join(dir, 'concurrent.jsonl');
    fs.writeFileSync(file, turns(0, 30, 20));

    for (let round = 0; round < 5; round += 1) {
      fs.appendFileSync(file, turns(30 + round * 3, 33 + round * 3, 20));
      const results = await Promise.all(Array.from({ length: 8 }, () => parseTranscript(file)));
      const expected = await parseFresh(readAll(file));
      for (const result of results) {
        assert.deepEqual(normalize(result), normalize(expected));
      }
    }

    const names = fs.readdirSync(cacheDir);
    assert.deepEqual(names.filter((name) => !name.endsWith('.json') && name !== '.swept'), [],
      'no temporary files may be left behind');
    for (const name of names) {
      assert.equal(fs.statSync(path.join(cacheDir, name)).mode & 0o777, 0o600);
    }
    await assertMatchesFresh(file, 'after concurrent refreshes');
  });
});

test('sweeping removes entries for transcripts that no longer exist', async () => {
  await withEnv(async ({ dir, cacheDir }) => {
    const gone = path.join(dir, 'gone.jsonl');
    const kept = path.join(dir, 'kept.jsonl');
    fs.writeFileSync(gone, turns(0, 3, 0));
    fs.writeFileSync(kept, turns(0, 3, 0));
    await parseTranscript(gone);
    await parseTranscript(kept);
    assert.equal(fs.readdirSync(cacheDir).filter((name) => name.endsWith('.json')).length, 2);

    fs.rmSync(gone);
    // The sweep is rate limited; let the last one look old.
    const marker = path.join(cacheDir, '.swept');
    const old = new Date(Date.now() - 24 * 3600 * 1000);
    fs.utimesSync(marker, old, old);
    fs.appendFileSync(kept, turn(3, 0));
    await parseTranscript(kept);

    assert.equal(fs.readdirSync(cacheDir).filter((name) => name.endsWith('.json')).length, 1);
  });
});

test('sweeping keeps the cache under its size bound, dropping the least recently used entries', async () => {
  await withEnv(async ({ dir, cacheDir }) => {
    const files = ['a', 'b', 'c'].map((name) => path.join(dir, `${name}.jsonl`));
    for (const [index, file] of files.entries()) {
      fs.writeFileSync(file, turns(0, 20, 0));
      await parseTranscript(file);
      const age = new Date(Date.now() - (files.length - index) * 60_000);
      for (const name of fs.readdirSync(cacheDir)) {
        const entry = path.join(cacheDir, name);
        if (name.endsWith('.json') && fs.statSync(entry).mtimeMs > age.getTime()) {
          fs.utimesSync(entry, age, age);
        }
      }
    }
    const sizes = fs.readdirSync(cacheDir).filter((name) => name.endsWith('.json'))
      .map((name) => fs.statSync(path.join(cacheDir, name)).size);
    const one = Math.max(...sizes);

    _setTranscriptCacheLimitsForTests({ maxTotalBytes: Math.floor(one * 2.5) });
    const marker = path.join(cacheDir, '.swept');
    const old = new Date(Date.now() - 24 * 3600 * 1000);
    fs.utimesSync(marker, old, old);
    fs.appendFileSync(files[2], turn(20, 0));
    await parseTranscript(files[2]);

    const remaining = fs.readdirSync(cacheDir).filter((name) => name.endsWith('.json'));
    assert.ok(remaining.length < 3, 'at least the oldest entry must be dropped');
    const total = remaining.reduce((sum, name) => sum + fs.statSync(path.join(cacheDir, name)).size, 0);
    assert.ok(total <= Math.floor(one * 2.5), `cache holds ${total} bytes`);
    // The entry just written is the most recently used and must survive.
    await assertMatchesFresh(files[2], 'newest entry still usable');
  });
});

test('a symlinked cache directory is refused and nothing outside it is touched', async () => {
  await withEnv(async ({ dir, cacheDir }) => {
    const outside = path.join(dir, 'outside');
    const sentinel = path.join(outside, 'unrelated.json');
    fs.mkdirSync(outside);
    fs.writeFileSync(sentinel, 'keep');
    fs.chmodSync(sentinel, 0o644);
    fs.chmodSync(outside, 0o755);
    fs.mkdirSync(path.dirname(cacheDir), { recursive: true });
    fs.symlinkSync(outside, cacheDir);

    const file = path.join(dir, 'linked.jsonl');
    fs.writeFileSync(file, turns(0, 5, 0));
    await assertMatchesFresh(file, 'with the cache directory replaced by a link');
    fs.appendFileSync(file, turn(5, 0));
    await assertMatchesFresh(file, 'after an append');

    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'keep');
    assert.deepEqual(fs.readdirSync(outside), ['unrelated.json']);
    assert.equal(fs.statSync(sentinel).mode & 0o777, 0o644);
    assert.equal(fs.statSync(outside).mode & 0o777, 0o755);
  });
});

test('a symlinked sweep marker is not written through', async () => {
  await withEnv(async ({ dir, cacheDir }) => {
    const file = path.join(dir, 'marker.jsonl');
    fs.writeFileSync(file, turns(0, 3, 0));
    await parseTranscript(file);

    const sentinel = path.join(dir, 'sentinel.txt');
    fs.writeFileSync(sentinel, 'keep');
    const old = new Date(Date.now() - 24 * 3600 * 1000);
    fs.utimesSync(sentinel, old, old);
    const marker = path.join(cacheDir, '.swept');
    fs.rmSync(marker);
    fs.symlinkSync(sentinel, marker);

    fs.appendFileSync(file, turn(3, 0));
    await assertMatchesFresh(file, 'with the marker replaced by a link');
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'keep');
  });
});

test('an entry larger than the whole cache budget is not kept', async () => {
  await withEnv(async ({ dir, cacheDir }) => {
    const file = path.join(dir, 'oversized.jsonl');
    fs.writeFileSync(file, turns(0, 5, 0));
    _setTranscriptCacheLimitsForTests({ maxTotalBytes: 100 });

    await parseTranscript(file);
    fs.appendFileSync(file, turn(5, 0));
    await parseTranscript(file);
    assert.deepEqual(fs.readdirSync(cacheDir).filter((name) => name.endsWith('.json')), []);

    await assertMatchesFresh(file, 'the parsed data is still returned');
  });
});
