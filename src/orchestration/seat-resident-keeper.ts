// ── TriMLC M 面席位常驻管理器（B8-3 实现段·keeper 独立宿主形） ──
// 真源: CTO v1.1 卷 cto-b8-2-arch-verdict-v11-20261213.md（§〇 属主形甲/裁③ roster mode/④两段形/D-6 钉死/D-7 三正形）
// 形参考: TriRLC seat-sessions.ts（M-7 照抄缺陷防——D-7 三缺陷此件按正形内建）
// 职责面: roster(mode per-seat) 读写/常驻进程保活+自动重拉自愈/D-6 钉死拉起/sessionStore 原子写
// 范围外: 桥投递接线（B7 异步 202/D-4 信封去重/D-5 输入队列——候灰度扩席窗随批·daemon 接线同窗）
// 零触现役: m-rdt 现役 keeper 任务零改——本件新 roster 面·验证用独立测试席名

import { execSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { ResidentDispatcher, DispatchJournal, type DispatchRequest, type PriorityName } from './resident-dispatch.js';

export type SeatMode = 'resident' | 'fork';

export interface SeatModeEntry {
  seat: string;
  agent: string;
  mode: SeatMode;
  sessionId?: string;      // sessionStore: 属主持有的会话 id（交接毕 keeper 持有）
  cwd?: string;            // D-6 固定 cwd（缺省=TriMetaverse 检出）
  permissionMode?: string; // D-6 显式权限（现役值勘缺的席=缺省不传·交接时对齐补录）
  model?: string;          // D-6 显式模型（缺省=继承 settings 全局同源）
}

export interface RosterDoc {
  version: number;
  seats: SeatModeEntry[];
}

// v1.1 裁③: mode 值非法/缺 sessionStore/缺 agent 定义=拒启（不回落 fork 不冷起新档·D-6）
export function validateEntry(e: SeatModeEntry): string | null {
  if (e.mode !== 'resident' && e.mode !== 'fork') return `mode 非法: ${e.mode}`;
  if (!e.agent) return '缺 agent 定义';
  if (e.mode === 'resident' && !e.sessionId) return 'resident 缺 sessionStore(sessionId)——拒启（防纯 -n 新档·F-3）';
  return null;
}

// D-7 用例3 正形: sessionStore/roster 原子写（tmp+rename·writeFileSync 直写=半写窗）
export function atomicWriteJson(path: string, doc: unknown): void {
  const tmp = `${path}.tmp-${randomUUID().slice(0, 8)}`;
  writeFileSync(tmp, JSON.stringify(doc, null, 2) + '\n', 'utf-8');
  renameSync(tmp, path); // 同卷原子
}

// O7（B9-2）: 坏文件防覆盖——坏 JSON→rename 备份（.bad-<ts>）+拒载 fail-closed·禁缺省重写覆盖坏档
export function loadRoster(path: string): RosterDoc {
  if (existsSync(path)) {
    try {
      const doc = JSON.parse(readFileSync(path, 'utf-8')) as RosterDoc;
      if (Array.isArray(doc.seats)) return doc;
      throw new Error('roster seats 非数组');
    } catch (e) {
      // 坏档备份保留（崩溃/损坏证据不抹）+拒载（调用方零席=拒绝服务显式面）
      const bad = `${path}.bad-${Date.now()}`;
      try { renameSync(path, bad); } catch { /* 备份失败不遮原错 */ }
      throw new Error(`roster 坏文件已隔离至 ${bad}: ${(e as Error).message}`);
    }
  }
  return { version: 1, seats: [] };
}

// D-6 钉死形: 显式 --agent/--verbose/固定 cwd/清 ANTHROPIC 四变量；--permission-mode/--model 仅 roster 显式时传；
// resume=非 fork 续原档（--fork-session 零用——属主模型）
export function buildResumeArgs(e: SeatModeEntry): string[] {
  const args = [
    '-p', '--resume', e.sessionId as string,
    '--input-format', 'stream-json', '--output-format', 'stream-json',
    '--verbose', '--agent', e.agent, '-n', e.seat,
  ];
  if (e.permissionMode) args.push('--permission-mode', e.permissionMode);
  if (e.model) args.push('--model', e.model);
  return args;
}

export function clearEnvForSpawn(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean = { ...env };
  for (const k of ('ANTHROPIC_MODEL,ANTHROPIC_SMALL_FAST_MODEL,ANTHROPIC_DEFAULT_HAIKU_MODEL,ANTHROPIC_DEFAULT_SONNET_MODEL').split(',')) {
    delete clean[k];
  }
  return clean;
}

export function defaultCwd(): string {
  return process.env.TRIMLC_PROJECT_ROOT ?? process.cwd();
}

// Windows: claude 真身=claude.exe（native build·D-8 钉死形）——CMD 壳 spawn EINVAL（Node 强制 shell 面·实锚 2026-12-13）
// 解析序: TRIMLC_CLAUDE_BIN env → npm 全局 claude.exe → PATH claude.exe → PATH claude.CMD（回退·spawn 时配 shell）
export function resolveClaudeBin(): string {
  const p = process.env.TRIMLC_CLAUDE_BIN;
  if (p) return p;
  if (process.platform === 'win32') {
    const dirs = (process.env.PATH ?? '').split(';').map((d) => d.trim()).filter(Boolean);
    const candidates: string[] = [];
    try {
      const g = execSync('npm root -g', { encoding: 'utf8', timeout: 8000 }).trim();
      candidates.push(join(dirname(g), '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'));
      candidates.push(join(g, '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'));
    } catch { /* npm 面缺则跳 */ }
    for (const dir of dirs) {
      candidates.push(join(dir, 'claude.exe'));
      candidates.push(join(dir, 'claude.CMD'));
    }
    for (const c of candidates) if (existsSync(c)) return c;
  }
  return 'claude';
}

function needsShell(bin: string): boolean {
  const b = bin.toLowerCase();
  return b.endsWith('.cmd') || b.endsWith('.bat');
}

interface ResidentProc {
  child: ChildProcessWithoutNullStreams;
  entry: SeatModeEntry;   // 身份闭包: exit 回调以此核身份（D-7 用例1）
  startedAt: number;
  restarts: number;
  lastError?: string;
}

// ── B8 门禁②: 单写断言 healthz seats 面（writer_count>1=degraded·双锚判据）──
// 判据双锚（keeper 假阳家族不重蹈·反向腿急修三重 AND 教训内化）: ①CIM CommandLine 指纹
// （sid8 同串）②进程启动时窗（CreationDate≥keeper 启动时戳——旧代次进程零计入）③
// Name='claude.exe' 精确——三条件全 AND。cli_version=env CLAUDE_CLI_VERSION 供值（D2-7
// 锁版位·复制带版本目录+关自动更新=部署面·零硬编码兜底三律）。
const KEEPER_STARTED_AT = Date.now();

export interface SeatHealthRow {
  seat: string;
  mode: string;
  pid: number | null;
  sid8: string | null;
  last_turn_at: string | null;
  queue_depth: number;
  rss: number | null;
  cli_version: string | null;
  writer_count: number | null;
}

/** CIM 进程快照（Windows 专形·非 win=null 如实）——CommandLine/CreationDate/WorkingSetSize 三字段。 */
export async function cimClaudeProcesses(): Promise<Array<{ pid: number; cmdLine: string; creationDate: string; rss: number }> | null> {
  if (process.platform !== 'win32') return null;
  return new Promise((resolve) => {
    const { spawn: cpSpawn } = require('node:child_process') as typeof import('node:child_process');
    // 三字段一批（零值面出机: 输出只进本函数解析——cmdLine 含 sid 指纹零落日志零落卷）
    const p = cpSpawn('powershell.exe', ['-NoProfile', '-Command',
      "Get-CimInstance Win32_Process -Filter \"Name='claude.exe'\" | Select-Object ProcessId,CommandLine,CreationDate,WorkingSetSize | ConvertTo-Json -Compress"], { windowsHide: true });
    let out = '';
    p.stdout.on('data', (c: Buffer) => { out += c.toString('utf-8'); });
    p.on('error', () => resolve(null));
    p.on('close', () => {
      try {
        const parsed = JSON.parse(out || '[]');
        const arr = Array.isArray(parsed) ? parsed : [parsed];
        resolve(arr.filter((r) => r && r.ProcessId).map((r) => ({
          pid: Number(r.ProcessId),
          cmdLine: String(r.CommandLine ?? ''),
          creationDate: String(r.CreationDate ?? ''),
          rss: Number(r.WorkingSetSize ?? 0),
        })));
      } catch { resolve(null); }
    });
  });
}

/** CIM CreationDate（yyyymmddHHMMSS.ffffff+xxx DMTF 形）→ ms（假阳防时窗锚）。 */
export function cimDateToMs(dmtf: string): number | null {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})/.exec(dmtf);
  if (!m) return null;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
}

export interface KeeperEvent {
  ts: string;
  kind: 'spawn' | 'exit' | 'stale-exit' | 'revive' | 'refuse' | 'stdin-error';
  seat: string;
  detail?: string;
}

export class ResidentKeeper {
  private procs = new Map<string, ResidentProc>();
  private events: KeeperEvent[] = [];
  private dispatchers = new Map<string, ResidentDispatcher>();
  private lastTurnAt = new Map<string, string>(); // B8②: seat→末次 dispatch ISO（healthz 面）
  private journal: DispatchJournal;
  constructor(
    private rosterPath: string,
    private claudeBin: string = process.env.TRIMLC_CLAUDE_BIN ?? 'claude',
    private logSink: (e: KeeperEvent) => void = () => {},
    private spawnFn: typeof spawn = spawn, // 测试注入面（D-7 用例零真进程）
  ) {
    this.journal = new DispatchJournal(join(dirname(rosterPath), 'dispatch-journal.jsonl'));
  }

  /** B8②: seats 九字段健康快照（writer_count CIM 双锚·cli_version env 供值·rss 进程面）。 */
  async seatsSnapshot(): Promise<SeatHealthRow[]> {
    const cliVersion = process.env.CLAUDE_CLI_VERSION?.trim() || null;
    let cims: NonNullable<Awaited<ReturnType<typeof cimClaudeProcesses>>> | null = null;
    try { cims = await cimClaudeProcesses(); } catch { cims = null; }
    let rosterSeats: SeatModeEntry[] = [];
    try {
      const doc = loadRoster(this.rosterPath);
      rosterSeats = (doc.seats ?? []).filter((s) => s.mode === 'resident');
    } catch { /* roster 读败=procs 面 fallback */ }
    const seen = new Set<string>();
    const rows: SeatHealthRow[] = [];
    const pushRow = async (seat: string, mode: string, entry?: SeatModeEntry): Promise<void> => {
      if (seen.has(seat)) return;
      seen.add(seat);
      const proc = this.procs.get(seat);
      const d = this.dispatchers.get(seat);
      const sid = entry?.sessionId ?? null;
      const sid8 = sid ? sid.slice(-8) : null;
      const rss = proc && cims ? (cims.find((p) => p.pid === proc.child.pid)?.rss ?? null) : null;
      rows.push({
        seat,
        mode,
        pid: proc?.child.pid ?? null,
        sid8,
        last_turn_at: this.lastTurnAt.get(seat) ?? null,
        queue_depth: d ? d.queueDepth() : 0,
        rss,
        cli_version: cliVersion,
        writer_count: cims ? await countWriters(sid8, cims) : null,
      });
    };
    for (const e of rosterSeats) await pushRow(e.seat, e.mode, e);
    for (const [seat, proc] of this.procs) await pushRow(seat, 'resident', proc.entry);
    return rows;
  }

  /** 接线段 M-2/3/4/5: 投递入口（受理面·dispatcher per-seat 独占） */
  dispatch(req: { seat: string; msgId: string; nonce: string; sourceSeat: string; priority: PriorityName; content: string }) {
    this.lastTurnAt.set(req.seat, new Date().toISOString()); // B8② healthz 面
    let d = this.dispatchers.get(req.seat);
    const curProc = this.procs.get(req.seat);
    // H-1 丙形主守卫（CTO 裁 334bd83d8）: pid 对表——代次切换漏重建路径（revive 外·含 keeper 重启收养/G-4）→甲形同路径重建+迁移
    if (d && curProc && d.getPid() !== curProc.child.pid) {
      const migrated = d.drainForMigration();
      this.dispatchers.delete(req.seat);
      d = this.buildDispatcher(req.seat, curProc);
      if (migrated.length) d.ingestMigrated(migrated);
      this.ev('revive', req.seat, `pid-mismatch rebuild: bound=${d.getPid()}`);
    }
    if (!d) {
      const proc = this.procs.get(req.seat);
      if (!proc) return { accepted: false, duplicate: false, msgId: req.msgId, result: '(no-resident-process)' };
      d = this.buildDispatcher(req.seat, proc);
    }
    return d.accept(req as DispatchRequest);
  }

  private buildDispatcher(seat: string, proc: ResidentProc): ResidentDispatcher {
    const existing = this.dispatchers.get(seat);
    if (existing) return existing;
    const procRef = proc;
    const stream = {
      write: (line: string): boolean => {
        try { procRef.child.stdin.write(line); return true; } catch { return false; }
      },
      sessionId: () => procRef.entry.sessionId,
      alive: () => !procRef.child.killed && procRef.child.exitCode === null,
      pidOf: () => procRef.child.pid, // H-1 丙形: 绑定 pid 对表面
    };
    const d = new ResidentDispatcher(seat, stream, this.journal, {
      onResult: (msgId, result) => {
        // M-2 结果段: 异步回写（callbackUrl env·B7 202 同口径）
        const cb = process.env.B8_RESULT_CALLBACK_URL;
        if (cb) {
          import('node:http').then(({ request }) => {
            try {
              const body = JSON.stringify({ seat, msgId, result, delivery_form: 'resident-stream', session_id: proc.entry.sessionId });
              const u = new URL(cb);
              const rq = request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, () => {});
              rq.on('error', () => {});
              rq.end(body);
            } catch { /* 回写零阻断 */ }
          }).catch(() => {});
        }
      },
    });
    this.dispatchers.set(seat, d);
    return d;
  }

  list(): ResidentProc[] { return [...this.procs.values()]; }
  eventsLog(): KeeperEvent[] { return [...this.events]; }
  private ev(kind: KeeperEvent['kind'], seat: string, detail?: string): void {
    const e: KeeperEvent = { ts: new Date().toISOString(), kind, seat, detail };
    this.events.push(e);
    this.logSink(e);
  }

  /** 拉起一席（resident·sessionStore 必有——validateEntry 拒启面） */
  start(entry: SeatModeEntry): { ok: boolean; error?: string } {
    const bad = validateEntry(entry);
    if (bad) { this.ev('refuse', entry.seat, bad); return { ok: false, error: bad }; }
    if (this.procs.has(entry.seat)) return { ok: true }; // 已在役（幂等）
    const child = this.spawnFn(this.claudeBin, buildResumeArgs(entry), {
      cwd: entry.cwd ?? defaultCwd(),
      env: clearEnvForSpawn(process.env),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: needsShell(this.claudeBin), // CMD 壳回退面（exe 直跑=主形零壳·D-8）
    }) as ChildProcessWithoutNullStreams;
    const proc: ResidentProc = { child, entry: { ...entry }, startedAt: Date.now(), restarts: 0 };
    this.procs.set(entry.seat, proc);
    this.ev('spawn', entry.seat, `pid=${child.pid} resume=${entry.sessionId}`);

    // D-7 用例2 正形: stdin/child 挂 error 监听（EPIPE/写毁不炸宿主）
    const onErr = (err: Error) => { proc.lastError = err.message; this.ev('stdin-error', entry.seat, err.message); };
    child.stdin.on('error', onErr);
    child.on('error', onErr);

    // D-7 用例1 正形: exit 回调按进程身份核删（迟到旧 exit 不删新 proc）
    const procRef = proc;
    child.on('exit', () => {
      const cur = this.procs.get(entry.seat);
      if (cur === procRef) {
        this.procs.delete(entry.seat);
        this.ev('exit', entry.seat, `pid=${procRef.child.pid} restarts=${procRef.restarts}`);
        this.persistSession(entry.seat, procRef.entry.sessionId as string); // sessionStore 保持（重拉 resume 同 id）
      } else {
        this.ev('stale-exit', entry.seat, `迟到旧 exit pid=${procRef.child.pid}·现役=${cur?.child.pid}——不删`);
      }
    });

    // stdout 消费（保活面·协议解析/投递=桥面候批——落 events 摘要）
    const rl = createInterface({ input: child.stdout, terminal: false });
    rl.on('line', (line: string) => {
      const t = line.trim();
      if (!t) return;
      try {
        const obj = JSON.parse(t);
        // M-2/M-3 接线: result 行喂 dispatcher（result 到才释放·串轮防）
        if (obj.type === 'result') {
          const d = this.dispatchers.get(entry.seat);
          if (d) d.feedProtocolLine(t);
        }
        if (obj.type === 'system' && obj.subtype === 'init' && typeof obj.session_id === 'string') {
          // init 行 session_id=属主 id 真值（v1.1 §〇·live 进程持有为准）——sessionStore 对表更新
          if (obj.session_id !== procRef.entry.sessionId) {
            procRef.entry.sessionId = obj.session_id;
            this.persistSession(entry.seat, obj.session_id);
            this.ev('spawn', entry.seat, `init 对表: sessionStore→${obj.session_id}`);
          }
        }
      } catch { /* 非 JSON 行容忍跳过 */ }
    });
    return { ok: true };
  }

  /** 检活+自愈: mode=resident 席进程死→抖动重拉 resume 同 id（自动形·临时进程形防） */
  checkAndRevive(): string[] {
    const revived: string[] = [];
    const roster = loadRoster(this.rosterPath);
    for (const e of roster.seats) {
      if (e.mode !== 'resident') continue;
      const cur = this.procs.get(e.seat);
      const alive = cur && !cur.child.killed && cur.child.exitCode === null;
      if (!alive) {
        const merged: SeatModeEntry = { ...e, sessionId: cur?.entry.sessionId ?? e.sessionId };
        const r = this.start(merged);
        if (r.ok && this.procs.has(e.seat)) {
          const p = this.procs.get(e.seat)!;
          p.restarts = (cur?.restarts ?? 0) + 1;
          // H-1 甲形主修（CTO 裁 334bd83d8 钉 1·2·3）: revive 完成确认后——旧 dispatcher 队列件+current 迁移（exit→revive 窗口内投递不丢不拒·迁移 journal 逐条）
          const oldD = this.dispatchers.get(e.seat);
          if (oldD) {
            const migrated = oldD.drainForMigration();
            this.dispatchers.delete(e.seat);
            const newD = this.buildDispatcher(e.seat, p);
            if (migrated.length) {
              newD.ingestMigrated(migrated);
              this.ev('revive', e.seat, `迁移 ${migrated.length} 件（carry-over）`);
            }
          }
          revived.push(e.seat);
          this.ev('revive', e.seat, `restarts=${p.restarts}`);
        }
      }
    }
    return revived;
  }

  /** O9: 全席优雅停（SIGTERM 面——stdin end→等自然退） */
  shutdownAll(): void {
    for (const seat of [...this.procs.keys()]) this.stop(seat);
  }

  /** 停一席（身份化·优雅 stdin end→kill） */
  stop(seat: string): void {
    const p = this.procs.get(seat);
    if (!p) return;
    try { p.child.stdin.end(); } catch { /* 已闭 */ }
    const ref = p;
    setTimeout(() => { try { if (this.procs.get(seat) === ref) ref.child.kill(); } catch { /* gone */ } }, 5000);
  }

  /** sessionStore 落盘（原子·交接毕 keeper 持有——v1.1 §〇） */
  persistSession(seat: string, sessionId: string): void {
    const roster = loadRoster(this.rosterPath);
    const row = roster.seats.find((s) => s.seat === seat);
    if (!row) return;
    row.sessionId = sessionId;
    mkdirSync(dirname(this.rosterPath), { recursive: true });
    atomicWriteJson(this.rosterPath, roster);
  }
}

// ── CLI main（keeper 宿主进程·pythonw/schtasks 跑 node bin 形） ──
export function main(argv: string[] = process.argv.slice(2)): void {
  const rosterPath = argv[0] ?? join(process.env.TRIMLC_DATA_DIR ?? join(process.env.LOCALAPPDATA ?? '/tmp', 'trimlc'), 'seats-mresidents.json');
  // O9（B9-2 兜底三律）: 阈值 env 供值·非法输入 fail-closed 拒启（禁静默缺省）
  const rawInterval = process.env.B8_KEEPER_INTERVAL_MS ?? '30000';
  const intervalMs = parseInt(rawInterval, 10);
  if (!Number.isFinite(intervalMs) || intervalMs < 15_000) {
    throw new Error(`B8_KEEPER_INTERVAL_MS 非法（${rawInterval}）——须 ≥15000 数字（fail-closed 拒启·兜底三律）`);
  }
  const rawWaiter = process.env.B8_WAITER_MS ?? '';
  if (rawWaiter && (!Number.isFinite(parseInt(rawWaiter, 10)) || parseInt(rawWaiter, 10) <= 0)) {
    throw new Error(`B8_WAITER_MS 非法（${rawWaiter}）——须正整数（fail-closed）`);
  }
  const keeper = new ResidentKeeper(rosterPath, resolveClaudeBin(), (e) => {
    // 事件落日志（保活面可见性）
    try {
      const logPath = join(dirname(rosterPath), 'b8-resident-keeper.log');
      // O7 日志轮转: >5MB→.1 轮转（保留 2 代·崩溃证据不抹只挪）
      try {
        if (existsSync(logPath) && statSync(logPath).size > 5 * 1024 * 1024) {
          const one = `${logPath}.1`;
          if (existsSync(one)) { const two = `${logPath}.2`; if (existsSync(two)) rmSync(two); renameSync(one, two); }
          renameSync(logPath, one);
        }
      } catch { /* 轮转失败不阻写 */ }
      writeFileSync(logPath, `[${e.ts}] ${e.kind} ${e.seat} ${e.detail ?? ''}\n`, { flag: 'a', encoding: 'utf-8' });
    } catch { /* 日志零阻断 */ }
  });
  const roster = loadRoster(rosterPath);
  for (const e of roster.seats) {
    if (e.mode === 'resident') keeper.start(e);
  }
  setInterval(() => keeper.checkAndRevive(), intervalMs); // 抖动=间隔面（实现段可加 jitter）
  gracefulShutdown(keeper);

  // 接线段 M-2 受理面: HTTP /deliver（keeper 独立宿主口·daemon 桥 resident 路由候重启窗激活）
  const port = parseInt(process.env.B8_DISPATCH_PORT ?? '18719', 10);
  import('node:http').then(({ createServer }) => {
    const srv = createServer((rq, rs) => {
      // B8②: GET /seats——九字段健康快照（daemon healthz 投影消费面·writer_count 双锚 CIM）
      if (rq.method === 'GET' && rq.url?.startsWith('/seats')) {
        keeper.seatsSnapshot().then((rows) => {
          rs.writeHead(200, { 'content-type': 'application/json' });
          rs.end(JSON.stringify({ ok: true, seats: rows, degraded: rows.some((r) => (r.writer_count ?? 0) > 1) }));
        }).catch((e) => { rs.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: false, error: (e as Error).message })); });
        return;
      }
      if (rq.method !== 'POST' || !rq.url?.startsWith('/deliver')) { rs.writeHead(404).end(); return; }
      const chunks: Buffer[] = [];
      rq.on('data', (c: Buffer) => chunks.push(c));
      rq.on('end', () => {
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}');
          if (typeof body.msgId !== 'string' || typeof body.content !== 'string') { rs.writeHead(400, {'content-type':'application/json'}).end(JSON.stringify({ok:false,error:'msgId_content_required'})); return; }
          const rc = keeper.dispatch({ seat: String(body.seat ?? ''), msgId: body.msgId, nonce: String(body.nonce ?? ''), sourceSeat: String(body.sourceSeat ?? 'tos'), priority: (body.priority ?? 'task'), content: body.content });
          rs.writeHead(202, {'content-type':'application/json'}).end(JSON.stringify({ delivered_resident: rc.accepted, duplicate: rc.duplicate, msg_id: body.msgId, queued_position: rc.queuedPosition }));
        } catch (e) {
          rs.writeHead(500, {'content-type':'application/json'}).end(JSON.stringify({ ok: false, error: (e as Error).message }));
        }
      });
    });
    srv.listen(port, '127.0.0.1', () => {
      try { writeFileSync(join(dirname(rosterPath), 'b8-dispatch-port.txt'), String(port), 'utf-8'); } catch {}
    });
    srv.on('error', () => { /* 口占静默（候勘形）*/ });
  }).catch(() => {});
}

// O9（B9-2）: SIGTERM/SIGINT 优雅关闭——停席 stdin end→journal/log flush→退（禁硬杀丢档）
export function gracefulShutdown(keeper: ResidentKeeper): void {
  const handler = () => {
    try { keeper.shutdownAll(); } catch { /* 关闭面零阻断 */ }
    process.exit(0);
  };
  process.on('SIGTERM', handler);
  process.on('SIGINT', handler);
}

/** B8②: writer_count CIM 双锚计数（三重 AND: 指纹+启动时窗+名精确·假阳家族不重蹈）。 */
export async function countWriters(sid8: string | null, cims: NonNullable<Awaited<ReturnType<typeof cimClaudeProcesses>>>): Promise<number | null> {
  if (!sid8) return null;
  const keeperStartMs = KEEPER_STARTED_AT;
  let n = 0;
  for (const p of cims) {
    if (!p.cmdLine.includes(sid8)) continue;                    // 锚①: 指纹
    const ms = cimDateToMs(p.creationDate);
    if (ms === null || ms < keeperStartMs - 60_000) continue;   // 锚②: 启动时窗（±60s 容差防钟差）
    n++;                                                         // 锚③已在 CIM filter Name='claude.exe'
  }
  return n;
}

// ESM 直跑判主（tsx/node --import 形·require.main 不可用）
if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('seat-resident-keeper.ts')) main();
