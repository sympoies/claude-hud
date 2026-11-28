import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { getHudPluginDir } from './claude-config-dir.js';
import { createDebug } from './debug.js';
import type { TranscriptData, ToolEntry, AgentEntry, TodoItem, SessionTokenUsage } from './types.js';
import { sanitizeDisplayText } from './utils/sanitize.js';
import { sanitizeTranscriptModel } from './model-source.js';
import {
  isDetectedPromptCacheTtl,
  PROMPT_CACHE_TTL_1H_SECONDS,
  PROMPT_CACHE_TTL_5M_SECONDS,
} from './constants.js';

const debug = createDebug('transcript');

interface TranscriptLine {
  timestamp?: string;
  type?: string;
  subtype?: string;
  operation?: string;
  content?: string;
  slug?: string;
  customTitle?: string;
  // True on subagent (Task tool) records. These are interleaved into the main
  // session's transcript but belong to a separate conversation with its own
  // prompt cache.
  isSidechain?: boolean;
  // Shared by every record that came out of one API request. A single request
  // usually writes several assistant records, so this is what groups them back
  // together when locating the request's start.
  requestId?: string;
  // Top-level field stamped onto every assistant record after `/advisor` is
  // set. Holds the canonical advisor model ID (e.g. "claude-opus-4-7").
  advisorModel?: string;
  message?: {
    id?: unknown;
    // Usually an array of content blocks, but slash-command records (e.g.
    // `/effort`) store their output as a raw string.
    content?: ContentBlock[] | string;
    model?: unknown;
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      cache_creation_input_tokens?: number;
      cache_read_input_tokens?: number;
      // Per-tier breakdown of the cache write, reporting which TTL the request
      // actually used. A request that only reads the cache writes nothing and
      // leaves both counters at zero.
      cache_creation?: {
        ephemeral_1h_input_tokens?: number;
        ephemeral_5m_input_tokens?: number;
      };
    };
  };
  // Result payload the harness stamps onto the record carrying a tool_result
  // block. For Agent calls it reports `resolvedModel`, the model the subagent
  // actually runs on — the only source when the caller inherits the session
  // model instead of passing `model` explicitly.
  toolUseResult?: {
    resolvedModel?: unknown;
    isAsync?: unknown;
    status?: unknown;
  };
  compactMetadata?: {
    trigger?: string;
    preTokens?: number;
    postTokens?: number;
    durationMs?: number;
  };
  // Harness state markers; `ultra_effort_enter` / `ultra_effort_exit` track
  // entering / leaving ultracode effort.
  attachment?: {
    type?: string;
  };
}

interface ContentBlock {
  type: string;
  id?: string;
  name?: string;
  text?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  is_error?: boolean;
}

// Everything the parser has derived from the transcript so far. A refresh
// resumes from this instead of re-reading the file, so it holds exactly what a
// later line can still change; the output is a pure function of it.
interface ParserState {
  toolMap: Map<string, ToolEntry>;
  skillSet: Set<string>;
  mcpServerSet: Set<string>;
  mcpErrorSet: Set<string>;
  agentMap: Map<string, AgentEntry>;
  latestTodos: TodoItem[];
  taskIdToIndex: Map<string, number>;
  queueCompletionMap: Map<string, Date>;
  latestSlug?: string;
  customTitle?: string;
  latestAdvisorModel?: string;
  latestUltracodeActive?: boolean;
  lastCompactBoundaryAt?: Date;
  lastCompactPostTokens?: number;
  compactionCount: number;
  sessionTokens: SessionTokenUsage;
  usageByMessageId: Map<string, SessionTokenUsage>;
  lastUsageKey?: string;
  // Prompt-cache clock state. `prevMainChainAt` trails the main conversation so
  // a response can be anchored to the record it answers; the request fields hold
  // the anchor for the request currently being read.
  prevMainChainAt?: Date;
  promptCacheAnchorAt?: Date;
  promptCacheTtlSeconds?: number;
  promptCacheRequestId?: string;
  promptCacheRequestAnchorAt?: Date;
  promptCachePendingRequestAt?: Date;
  sessionStart?: Date;
  lastAssistantResponseAt?: Date;
  lastAssistantModel?: string;
}

// Epoch milliseconds; null stands for an Invalid Date, which a tool or agent
// start time can be when the record carried an unparseable timestamp.
type SerializedDate = number | null;

interface SerializedToolEntry extends Omit<ToolEntry, 'startTime' | 'endTime'> {
  startTime: SerializedDate;
  endTime?: SerializedDate;
}

interface SerializedAgentEntry extends Omit<AgentEntry, 'startTime' | 'endTime'> {
  startTime: SerializedDate;
  endTime?: SerializedDate;
}

interface SerializedParserState {
  tools: SerializedToolEntry[];
  skills: string[];
  mcpServers: string[];
  mcpErrors: string[];
  agents: SerializedAgentEntry[];
  todos: TodoItem[];
  taskIds: Array<[string, number]>;
  queueCompletions: Array<[string, number]>;
  slug?: string;
  customTitle?: string;
  advisorModel?: string;
  ultracodeActive?: boolean;
  lastCompactBoundaryAt?: number;
  lastCompactPostTokens?: number;
  compactionCount: number;
  sessionTokens?: SessionTokenUsage;
  // [messageId, input, output, cacheCreation, cacheRead]
  usage: Array<[string, number, number, number, number]>;
  lastUsageKey?: string;
  prevMainChainAt?: number;
  promptCacheAnchorAt?: number;
  promptCacheTtlSeconds?: number;
  promptCacheRequestId?: string;
  promptCacheRequestAnchorAt?: number;
  promptCachePendingRequestAt?: number;
  sessionStart?: number;
  lastAssistantResponseAt?: number;
  lastAssistantModel?: string;
}

// Identity of the transcript file a cache entry was built from. Strings carry
// the 64-bit values that do not fit a JSON number.
interface TranscriptIdentity {
  dev: string;
  ino: string;
  size: number;
  mtimeNs: string;
}

interface CachedTranscriptPosition extends TranscriptIdentity {
  // End of the last complete line folded into `data`. Anything after it, up to
  // `size`, is an unfinished line and is read again on the next refresh.
  offset: number;
  // Hash of the bytes before `offset` (see hashPrefix); a different value means
  // the file was rewritten rather than appended to.
  verifyHash: string;
}

interface TranscriptCacheFile {
  version: number;
  // Keep this key first: the sweep recovers it from the head of the file without
  // parsing the state that follows.
  transcriptPath: string;
  transcript: CachedTranscriptPosition;
  data: SerializedParserState;
}

const TRANSCRIPT_CACHE_VERSION = 20;
const MCP_TOOL_NAME_PATTERN = /^mcp__(.+?)__(.+)$/;
const ACTIVITY_NAME_MAX_LEN = 64;
const MESSAGE_ID_MAX_LEN = 128;
const REQUEST_ID_MAX_LEN = 128;
const MESSAGE_USAGE_MAX = 4096;
const MCP_ERROR_SERVERS_MAX = 64;

// Hard cap on the advisor model ID captured from the transcript. Real Claude
// model IDs (e.g. "claude-haiku-4-5-20251001") fit comfortably under this; the
// cap exists to prevent a malformed transcript from persisting an oversized
// string through the JSON cache and onto every statusline refresh.
const ADVISOR_MODEL_MAX_LEN = 64;

// Openers of user text that never leaves the machine. Client-side slash
// commands write their invocation, their output, and their caveat as user
// records, and an interrupt writes a marker; none of them sends a request.
const LOCAL_ONLY_USER_TEXT_PREFIXES = [
  '<command-name>',
  '<command-message>',
  '<local-command-',
  '[Request interrupted by user',
];


// Bounds on state that only the newest entries are displayed from. See setBounded.
const MAX_TOOL_STATE = 1000;
const MAX_AGENT_STATE = 256;
const MAX_QUEUE_COMPLETIONS = 256;

const READ_CHUNK_BYTES = 1024 * 1024;
// A prefix up to this size is verified in full; a longer one by sampled windows.
const FULL_VERIFY_MAX_BYTES = 1024 * 1024;
const VERIFY_WINDOW_BYTES = 4096;
const VERIFY_SAMPLE_WINDOWS = 16;
const CACHE_HEAD_READ_BYTES = 8192;
const SWEEP_MARKER = '.swept';
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
const STALE_TEMP_FILE_MS = 60 * 60 * 1000;
const DEFAULT_CACHE_MAX_TOTAL_BYTES = 64 * 1024 * 1024;
let cacheLimits = { maxTotalBytes: DEFAULT_CACHE_MAX_TOTAL_BYTES };

function normalizeTokenCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return 0;
  }

  return Math.max(0, Math.trunc(value));
}

/**
 * Reads the TTL a request actually used from its per-tier cache-write counters,
 * so the cache clock does not depend on the user naming the right tier.
 *
 * Returns undefined when the request wrote nothing — a pure cache read leaves
 * both counters at zero — which keeps the tier detected earlier in the session.
 * Mixed tiers are representable, since one request may carry several cache
 * breakpoints, and take the shortest: that is the first part of the prefix to
 * lapse, so it is when the cached prompt stops being whole.
 */
function detectPromptCacheTtlSeconds(
  cacheCreation: { ephemeral_1h_input_tokens?: number; ephemeral_5m_input_tokens?: number } | undefined,
): number | undefined {
  if (!cacheCreation) {
    return undefined;
  }

  if (normalizeTokenCount(cacheCreation.ephemeral_5m_input_tokens) > 0) {
    return PROMPT_CACHE_TTL_5M_SECONDS;
  }

  if (normalizeTokenCount(cacheCreation.ephemeral_1h_input_tokens) > 0) {
    return PROMPT_CACHE_TTL_1H_SECONDS;
  }

  return undefined;
}

/**
 * True for user text that Claude Code produced locally rather than sending. A
 * slash command that runs in the client writes its invocation and its output as
 * user records without any request going out, and an interrupted request leaves
 * a marker record behind for the same reason. None of them refreshes the cache.
 */
function isLocalOnlyUserText(text: string): boolean {
  return LOCAL_ONLY_USER_TEXT_PREFIXES.some((prefix) => text.startsWith(prefix));
}

/**
 * True when a user record is the start of a request rather than a local note.
 *
 * Claude Code sends a request as soon as a prompt is submitted or a tool result
 * comes back, so the record itself marks the request start. Unknown shapes are
 * treated as prompts: a record the harness writes without recognizable content
 * is far more likely to be a message than a client-side aside.
 */
function isPromptCacheRequestStart(entry: TranscriptLine): boolean {
  const content = entry.message?.content;

  if (typeof content === 'string') {
    return !isLocalOnlyUserText(content);
  }

  if (Array.isArray(content)) {
    // Tool results always trigger the follow-up request that carries them.
    return content.some((block) => block?.type === 'tool_result')
      || !content.some((block) => block?.type === 'text' && isLocalOnlyUserText(block.text ?? ''));
  }

  return true;
}

function normalizeMessageId(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 && value.length <= MESSAGE_ID_MAX_LEN
    ? value
    : null;
}

function normalizeRequestId(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= REQUEST_ID_MAX_LEN
    ? value
    : undefined;
}

function accumulateMessageUsage(
  usageByMessageId: Map<string, SessionTokenUsage>,
  messageId: string,
  current: SessionTokenUsage,
  total: SessionTokenUsage,
): void {
  const previous = usageByMessageId.get(messageId);
  if (!previous && usageByMessageId.size >= MESSAGE_USAGE_MAX) {
    const oldest = usageByMessageId.keys().next().value;
    if (oldest !== undefined) {
      usageByMessageId.delete(oldest);
    }
  }

  const prior = previous ?? {
    inputTokens: 0,
    outputTokens: 0,
    cacheCreationTokens: 0,
    cacheReadTokens: 0,
  };

  total.inputTokens += Math.max(0, current.inputTokens - prior.inputTokens);
  total.outputTokens += Math.max(0, current.outputTokens - prior.outputTokens);
  total.cacheCreationTokens += Math.max(0, current.cacheCreationTokens - prior.cacheCreationTokens);
  total.cacheReadTokens += Math.max(0, current.cacheReadTokens - prior.cacheReadTokens);

  usageByMessageId.set(messageId, {
    inputTokens: Math.max(prior.inputTokens, current.inputTokens),
    outputTokens: Math.max(prior.outputTokens, current.outputTokens),
    cacheCreationTokens: Math.max(prior.cacheCreationTokens, current.cacheCreationTokens),
    cacheReadTokens: Math.max(prior.cacheReadTokens, current.cacheReadTokens),
  });
}

function normalizeSessionTokens(tokens: unknown): SessionTokenUsage | undefined {
  if (!tokens || typeof tokens !== 'object') {
    return undefined;
  }

  const raw = tokens as Record<string, unknown>;
  return {
    inputTokens: normalizeTokenCount(raw.inputTokens),
    outputTokens: normalizeTokenCount(raw.outputTokens),
    cacheCreationTokens: normalizeTokenCount(raw.cacheCreationTokens),
    cacheReadTokens: normalizeTokenCount(raw.cacheReadTokens),
  };
}

function normalizeNameList(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }

  const seen = new Set<string>();
  const names: string[] = [];
  for (const item of value) {
    const name = normalizeActivityName(item);
    if (!name || seen.has(name)) {
      continue;
    }
    seen.add(name);
    names.push(name);
  }

  return names;
}

function normalizeActivityName(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }

  const sanitized = sanitizeDisplayText(value).trim();

  if (!sanitized) {
    return undefined;
  }

  if (sanitized.length <= ACTIVITY_NAME_MAX_LEN) {
    return sanitized;
  }

  return `${sanitized.slice(0, ACTIVITY_NAME_MAX_LEN - 1)}…`;
}

function getTranscriptCachePath(transcriptPath: string, homeDir: string): string {
  const hash = createHash('sha256').update(path.resolve(transcriptPath)).digest('hex');
  return path.join(getHudPluginDir(homeDir), 'transcript-cache', `${hash}.json`);
}

function canonicalizeTranscriptPath(transcriptPath: string): string | null {
  try {
    return fs.realpathSync(transcriptPath);
  } catch (err) {
    debug('Failed to resolve transcript path %s:', transcriptPath, err instanceof Error ? err.message : err);
    return null;
  }
}

function identifyTranscript(fd: number): TranscriptIdentity | null {
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    if (!stat.isFile()) {
      debug('Transcript path is not a file');
      return null;
    }
    return {
      dev: String(stat.dev),
      ino: String(stat.ino),
      size: Number(stat.size),
      mtimeNs: String(stat.mtimeNs),
    };
  } catch (err) {
    debug('Failed to stat transcript file:', err instanceof Error ? err.message : err);
    return null;
  }
}

function readAt(fd: number, buffer: Buffer, position: number): number {
  let filled = 0;
  while (filled < buffer.length) {
    const read = fs.readSync(fd, buffer, filled, buffer.length - filled, position + filled);
    if (read === 0) {
      break;
    }
    filled += read;
  }
  return filled;
}

/**
 * Fingerprint of the first `end` bytes, used to tell an append from a rewrite.
 *
 * Reading the whole of a large transcript would give back the cost this cache
 * removes, so past FULL_VERIFY_MAX_BYTES the fingerprint covers evenly spaced
 * windows, the first and the last among them. Claude Code appends to a
 * transcript; a rewrite that leaves every sampled window of a large file intact
 * is not detected, which is the accepted limit of this check.
 */
function hashPrefix(fd: number, end: number): string | null {
  const windows: Array<[start: number, length: number]> = [];
  if (end <= FULL_VERIFY_MAX_BYTES) {
    windows.push([0, end]);
  } else {
    const span = end - VERIFY_WINDOW_BYTES;
    for (let index = 0; index < VERIFY_SAMPLE_WINDOWS; index += 1) {
      windows.push([Math.floor((span * index) / (VERIFY_SAMPLE_WINDOWS - 1)), VERIFY_WINDOW_BYTES]);
    }
  }

  const hash = createHash('sha256');
  const buffer = Buffer.alloc(Math.min(Math.max(end, 1), FULL_VERIFY_MAX_BYTES));
  try {
    for (const [start, length] of windows) {
      const window = length === buffer.length ? buffer : buffer.subarray(0, length);
      if (readAt(fd, window, start) !== length) {
        return null;
      }
      hash.update(window);
    }
  } catch (err) {
    debug('Failed to read the transcript verification windows:', err instanceof Error ? err.message : err);
    return null;
  }
  return hash.digest('hex');
}

function dateToJson(date: Date): SerializedDate {
  const time = date.getTime();
  return Number.isNaN(time) ? null : time;
}

function dateFromJson(value: SerializedDate): Date {
  return new Date(value ?? Number.NaN);
}

function optionalDateToJson(date: Date | undefined): number | undefined {
  return date?.getTime();
}

function optionalDateFromJson(value: unknown): Date | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? new Date(value) : undefined;
}

function createParserState(): ParserState {
  return {
    toolMap: new Map(),
    skillSet: new Set(),
    mcpServerSet: new Set(),
    mcpErrorSet: new Set(),
    agentMap: new Map(),
    latestTodos: [],
    taskIdToIndex: new Map(),
    queueCompletionMap: new Map(),
    compactionCount: 0,
    sessionTokens: {
      inputTokens: 0,
      outputTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
    },
    usageByMessageId: new Map(),
  };
}

function serializeState(state: ParserState): SerializedParserState {
  return {
    tools: Array.from(state.toolMap.values(), (tool) => ({
      ...tool,
      startTime: dateToJson(tool.startTime),
      endTime: tool.endTime ? dateToJson(tool.endTime) : undefined,
    })),
    skills: [...state.skillSet],
    mcpServers: [...state.mcpServerSet],
    mcpErrors: [...state.mcpErrorSet],
    agents: Array.from(state.agentMap.values(), (agent) => ({
      ...agent,
      startTime: dateToJson(agent.startTime),
      endTime: agent.endTime ? dateToJson(agent.endTime) : undefined,
    })),
    todos: state.latestTodos.map((todo) => ({ ...todo })),
    taskIds: [...state.taskIdToIndex],
    queueCompletions: Array.from(state.queueCompletionMap, ([id, at]) => [id, at.getTime()]),
    slug: state.latestSlug,
    customTitle: state.customTitle,
    advisorModel: state.latestAdvisorModel,
    ultracodeActive: state.latestUltracodeActive,
    lastCompactBoundaryAt: optionalDateToJson(state.lastCompactBoundaryAt),
    lastCompactPostTokens: state.lastCompactPostTokens,
    compactionCount: state.compactionCount,
    sessionTokens: state.sessionTokens,
    usage: Array.from(state.usageByMessageId, ([id, usage]) => [
      id,
      usage.inputTokens,
      usage.outputTokens,
      usage.cacheCreationTokens,
      usage.cacheReadTokens,
    ]),
    lastUsageKey: state.lastUsageKey,
    prevMainChainAt: optionalDateToJson(state.prevMainChainAt),
    promptCacheAnchorAt: optionalDateToJson(state.promptCacheAnchorAt),
    promptCacheTtlSeconds: state.promptCacheTtlSeconds,
    promptCacheRequestId: state.promptCacheRequestId,
    promptCacheRequestAnchorAt: optionalDateToJson(state.promptCacheRequestAnchorAt),
    promptCachePendingRequestAt: optionalDateToJson(state.promptCachePendingRequestAt),
    sessionStart: optionalDateToJson(state.sessionStart),
    lastAssistantResponseAt: optionalDateToJson(state.lastAssistantResponseAt),
    lastAssistantModel: sanitizeTranscriptModel(state.lastAssistantModel),
  };
}

// The cache file is untrusted input: anything malformed throws and the caller
// treats the entry as corrupt.
function deserializeState(data: SerializedParserState): ParserState {
  const usageByMessageId = new Map<string, SessionTokenUsage>();
  for (const [id, input, output, cacheCreation, cacheRead] of data.usage.slice(-MESSAGE_USAGE_MAX)) {
    const messageId = normalizeMessageId(id);
    if (messageId !== null) {
      usageByMessageId.set(messageId, {
        inputTokens: normalizeTokenCount(input),
        outputTokens: normalizeTokenCount(output),
        cacheCreationTokens: normalizeTokenCount(cacheCreation),
        cacheReadTokens: normalizeTokenCount(cacheRead),
      });
    }
  }

  const toolMap = new Map<string, ToolEntry>();
  for (const tool of data.tools) {
    toolMap.set(tool.id, {
      ...tool,
      startTime: dateFromJson(tool.startTime),
      endTime: tool.endTime === undefined ? undefined : dateFromJson(tool.endTime),
    });
  }

  const agentMap = new Map<string, AgentEntry>();
  for (const agent of data.agents) {
    agentMap.set(agent.id, {
      ...agent,
      model: sanitizeTranscriptModel(agent.model),
      startTime: dateFromJson(agent.startTime),
      endTime: agent.endTime === undefined ? undefined : dateFromJson(agent.endTime),
    });
  }

  const queueCompletionMap = new Map<string, Date>();
  for (const [id, at] of data.queueCompletions) {
    const date = optionalDateFromJson(at);
    if (typeof id === 'string' && date) {
      queueCompletionMap.set(id, date);
    }
  }

  const taskIdToIndex = new Map<string, number>();
  for (const [id, index] of data.taskIds) {
    if (typeof id === 'string' && Number.isInteger(index)) {
      taskIdToIndex.set(id, index);
    }
  }

  return {
    toolMap,
    skillSet: new Set(normalizeNameList(data.skills)),
    mcpServerSet: new Set(normalizeNameList(data.mcpServers)),
    mcpErrorSet: new Set(normalizeNameList(data.mcpErrors).slice(0, MCP_ERROR_SERVERS_MAX)),
    agentMap,
    latestTodos: data.todos.map((todo) => ({ ...todo })),
    taskIdToIndex,
    queueCompletionMap,
    latestSlug: typeof data.slug === 'string' ? data.slug : undefined,
    customTitle: typeof data.customTitle === 'string' ? data.customTitle : undefined,
    latestAdvisorModel: typeof data.advisorModel === 'string' && data.advisorModel.length > 0
      ? data.advisorModel.slice(0, ADVISOR_MODEL_MAX_LEN)
      : undefined,
    latestUltracodeActive: typeof data.ultracodeActive === 'boolean' ? data.ultracodeActive : undefined,
    lastCompactBoundaryAt: optionalDateFromJson(data.lastCompactBoundaryAt),
    lastCompactPostTokens: typeof data.lastCompactPostTokens === 'number' ? data.lastCompactPostTokens : undefined,
    compactionCount: typeof data.compactionCount === 'number' && Number.isFinite(data.compactionCount) && data.compactionCount >= 0
      ? Math.trunc(data.compactionCount)
      : 0,
    sessionTokens: normalizeSessionTokens(data.sessionTokens) ?? createParserState().sessionTokens,
    usageByMessageId,
    lastUsageKey: typeof data.lastUsageKey === 'string' ? data.lastUsageKey : undefined,
    prevMainChainAt: optionalDateFromJson(data.prevMainChainAt),
    promptCacheAnchorAt: optionalDateFromJson(data.promptCacheAnchorAt),
    // Only a real tier is accepted back. Detection can produce nothing else, so
    // any other value means a corrupt snapshot, and dropping it falls back to
    // the default TTL instead of counting down against a fabricated one.
    promptCacheTtlSeconds: isDetectedPromptCacheTtl(data.promptCacheTtlSeconds)
      ? data.promptCacheTtlSeconds
      : undefined,
    promptCacheRequestId: normalizeRequestId(data.promptCacheRequestId),
    promptCacheRequestAnchorAt: optionalDateFromJson(data.promptCacheRequestAnchorAt),
    promptCachePendingRequestAt: optionalDateFromJson(data.promptCachePendingRequestAt),
    sessionStart: optionalDateFromJson(data.sessionStart),
    lastAssistantResponseAt: optionalDateFromJson(data.lastAssistantResponseAt),
    lastAssistantModel: sanitizeTranscriptModel(data.lastAssistantModel),
  };
}

function cloneState(state: ParserState): ParserState {
  return deserializeState(serializeState(state));
}

// The parser state as the renderer sees it. Nothing here is written back into
// `state`, which keeps standing for the file up to the last complete line.
function finalizeState(state: ParserState): TranscriptData {
  const agents = new Map<string, AgentEntry>();
  for (const [id, agent] of state.agentMap) {
    agents.set(id, { ...agent });
  }

  // Resolve agent completion: prefer queue-operation timestamps (accurate for
  // background agents), fall back to tool_result timestamps (inline agents).
  // Status is deferred so background agents show ◐ until they truly finish.
  for (const [toolUseId, endTime] of state.queueCompletionMap) {
    const agent = agents.get(toolUseId);
    if (agent?.background) {
      agent.endTime = endTime;
      agent.status = 'completed';
    }
  }
  for (const agent of agents.values()) {
    if (agent.status === 'running' && agent.endTime) {
      agent.status = 'completed';
    }
  }

  // Promote the pending request only when it moves the clock forward. A record
  // stamped before the response it follows is skew, and the earlier anchor is
  // the one that cannot overstate how much cache lifetime is left.
  const promptCacheAnchorAt = (
    state.promptCachePendingRequestAt
    && (
      !state.promptCacheAnchorAt
      || state.promptCachePendingRequestAt.getTime() > state.promptCacheAnchorAt.getTime()
    )
  )
    ? state.promptCachePendingRequestAt
    : state.promptCacheAnchorAt;

  return {
    tools: Array.from(state.toolMap.values(), (tool) => ({ ...tool })).slice(-20),
    skills: Array.from(state.skillSet.values()),
    mcpServers: Array.from(state.mcpServerSet.values()),
    mcpErrors: Array.from(state.mcpErrorSet.values()),
    agents: Array.from(agents.values()).slice(-10),
    todos: state.latestTodos.map((todo) => ({ ...todo })),
    sessionStart: state.sessionStart,
    sessionName: state.customTitle ?? state.latestSlug,
    lastAssistantResponseAt: state.lastAssistantResponseAt,
    promptCacheAnchorAt,
    promptCacheTtlSeconds: state.promptCacheTtlSeconds,
    sessionTokens: { ...state.sessionTokens },
    lastCompactBoundaryAt: state.lastCompactBoundaryAt,
    lastCompactPostTokens: state.lastCompactPostTokens,
    compactionCount: state.compactionCount,
    advisorModel: state.latestAdvisorModel,
    ultracodeActive: state.latestUltracodeActive,
    lastAssistantModel: state.lastAssistantModel,
  };
}

function readTranscriptCache(
  transcriptPath: string,
): { position: CachedTranscriptPosition; state: ParserState } | null {
  try {
    const cachePath = getTranscriptCachePath(transcriptPath, os.homedir());
    if (!fs.lstatSync(path.dirname(cachePath)).isDirectory()) {
      return null;
    }
    const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8')) as TranscriptCacheFile;
    const position = parsed.transcript;
    if (
      parsed.version !== TRANSCRIPT_CACHE_VERSION
      || !parsed.data
      || parsed.transcriptPath !== transcriptPath
      || !position
      || typeof position.dev !== 'string'
      || typeof position.ino !== 'string'
      || typeof position.mtimeNs !== 'string'
      || typeof position.verifyHash !== 'string'
      || !Number.isSafeInteger(position.size)
      || !Number.isSafeInteger(position.offset)
      || position.offset < 0
      || position.offset > position.size
    ) {
      return null;
    }

    return { position, state: deserializeState(parsed.data) };
  } catch (err) {
    debug('Failed to read transcript cache:', err instanceof Error ? err.message : err);
    return null;
  }
}

/**
 * True when the cached state still describes the start of the file as it is now,
 * so the bytes after `position.offset` are all that is new.
 *
 * Size and mtime unchanged is the cheap yes. Otherwise the file was appended to
 * (fine), truncated or rewritten in place (not fine), and the fingerprint of
 * the bytes before the offset tells those apart. A different inode is a
 * rotation.
 */
function canResume(fd: number, position: CachedTranscriptPosition, current: TranscriptIdentity): boolean {
  if (position.dev !== current.dev || position.ino !== current.ino || current.size < position.offset) {
    return false;
  }

  if (position.size === current.size && position.mtimeNs === current.mtimeNs) {
    return true;
  }

  return hashPrefix(fd, position.offset) === position.verifyHash;
}

/**
 * True when `cacheDir` is a real directory of ours, created if missing. A
 * symlinked or non-directory path is refused outright: the sweep deletes and
 * stamps files in it, and following a link would do that to files elsewhere.
 */
function ensureCacheDir(cacheDir: string): boolean {
  try {
    if (!fs.lstatSync(cacheDir, { throwIfNoEntry: false })) {
      fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    }
    if (!fs.lstatSync(cacheDir).isDirectory()) {
      debug('Transcript cache path is not a plain directory: %s', cacheDir);
      return false;
    }
    fs.chmodSync(cacheDir, 0o700);
  } catch (err) {
    debug('Transcript cache directory is unusable:', err instanceof Error ? err.message : err);
    return false;
  }
  return true;
}

function removeQuietly(file: string): void {
  try {
    fs.rmSync(file, { force: true });
  } catch (err) {
    debug('Failed to remove %s:', file, err instanceof Error ? err.message : err);
  }
}

function readCachedTranscriptPath(file: string): string | null {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const head = Buffer.alloc(CACHE_HEAD_READ_BYTES);
    const read = fs.readSync(fd, head, 0, head.length, 0);
    const match = /^\{"version":\d+,"transcriptPath":("(?:[^"\\]|\\.)*")/.exec(head.toString('utf8', 0, read));
    return match ? JSON.parse(match[1]) as string : null;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Housekeeping for the cache directory, at most once per SWEEP_INTERVAL_MS: drop
 * entries whose transcript is gone (or that cannot be attributed to one),
 * abandoned temp files, and the least recently written entries beyond the size
 * bound. The entry that was just written is never dropped.
 */
function sweepTranscriptCache(cacheDir: string, keepPath: string): void {
  const marker = path.join(cacheDir, SWEEP_MARKER);
  const now = Date.now();
  try {
    const stat = fs.lstatSync(marker, { throwIfNoEntry: false });
    if (stat && !stat.isFile()) {
      debug('Transcript cache sweep marker is not a regular file; not sweeping');
      return;
    }
    if (stat && now - stat.mtimeMs < SWEEP_INTERVAL_MS) {
      return;
    }
    // O_NOFOLLOW and no truncation: the marker is only ever touched, never written.
    const fd = fs.openSync(
      marker,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    try {
      fs.futimesSync(fd, new Date(now), new Date(now));
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    debug('Failed to stamp the transcript cache sweep marker:', err instanceof Error ? err.message : err);
    return;
  }

  const entries: Array<{ file: string; size: number; mtimeMs: number }> = [];
  for (const name of fs.readdirSync(cacheDir)) {
    const file = path.join(cacheDir, name);
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || name === SWEEP_MARKER) {
        continue;
      }
      if (name.endsWith('.tmp')) {
        if (now - stat.mtimeMs > STALE_TEMP_FILE_MS) {
          removeQuietly(file);
        }
        continue;
      }
      if (!name.endsWith('.json')) {
        continue;
      }
      if (file !== keepPath) {
        const transcriptPath = readCachedTranscriptPath(file);
        if (transcriptPath === null || !fs.existsSync(transcriptPath)) {
          removeQuietly(file);
          continue;
        }
      }
      entries.push({ file, size: stat.size, mtimeMs: stat.mtimeMs });
    } catch (err) {
      debug('Skipping transcript cache entry %s:', name, err instanceof Error ? err.message : err);
    }
  }

  let total = entries.reduce((sum, entry) => sum + entry.size, 0);
  entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
  for (const entry of entries) {
    if (total <= cacheLimits.maxTotalBytes) {
      break;
    }
    if (entry.file !== keepPath) {
      removeQuietly(entry.file);
      total -= entry.size;
    }
  }
}

// Written to a private temp file and renamed into place, so a concurrent refresh
// reads either the old entry or the new one, never a half-written file.
function writeTranscriptCache(
  transcriptPath: string,
  position: CachedTranscriptPosition,
  state: ParserState,
): void {
  try {
    const cachePath = getTranscriptCachePath(transcriptPath, os.homedir());
    const cacheDir = path.dirname(cachePath);
    if (!ensureCacheDir(cacheDir)) {
      return;
    }
    const payload: TranscriptCacheFile = {
      version: TRANSCRIPT_CACHE_VERSION,
      transcriptPath,
      transcript: position,
      data: serializeState(state),
    };
    const serialized = JSON.stringify(payload);
    // The size bound covers the entry being written too: one that cannot fit
    // is not kept, and the next refresh parses without it.
    if (Buffer.byteLength(serialized) > cacheLimits.maxTotalBytes) {
      debug('Transcript cache entry exceeds the cache size bound; not saving');
      return;
    }
    const tempPath = `${cachePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(tempPath, serialized, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      fs.renameSync(tempPath, cachePath);
    } catch (err) {
      removeQuietly(tempPath);
      throw err;
    }
    sweepTranscriptCache(cacheDir, cachePath);
  } catch (err) {
    debug('Failed to write transcript cache:', err instanceof Error ? err.message : err);
  }
}

function emptyTranscriptData(): TranscriptData {
  return {
    tools: [],
    skills: [],
    mcpServers: [],
    mcpErrors: [],
    agents: [],
    todos: [],
  };
}

// Insertion-ordered map that forgets its oldest key instead of growing past
// `max`. Only the newest entries are ever displayed and a result normally
// follows its call closely, so the bound is generous; applying it while
// parsing, not only when saving, keeps the output a function of the file alone,
// whether or not a cache was used to get there.
function setBounded<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  if (!map.has(key) && map.size >= max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) {
      map.delete(oldest);
    }
  }
  map.set(key, value);
}

// Folds one transcript line into the state. Blank and malformed lines are
// skipped, though both break a run of consecutive duplicate usage records.
function processLine(state: ParserState, line: string): void {
  if (!line.trim()) {
    state.lastUsageKey = undefined;
    return;
  }

  try {
    const entry = JSON.parse(line) as TranscriptLine;
    if (entry.type === 'custom-title' && typeof entry.customTitle === 'string') {
      state.customTitle = entry.customTitle;
    } else if (typeof entry.slug === 'string') {
      state.latestSlug = entry.slug;
    }
    // Capture the advisor model from the top-level `advisorModel` field.
    // Claude Code stamps this onto every *assistant* record after `/advisor`
    // is set, so we restrict to that record type (matching the documented
    // source) and the most recent occurrence reflects the current choice.
    // Length is hard-capped so a malformed transcript cannot persist an
    // unbounded value through the cache layer.
    if (
      entry.type === 'assistant'
      && typeof entry.advisorModel === 'string'
      && entry.advisorModel.length > 0
    ) {
      state.latestAdvisorModel = entry.advisorModel.slice(0, ADVISOR_MODEL_MAX_LEN);
    }
    // Current ultracode state, distinguishable only from the transcript
    // (stdin reports it as plain `xhigh`). Two signals update this in file
    // order, last wins: the self-correcting ultra_effort_enter/exit
    // attachment (can lag a turn) and the immediate `/effort` command output.
    if (entry.type === 'attachment') {
      const attachmentType = entry.attachment?.type;
      if (attachmentType === 'ultra_effort_enter') {
        state.latestUltracodeActive = true;
      } else if (attachmentType === 'ultra_effort_exit') {
        state.latestUltracodeActive = false;
      }
    }
    // The `/effort` command-output signal. Anchored at the start of a *user*
    // record's string content, so prose quoting the phrase can't flip state.
    // Brittle by necessity — couples to Claude Code's /effort wording; if that
    // changes, the label falls back to the (laggier) attachments.
    if (entry.type === 'user' && typeof entry.message?.content === 'string') {
      const effortCommandMatch = entry.message.content.match(
        /^<local-command-stdout>Set effort level to (\w+)/,
      );
      if (effortCommandMatch) {
        state.latestUltracodeActive = effortCommandMatch[1].toLowerCase() === 'ultracode';
      }
    }
    // Capture the actual model from the assistant message's `model` field.
    // This reflects what the API actually served, which may differ from the
    // model Claude Code thinks it's using (e.g. proxy redirect via cc-switch).
    if (entry.type === 'assistant') {
      const transcriptModel = sanitizeTranscriptModel(entry.message?.model);
      if (transcriptModel) {
        state.lastAssistantModel = transcriptModel;
      }
    }
    // Accumulate token usage from assistant messages.
    // Claude Code can write the same API response to the transcript 2-3 times
    // (dual-logging). Prefer the API-response-level message.id so duplicates
    // can be removed even when another record appears between them. Only
    // bounded string IDs are retained, and the set is capped to keep a
    // malformed transcript from growing memory without limit. Records with
    // missing or invalid IDs keep the previous consecutive usage-fingerprint
    // fallback.
    if (entry.type === 'assistant' && entry.message?.usage) {
      const usage = entry.message.usage;
      const msgId = normalizeMessageId(entry.message.id);
      const normalizedUsage: SessionTokenUsage = {
        inputTokens: normalizeTokenCount(usage.input_tokens),
        outputTokens: normalizeTokenCount(usage.output_tokens),
        cacheCreationTokens: normalizeTokenCount(usage.cache_creation_input_tokens),
        cacheReadTokens: normalizeTokenCount(usage.cache_read_input_tokens),
      };

      if (msgId !== null) {
        state.lastUsageKey = undefined;
        accumulateMessageUsage(state.usageByMessageId, msgId, normalizedUsage, state.sessionTokens);
      } else {
        const usageKey = `${usage.input_tokens}|${usage.output_tokens}|${usage.cache_creation_input_tokens}|${usage.cache_read_input_tokens}`;
        const shouldCount = usageKey !== state.lastUsageKey;
        state.lastUsageKey = usageKey;
        if (shouldCount) {
          state.sessionTokens.inputTokens += normalizedUsage.inputTokens;
          state.sessionTokens.outputTokens += normalizedUsage.outputTokens;
          state.sessionTokens.cacheCreationTokens += normalizedUsage.cacheCreationTokens;
          state.sessionTokens.cacheReadTokens += normalizedUsage.cacheReadTokens;
        }
      }
    } else {
      state.lastUsageKey = undefined;
    }
    // Track Claude Code's compact_boundary marker. Both manual (/compact)
    // and auto compaction emit this system entry with compactMetadata; we
    // take the most recent one's timestamp so callers can distinguish a
    // legitimate post-compact zero frame from a transient stdin glitch.
    if (entry.type === 'system' && entry.subtype === 'compact_boundary') {
      const ts = entry.timestamp ? new Date(entry.timestamp) : null;
      if (ts && !Number.isNaN(ts.getTime())) {
        state.compactionCount += 1;
        if (!state.lastCompactBoundaryAt || ts.getTime() > state.lastCompactBoundaryAt.getTime()) {
          state.lastCompactBoundaryAt = ts;
          const post = entry.compactMetadata?.postTokens;
          state.lastCompactPostTokens = typeof post === 'number' && Number.isFinite(post) && post >= 0
            ? Math.trunc(post)
            : undefined;
        }
      }
    }
    // Capture accurate background-agent completion timestamps from queue-operation entries.
    // The tool_result timestamp in the parent transcript is written at launch time, not
    // when the agent actually finishes, so we override with the enqueue timestamp.
    if (entry.type === 'queue-operation' && entry.operation === 'enqueue' && entry.content) {
      const taskIdMatch = entry.content.match(/<task-id>([^<]+)<\/task-id>/);
      const toolUseIdMatch = entry.content.match(/<tool-use-id>([^<]+)<\/tool-use-id>/);
      if (taskIdMatch && toolUseIdMatch && entry.timestamp) {
        const ts = new Date(entry.timestamp);
        if (!Number.isNaN(ts.getTime())) {
          setBounded(state.queueCompletionMap, toolUseIdMatch[1], ts, MAX_QUEUE_COMPLETIONS);
        }
      }
    }
    // Prompt-cache clock, tracked apart from lastAssistantResponseAt so the
    // last-response element keeps its current subagent-inclusive meaning.
    //
    // Two corrections live here. Subagent records are skipped, because a
    // subagent runs against its own cache and does not refresh the main
    // session's. And a response is anchored to the record it answers rather
    // than to itself, because the cache lifetime starts with the request that
    // reads or writes the cache — anchoring on the response would hand the
    // session however long that response took to generate. Records sharing a
    // requestId came from one request and so share one anchor.
    if (entry.isSidechain !== true) {
      const entryAt = entry.timestamp ? new Date(entry.timestamp) : null;
      const entryHasTime = entryAt !== null && !Number.isNaN(entryAt.getTime());

      if (entry.type === 'assistant' && entryHasTime) {
        const requestId = normalizeRequestId(entry.requestId);
        // An absent requestId (very old transcripts) makes every record its
        // own request, which anchors to the preceding record — later than the
        // true request start, but never later than the response itself.
        if (requestId === undefined || requestId !== state.promptCacheRequestId) {
          state.promptCacheRequestId = requestId;
          state.promptCacheRequestAnchorAt = state.prevMainChainAt;
        }
        // No preceding record, or one stamped after the response it triggered:
        // fall back to the response, which is the latest defensible anchor.
        state.promptCacheAnchorAt = (
          state.promptCacheRequestAnchorAt
          && state.promptCacheRequestAnchorAt.getTime() <= entryAt.getTime()
        )
          ? state.promptCacheRequestAnchorAt
          : entryAt;

        const detectedTtl = detectPromptCacheTtlSeconds(entry.message?.usage?.cache_creation);
        if (detectedTtl !== undefined) {
          state.promptCacheTtlSeconds = detectedTtl;
        }
        // A response closes the request the pending anchor was holding.
        state.promptCachePendingRequestAt = undefined;
      }

      // A request whose response has not been written yet has still already
      // refreshed the cache, so the record that opened it is the live anchor.
      // Only a record with no assistant record after it can be that opener,
      // which is what keeps a user record carrying a skewed future timestamp
      // from displacing the response it precedes in the file.
      if (entry.type === 'user' && entryHasTime && isPromptCacheRequestStart(entry)) {
        state.promptCachePendingRequestAt = entryAt;
      }

      if (entryHasTime) {
        state.prevMainChainAt = entryAt;
      }
    }
    processEntry(entry, state);
  } catch (err) {
    state.lastUsageKey = undefined;
    debug('Skipping malformed transcript line:', err instanceof Error ? err.message : err);
  }
}

// A line as the file holds it, minus the newline that ended it. Records are
// separated by "\n"; a CRLF file ends its lines with "\r" and a bare "\r" also
// separates lines, as it does for readline.
function processTextLine(state: ParserState, line: string): void {
  const text = line.endsWith('\r') ? line.slice(0, -1) : line;
  if (!text.includes('\r')) {
    processLine(state, text);
    return;
  }
  for (const part of text.split('\r')) {
    processLine(state, part);
  }
}

// `text` is whole lines, each ended by a newline.
function foldLines(state: ParserState, text: string): void {
  const lines = text.split('\n');
  lines.pop();
  for (const line of lines) {
    processTextLine(state, line);
  }
}

/**
 * Folds the transcript from `startOffset` to its current end into `state`, one
 * chunk at a time. Only complete lines are folded; an unfinished last line is
 * handed back untouched so it can be read again from its start once the writer
 * finishes it.
 */
function foldTranscriptBytes(
  fd: number,
  state: ParserState,
  startOffset: number,
): { offset: number; endPos: number; unfinished: Buffer } {
  const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES);
  let position = startOffset;
  let offset = startOffset;
  let pending: Buffer[] = [];

  for (;;) {
    const read = fs.readSync(fd, chunk, 0, chunk.length, position);
    if (read === 0) {
      break;
    }
    position += read;

    const view = chunk.subarray(0, read);
    const lastNewline = view.lastIndexOf(0x0a);
    if (lastNewline === -1) {
      pending.push(Buffer.from(view));
      continue;
    }

    const complete = Buffer.concat([...pending, view.subarray(0, lastNewline + 1)]);
    pending = lastNewline + 1 < read ? [Buffer.from(view.subarray(lastNewline + 1))] : [];
    offset += complete.length;
    foldLines(state, complete.toString('utf8'));
  }

  return { offset, endPos: position, unfinished: Buffer.concat(pending) };
}

/**
 * The state as it would stand if the unfinished last line were complete, when it
 * already is a whole record that merely lacks its newline. The saved state never
 * includes it, so the newline arriving later cannot count it twice.
 */
function withUnfinishedLine(state: ParserState, unfinished: Buffer): ParserState {
  const text = unfinished.toString('utf8');
  const trimmed = text.endsWith('\r') ? text.slice(0, -1) : text;
  if (!trimmed.trim()) {
    return state;
  }
  if (!trimmed.includes('\r')) {
    try {
      JSON.parse(trimmed);
    } catch {
      // Half written; nothing to show yet.
      return state;
    }
  }

  const view = cloneState(state);
  processTextLine(view, text);
  return view;
}

function refreshTranscript(fd: number, transcriptPath: string): TranscriptData {
  const identity = identifyTranscript(fd);
  if (!identity) {
    return emptyTranscriptData();
  }

  const cached = readTranscriptCache(transcriptPath);
  const resumed = cached !== null && canResume(fd, cached.position, identity) ? cached : null;
  if (
    resumed
    && resumed.position.offset === identity.size
    && resumed.position.size === identity.size
    && resumed.position.mtimeNs === identity.mtimeNs
  ) {
    return finalizeState(resumed.state);
  }

  const state = resumed ? resumed.state : createParserState();
  const startOffset = resumed ? resumed.position.offset : 0;
  let folded: ReturnType<typeof foldTranscriptBytes> = { offset: startOffset, endPos: startOffset, unfinished: Buffer.alloc(0) };
  let parsedCleanly = false;

  try {
    folded = foldTranscriptBytes(fd, state, startOffset);
    parsedCleanly = true;
  } catch (err) {
    debug('Transcript read error, returning partial results:', err instanceof Error ? err.message : err);
  }

  // Nothing new was committed (an unfinished line is still growing, or the file
  // was only touched): the saved entry is still correct, so leave it alone.
  if (parsedCleanly && (!resumed || folded.offset > startOffset)) {
    const verifyHash = hashPrefix(fd, folded.offset);
    if (verifyHash !== null) {
      writeTranscriptCache(transcriptPath, {
        dev: identity.dev,
        ino: identity.ino,
        size: folded.endPos,
        mtimeNs: identity.mtimeNs,
        offset: folded.offset,
        verifyHash,
      }, state);
    }
  }

  return finalizeState(parsedCleanly ? withUnfinishedLine(state, folded.unfinished) : state);
}

export async function parseTranscript(transcriptPath: string): Promise<TranscriptData> {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return emptyTranscriptData();
  }

  const canonicalTranscriptPath = canonicalizeTranscriptPath(transcriptPath);
  if (!canonicalTranscriptPath) {
    return emptyTranscriptData();
  }

  let fd: number;
  try {
    fd = fs.openSync(canonicalTranscriptPath, 'r');
  } catch (err) {
    debug('Failed to open transcript file %s:', canonicalTranscriptPath, err instanceof Error ? err.message : err);
    return emptyTranscriptData();
  }

  try {
    return refreshTranscript(fd, canonicalTranscriptPath);
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // Nothing to recover: the descriptor is gone either way.
    }
  }
}

export function _setTranscriptCacheLimitsForTests(limits: { maxTotalBytes: number } | null): void {
  cacheLimits = limits ?? { maxTotalBytes: DEFAULT_CACHE_MAX_TOTAL_BYTES };
}

function processEntry(entry: TranscriptLine, state: ParserState): void {
  const { toolMap, skillSet, mcpServerSet, mcpErrorSet, agentMap, taskIdToIndex, latestTodos } = state;
  const timestamp = entry.timestamp ? new Date(entry.timestamp) : new Date();
  const hasValidTimestamp = !Number.isNaN(timestamp.getTime());

  if (!state.sessionStart && entry.timestamp && hasValidTimestamp) {
    state.sessionStart = timestamp;
  }

  if (entry.type === 'assistant' && entry.timestamp && hasValidTimestamp) {
    state.lastAssistantResponseAt = timestamp;
  }

  const content = entry.message?.content;
  if (!content || !Array.isArray(content)) return;

  for (const block of content) {
    if (block.type === 'tool_use' && block.id && block.name) {
      const skillName = block.name === 'Skill'
        ? normalizeSkillName(block.input?.skill)
        : undefined;
      if (skillName) {
        skillSet.add(skillName);
      }

      const mcpServerName = extractMcpServerName(block.name);
      if (mcpServerName) {
        mcpServerSet.add(mcpServerName);
      }

      const toolEntry: ToolEntry = {
        id: block.id,
        name: block.name,
        target: extractTarget(block.name, block.input),
        status: 'running',
        startTime: timestamp,
      };

      if (block.name === 'Task' || block.name === 'Agent') {
        const input = block.input as Record<string, unknown>;
        const agentEntry: AgentEntry = {
          id: block.id,
          type: (input?.subagent_type as string) ?? 'agent',
          model: sanitizeTranscriptModel(input?.model),
          description: (input?.description as string) ?? undefined,
          status: 'running',
          startTime: timestamp,
          background: (input?.run_in_background as boolean) === true,
        };
        setBounded(agentMap, block.id, agentEntry, MAX_AGENT_STATE);
      } else if (block.name === 'TodoWrite') {
        const input = block.input as { todos?: TodoItem[] };
        if (input?.todos && Array.isArray(input.todos)) {
          // Build a FIFO queue of taskIds per content string, ordered by the
          // old array position. Two todos that share the same content must
          // each get their own taskId back after the rebuild, so we cannot
          // collapse duplicates to one index.
          const contentToTaskIds = new Map<string, string[]>();
          const taskIdsByOldIndex: Array<[number, string]> = [];
          for (const [taskId, idx] of taskIdToIndex) {
            if (idx < latestTodos.length) {
              taskIdsByOldIndex.push([idx, taskId]);
            }
          }
          taskIdsByOldIndex.sort((a, b) => a[0] - b[0]);
          for (const [idx, taskId] of taskIdsByOldIndex) {
            const content = latestTodos[idx].content;
            const ids = contentToTaskIds.get(content) ?? [];
            ids.push(taskId);
            contentToTaskIds.set(content, ids);
          }

          latestTodos.length = 0;
          taskIdToIndex.clear();
          latestTodos.push(...input.todos);

          // Consume one queued taskId per new todo that matches by content,
          // so duplicate-content items still each get their own taskId.
          for (let i = 0; i < latestTodos.length; i++) {
            const ids = contentToTaskIds.get(latestTodos[i].content);
            if (ids && ids.length > 0) {
              const taskId = ids.shift() as string;
              taskIdToIndex.set(taskId, i);
              if (ids.length === 0) {
                contentToTaskIds.delete(latestTodos[i].content);
              }
            }
          }
        }
      } else if (block.name === 'TaskCreate') {
        const input = block.input as Record<string, unknown>;
        const subject = typeof input?.subject === 'string' ? input.subject : '';
        const description = typeof input?.description === 'string' ? input.description : '';
        const content = subject || description || 'Untitled task';
        const status = normalizeTaskStatus(input?.status) ?? 'pending';
        latestTodos.push({ content, status });

        const rawTaskId = input?.taskId;
        const taskId = typeof rawTaskId === 'string' || typeof rawTaskId === 'number'
          ? String(rawTaskId)
          : block.id;
        if (taskId) {
          taskIdToIndex.set(taskId, latestTodos.length - 1);
        }
      } else if (block.name === 'TaskUpdate') {
        const input = block.input as Record<string, unknown>;
        const index = resolveTaskIndex(input?.taskId, taskIdToIndex, latestTodos);
        if (index !== null) {
          const status = normalizeTaskStatus(input?.status);
          if (status) {
            latestTodos[index].status = status;
          }

          const subject = typeof input?.subject === 'string' ? input.subject : '';
          const description = typeof input?.description === 'string' ? input.description : '';
          const content = subject || description;
          if (content) {
            latestTodos[index].content = content;
          }
        }
      } else {
        setBounded(toolMap, block.id, toolEntry, MAX_TOOL_STATE);
      }
    }

    if (block.type === 'tool_result' && block.tool_use_id) {
      const tool = toolMap.get(block.tool_use_id);
      if (tool) {
        tool.status = block.is_error ? 'error' : 'completed';
        tool.endTime = timestamp;

        // Track each server's latest observed result. Tool names are untrusted
        // transcript data, so reuse the bounded terminal-safe extractor.
        const mcpServerName = extractMcpServerName(tool.name);
        if (mcpServerName) {
          if (block.is_error) {
            if (!mcpErrorSet.has(mcpServerName) && mcpErrorSet.size >= MCP_ERROR_SERVERS_MAX) {
              const oldest = mcpErrorSet.values().next().value;
              if (oldest !== undefined) mcpErrorSet.delete(oldest);
            }
            mcpErrorSet.add(mcpServerName);
          } else {
            mcpErrorSet.delete(mcpServerName);
          }
        }
      }

      const agent = agentMap.get(block.tool_use_id);
      if (agent) {
        // `resolvedModel` is the model the subagent actually ran on, so it wins
        // over the caller's `model` input (an alias like "opus", and absent
        // entirely whenever the subagent inherits the session model).
        const resolvedModel = sanitizeTranscriptModel(entry.toolUseResult?.resolvedModel);
        if (resolvedModel) {
          agent.model = resolvedModel;
        }
        if (
          entry.toolUseResult?.isAsync === true
          || entry.toolUseResult?.status === 'async_launched'
        ) {
          agent.background = true;
        }
        if (!agent.background) {
          agent.endTime = timestamp;
        }
      }
    }
  }
}

function extractTarget(toolName: string, input?: Record<string, unknown>): string | undefined {
  if (!input) return undefined;

  switch (toolName) {
    case 'Read':
    case 'Write':
    case 'Edit':
      return (input.file_path as string) ?? (input.path as string);
    case 'Glob':
      return input.pattern as string;
    case 'Grep':
      return input.pattern as string;
    case 'Skill':
      return normalizeSkillName(input.skill);
    case 'Bash':
      if (typeof input.command !== 'string') {
        return undefined;
      }
      const cmd = input.command.replace(/\s+/g, ' ').trim();
      return cmd
        ? cmd.length > 30
          ? `${cmd.slice(0, 30).trimEnd()}...`
          : cmd
        : undefined;
  }
  return undefined;
}

function normalizeSkillName(value: unknown): string | undefined {
  return normalizeActivityName(value);
}

function extractMcpServerName(toolName: string): string | undefined {
  const match = MCP_TOOL_NAME_PATTERN.exec(toolName);
  if (!match) {
    return undefined;
  }

  return normalizeActivityName(match[1]);
}

function resolveTaskIndex(
  taskId: unknown,
  taskIdToIndex: Map<string, number>,
  latestTodos: TodoItem[]
): number | null {
  if (typeof taskId === 'string' || typeof taskId === 'number') {
    const key = String(taskId);
    const mapped = taskIdToIndex.get(key);
    if (typeof mapped === 'number') {
      return mapped;
    }

    if (/^\d+$/.test(key)) {
      const numericIndex = Number.parseInt(key, 10) - 1;
      if (numericIndex >= 0 && numericIndex < latestTodos.length) {
        return numericIndex;
      }
    }
  }

  return null;
}

function normalizeTaskStatus(status: unknown): TodoItem['status'] | null {
  if (typeof status !== 'string') return null;

  switch (status) {
    case 'pending':
    case 'not_started':
      return 'pending';
    case 'in_progress':
    case 'running':
      return 'in_progress';
    case 'completed':
    case 'complete':
    case 'done':
      return 'completed';
    default:
      return null;
  }
}
