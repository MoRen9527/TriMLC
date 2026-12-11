// ── TriMLC Claude Code session bridge ──
// 与 TriRMC/TriMMC 同形：daemon 枚举 CLI 会话，POST 投递时以
// `claude -p --resume <sessionId> --fork-session <message>` 驱动 headless。
// 后续可将本适配器替换为 Claude Code Agent SDK，不改变 daemon API。

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileP = promisify(execFile);

export interface ClaudeAgentSession {
  agentId: string;
  sessionId: string;
  name: string;
  cwd: string;
  status: string;
  state: string;
  lastSeenAt: string;
}

export interface ClaudeBridgeOptions {
  claudeBin?: string;
  cwd?: string;
  timeoutMs?: number;
}

export interface ClaudeSendResult {
  ok: boolean;
  reply?: string;
  error?: string;
  timedOut: boolean;
}

function resolveBin(opts: ClaudeBridgeOptions): string {
  return opts.claudeBin ?? process.env.TRIMLC_CLAUDE_BIN ?? 'claude';
}

function resolveCwd(opts: ClaudeBridgeOptions): string {
  return opts.cwd ?? process.env.TRIMLC_PROJECT_ROOT ?? process.cwd();
}

export async function listAgents(opts: ClaudeBridgeOptions = {}): Promise<ClaudeAgentSession[]> {
  const { stdout } = await execFileP(resolveBin(opts), ['agents', '--json'], {
    cwd: resolveCwd(opts),
    timeout: opts.timeoutMs ?? 30_000,
    killSignal: 'SIGKILL',
    maxBuffer: 8 * 1024 * 1024,
    encoding: 'utf-8',
    windowsHide: true,
    env: process.env,
  });
  const parsed: unknown = JSON.parse(String(stdout).trim());
  if (!Array.isArray(parsed)) throw new Error('claude_agents_non_array');
  return parsed.map((raw) => {
    const r = raw as Record<string, unknown>;
    const name = String(r.name ?? '');
    return {
      agentId: String(r.id ?? name),
      sessionId: String(r.sessionId ?? r.session_id ?? ''),
      name,
      cwd: String(r.cwd ?? ''),
      status: String(r.status ?? ''),
      state: String(r.kind ?? r.state ?? ''),
      lastSeenAt: new Date().toISOString(),
    };
  });
}

export async function sendMessage(
  sessionId: string,
  message: string,
  opts: ClaudeBridgeOptions = {},
): Promise<ClaudeSendResult> {
  try {
    const { stdout } = await execFileP(
      resolveBin(opts),
      ['-p', '--resume', sessionId, '--fork-session', message],
      {
        cwd: resolveCwd(opts),
        timeout: opts.timeoutMs ?? 120_000,
        killSignal: 'SIGKILL',
        maxBuffer: 8 * 1024 * 1024,
        encoding: 'utf-8',
        windowsHide: true,
        env: process.env,
      },
    );
    const reply = String(stdout).trim();
    if (!reply) return { ok: false, error: 'empty reply from session', timedOut: false };
    return { ok: true, reply, timedOut: false };
  } catch (err) {
    const text = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: text.slice(0, 500),
      timedOut: /ETIMEDOUT|SIGKILL|timeout/i.test(text),
    };
  }
}
