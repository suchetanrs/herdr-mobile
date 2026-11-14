import fs from 'node:fs';
import path from 'node:path';
import type { SubagentInfo } from '@herdr-mobile/protocol';
import { AGENT_ID } from './claude.js';
import { isObj, str } from './format.js';

/**
 * Claude Code's subagents of one session (Claude Code 2.1.x):
 *   <projects>/<cwd>/<session>.jsonl                          the session
 *   <projects>/<cwd>/<session>/subagents/agent-<id>.jsonl     each subagent's own transcript (nested ones too)
 *   <projects>/<cwd>/<session>/subagents/agent-<id>.meta.json { toolUseId, description, agentType,
 *                                                              parentAgentId?, finished?, stoppedByUser? }
 * `toolUseId` is the Agent tool call that started it (in the session's transcript, or in its parent subagent's
 * when `parentAgentId` is set); the call's result also names it (`toolUseResult.agentId`). Read only.
 */

const AGENT_FILE = /^agent-([A-Za-z0-9_-]{1,64})\.jsonl$/;
const META_MAX = 64 * 1024;
/** Not finished and written within this long: still running (a long tool call can keep it quiet for a while). */
export const RUNNING_QUIET_MS = 10 * 60_000;

/** `<session>/subagents` of a session transcript (a real path the locator allowed). */
export function subagentsDir(sessionPath: string): string {
  return path.join(path.dirname(sessionPath), path.basename(sessionPath, '.jsonl'), 'subagents');
}

/**
 * The transcript of subagent `agentId` of the session at `sessionPath`, or null. Only a regular file at exactly
 * <session>/subagents/agent-<id>.jsonl, with no symlink on the way (real path == expected path): nothing outside
 * that session's own folder can be reached, whatever the id.
 */
export function subagentPath(sessionPath: string, agentId: string): string | null {
  if (!AGENT_ID.test(agentId) || !sessionPath.endsWith('.jsonl')) return null;
  const want = path.join(subagentsDir(sessionPath), `agent-${agentId}.jsonl`);
  try {
    if (fs.realpathSync(want) !== want || !fs.lstatSync(want).isFile()) return null;
  } catch {
    return null;
  }
  return want;
}

const metaCache = new Map<string, { mtimeMs: number; size: number; meta: Record<string, unknown> | null }>();

function readMeta(file: string): Record<string, unknown> | null {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(file);
  } catch {
    metaCache.delete(file);
    return null;
  }
  if (!st.isFile() || st.size > META_MAX) return null;
  const hit = metaCache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.meta;
  let meta: Record<string, unknown> | null = null;
  try {
    const v: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    meta = isObj(v) ? v : null;
  } catch {
    meta = null;
  }
  if (metaCache.size > 4096) metaCache.clear();
  metaCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, meta });
  return meta;
}

/** Every subagent of the session (by id). Empty when it has none (or no folder). */
export function listSubagents(sessionPath: string, now = Date.now()): SubagentInfo[] {
  const dir = subagentsDir(sessionPath);
  let names: string[];
  try {
    if (fs.realpathSync(dir) !== dir) return [];
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out: SubagentInfo[] = [];
  for (const name of names) {
    const m = AGENT_FILE.exec(name);
    const agentId = m?.[1];
    if (!agentId) continue;
    let st: fs.Stats;
    try {
      st = fs.lstatSync(path.join(dir, name));
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    const meta = readMeta(path.join(dir, `agent-${agentId}.meta.json`));
    const done = meta?.finished === true || meta?.stoppedByUser === true || now - st.mtimeMs > RUNNING_QUIET_MS;
    out.push({
      agentId,
      toolUseId: str(meta?.toolUseId),
      description: str(meta?.description),
      agentType: str(meta?.agentType),
      parentAgentId: str(meta?.parentAgentId),
      status: done ? 'done' : 'running',
    });
  }
  return out.sort((a, b) => a.agentId.localeCompare(b.agentId));
}
