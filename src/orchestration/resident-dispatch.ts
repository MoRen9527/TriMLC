// ── TriMLC 常驻席投递面（B8-3 接线段·M-2/M-3/M-4/M-5 四合一） ──
// 真源: CTO v1.1 cto-b8-2-arch-verdict-v11-20261213.md（D-4 信封+去重/D-5 队列仲裁/④两段形+interrupt）+联审 M-2/3/4/5
// M-4: 信封 [TCOS_DISPATCH msg_id nonce source_seat]（J6 形）+msg_id→回合映射去重（重复返原回执零重写 stdin）+journal（delivery_form/会话 id/回合序）
// M-5: per-seat 独占序队列 CEO(0)>人工(1)>任务(2)>催办(3)——busy=入队回执（受理非拒·倒退防）
// M-2: 两段形——受理即回 delivered_resident（202 口径·B7 同源）→result 到异步回写（journal+callbackUrl）
// M-3: waiter 240s（梯 CLI 层·T-10 内层先完）超时→control_request interrupt→等 result（协议真值 error_during_execution）→释放席位→泵下一件
import { appendFileSync, mkdirSync, writeFileSync, readFileSync, statSync, renameSync, existsSync, unlinkSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { dirname } from 'node:path';

export const PRIORITY = { ceo: 0, human: 1, task: 2, remind: 3 } as const;
export type PriorityName = keyof typeof PRIORITY;
export const WAITER_MS_DEFAULT = 240_000; // v1.1 ④: 过渡 waiter ≤240s（T-10 内层）

// M-4 信封形（J6 定形）
export function buildEnvelope(msgId: string, nonce: string, sourceSeat: string, content: string): string {
  return `[TCOS_DISPATCH ${msgId} ${nonce} ${sourceSeat}] ${content}`;
}

export function parseEnvelopeHeader(text: string): { msgId: string; nonce: string; sourceSeat: string; body: string } | null {
  const m = /^\[TCOS_DISPATCH (\S+) (\S+) (\S+)\] ?/.exec(text);
  if (!m) return null;
  return { msgId: m[1], nonce: m[2], sourceSeat: m[3], body: text.slice(m[0].length) };
}

export interface DispatchRequest {
  seat: string;
  msgId: string;
  nonce: string;
  sourceSeat: string;
  priority: PriorityName;
  content: string;
}

export interface DispatchReceipt {
  accepted: boolean;          // M-2 受理面
  duplicate: boolean;         // M-4 去重命中
  msgId: string;
  queuedPosition?: number;    // 队列位（受理回执面）
  result?: string;            // duplicate=true 时=原回执
  sessionId?: string;
}

export interface JournalRow {
  ts: string;
  msgId: string;
  seat: string;
  delivery_form: 'resident-stream';
  session_id: string;
  turn_seq: number;
  priority: PriorityName;
  event: 'accepted' | 'sent' | 'result' | 'interrupted' | 'timeout-interrupt' | 'duplicate' | 'migrated' | 'pid-mismatch';
  result?: string;
  latency_ms?: number;      // B7: 投递→result 时延（result 事件行·冷热分报面）
  cache_state?: 'cold' | 'warm'; // B7: 冷=席首投递（seq 1）/热=续投递（seq>1）——分列禁混报（token-metering 形）
}

// O8（B9-2）: journal 读面——坏行显式报错禁静默（坏行=手编/盘损外因·巡检与主测消费面）
export function readJournalStrict(path: string): JournalRow[] {
  const rows: JournalRow[] = [];
  const raw = readFileSync(path, 'utf-8');
  const badLines: string[] = [];
  for (const [i, line] of raw.split('\n').entries()) {
    const t = line.trim();
    if (!t) continue;
    try {
      rows.push(JSON.parse(t) as JournalRow);
    } catch {
      badLines.push(`L${i + 1}: ${t.slice(0, 80)}`);
    }
  }
  if (badLines.length) throw new Error(`journal 坏行 ${badLines.length} 条（显式报错禁静默）: ${badLines.slice(0, 3).join(' | ')}`);
  return rows;
}

export class DispatchJournal {
  constructor(private path: string) {}
  append(row: Omit<JournalRow, 'ts'>): void {
    const full: JournalRow = { ts: new Date().toISOString(), ...row };
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      // O8 轮转: >10MB→gzip 压缩归档 .jsonl.gz（保留 3 代·崩溃证据不抹）
      try {
        const { statSync, renameSync, existsSync, unlinkSync } = require('node:fs') as typeof import('node:fs');
        const { gzipSync } = require('node:zlib') as typeof import('node:zlib');
        if (existsSync(this.path) && statSync(this.path).size > 10 * 1024 * 1024) {
          const two = `${this.path}.2.gz`; if (existsSync(two)) unlinkSync(two);
          const one = `${this.path}.1.gz`; if (existsSync(one)) renameSync(one, two);
          const gz = gzipSync(readFileSync(this.path));
          writeFileSync(`${this.path}.1.gz`, gz);
          unlinkSync(this.path);
        }
      } catch { /* 轮转失败不阻写 */ }
      appendFileSync(this.path, JSON.stringify(full, ensureAsciiSafe(full)) + '\n', 'utf-8');
    } catch { /* 日志零阻断 */ }
  }
}
// JSON 字符串安全（ensureAsciiSafe 占位——直返 null 走默认 stringify）
function ensureAsciiSafe(_r: unknown): undefined { return undefined; }

interface PendingTurn {
  req: DispatchRequest;
  seq: number;
  sentAt: number;
  waiterMs: number;
  timer?: NodeJS.Timeout; // H-1 修形: drain 迁移面 clearTimeout 防 event loop 挂（D-H1-2 实锚）
  resolve: (r: { ok: boolean; result?: string; interrupted?: boolean }) => void;
}

export interface StreamHandle {
  write(line: string): boolean;   // 信封写 stdin（false=流毁·受理面拒）
  sessionId(): string | undefined;
  alive(): boolean;
  pidOf(): number | undefined;    // H-1 丙形守卫: 现役子进程 pid（绑定对表面）
}

/** M-4 去重 map+M-5 队列+M-2/3 泵——per-seat 一实例（独占序） */
export class ResidentDispatcher {
  private queue: PendingTurn[] = [];
  private current: PendingTurn | null = null;
  private resultsByMsgId = new Map<string, string>();      // M-4 去重回执
  private turnSeq = 0;
  private interruptSent = false;

  private boundPid: number | undefined; // H-1 甲形: 创建时绑定 pid（丙形对表面）

  constructor(
    private seat: string,
    private stream: StreamHandle,
    private journal: DispatchJournal,
    private opts: { waiterMs?: number; onResult?: (msgId: string, result: string) => void } = {},
  ) {
    this.boundPid = this.stream.pidOf();
  }

  getPid(): number | undefined { return this.boundPid; }

  /** H-1 丙形守卫: pid 对表——不一致=true（代次切换漏重建·调用方走甲形重建路径） */
  pidMismatch(): boolean {
    const cur = this.stream.pidOf();
    return this.boundPid !== undefined && cur !== undefined && this.boundPid !== cur;
  }

  /** M-2 受理面: 去重查→入队→受理回执（202 口径） */
  accept(req: DispatchRequest, waiterMs = this.opts.waiterMs ?? WAITER_MS_DEFAULT): DispatchReceipt {
    // M-4 去重: 重复 msg_id=返原回执·零重写 stdin
    const prior = this.resultsByMsgId.get(req.msgId);
    if (prior !== undefined) {
      this.journal.append({ msgId: req.msgId, seat: this.seat, delivery_form: 'resident-stream', session_id: this.stream.sessionId() ?? '', turn_seq: this.turnSeq, priority: req.priority, event: 'duplicate', result: prior });
      return { accepted: true, duplicate: true, msgId: req.msgId, result: prior, sessionId: this.stream.sessionId() };
    }
    // M-5 队列: 优先级插序（同序 FIFO）
    const pending: PendingTurn = {
      req, seq: 0, sentAt: 0, waiterMs,
      resolve: () => {},
    };
    let pos = 0;
    while (pos < this.queue.length && PRIORITY[this.queue[pos].req.priority] <= PRIORITY[req.priority]) pos++;
    this.queue.splice(pos, 0, pending);
    this.journal.append({ msgId: req.msgId, seat: this.seat, delivery_form: 'resident-stream', session_id: this.stream.sessionId() ?? '', turn_seq: this.turnSeq, priority: req.priority, event: 'accepted' });
    this.pump(); // 空闲即发
    return { accepted: true, duplicate: false, msgId: req.msgId, queuedPosition: this.current === pending ? 0 : pos, sessionId: this.stream.sessionId() };
  }

  /** 泵: 空闲且队列非空→发下一件（M-3 waiter+interrupt 形） */
  pump(): void {
    if (this.current || this.queue.length === 0) return;
    if (!this.stream.alive()) return; // 流毁——件留队列候 revive 后重泵
    const turn = this.queue.shift()!;
    turn.seq = ++this.turnSeq;
    turn.sentAt = Date.now();
    this.current = turn;
    this.interruptSent = false;
    const envelope = buildEnvelope(turn.req.msgId, turn.req.nonce, turn.req.sourceSeat, turn.req.content);
    // H-1 丙形纵深: 写前 pid 断言——mismatch→journal pid-mismatch+拒写（件留队列候重建路径）
    if (this.pidMismatch()) {
      this.journal.append({ msgId: turn.req.msgId, seat: this.seat, delivery_form: 'resident-stream', session_id: this.stream.sessionId() ?? '', turn_seq: turn.seq, priority: turn.req.priority, event: 'pid-mismatch' });
      this.current = null;
      this.queue.unshift(turn); // 件回队首（重建路径候）
      return;
    }
    const okWrite = this.stream.write(JSON.stringify({ type: 'user', message: { role: 'user', content: envelope }, session_id: '', parent_tool_use_id: null }) + '\n');
    this.journal.append({ msgId: turn.req.msgId, seat: this.seat, delivery_form: 'resident-stream', session_id: this.stream.sessionId() ?? '', turn_seq: turn.seq, priority: turn.req.priority, event: 'sent' });
    if (!okWrite) {
      this.current = null;
      this.resultsByMsgId.set(turn.req.msgId, '(stream-closed)');
      turn.resolve({ ok: false });
      this.pump();
      return;
    }
    // M-3 waiter: 超时→interrupt→等 result（error_during_execution）→释放
    const timer = setTimeout(() => {
      if (this.current !== turn) return;
      if (!this.interruptSent) {
        this.interruptSent = true;
        this.stream.write(JSON.stringify({ type: 'control_request', request_id: `int-${turn.req.msgId}`, request: { subtype: 'interrupt' } }) + '\n');
        this.journal.append({ msgId: turn.req.msgId, seat: this.seat, delivery_form: 'resident-stream', session_id: this.stream.sessionId() ?? '', turn_seq: turn.seq, priority: turn.req.priority, event: 'timeout-interrupt' });
      }
    }, turn.waiterMs);
    turn.timer = timer;
    turn.resolve = (r) => {
      clearTimeout(timer);
      this.current = null;
      const result = r.result ?? (r.interrupted ? '(aborted)' : '(no-result)');
      // H-1 修形: interrupted（process-exit 迁移形）=未答件零回执——零 map.set（同 msg_id 迁移重入队零挡·D1 语义）
      if (!r.interrupted) this.resultsByMsgId.set(turn.req.msgId, result);
      // B7 冷热分报: latency_ms（sentAt→result）+cache_state（seq 1=cold/续=warm）——分列禁混报
      this.journal.append({ msgId: turn.req.msgId, seat: this.seat, delivery_form: 'resident-stream', session_id: this.stream.sessionId() ?? '', turn_seq: turn.seq, priority: turn.req.priority, event: r.interrupted ? 'interrupted' : 'result', result, latency_ms: turn.sentAt ? Date.now() - turn.sentAt : undefined, cache_state: turn.seq <= 1 ? 'cold' : 'warm' });
      this.opts.onResult?.(turn.req.msgId, result);
      this.pump(); // 释放→队列下一件（M-3 串轮防：result 到了才泵）
    };
  }

  /** keeper stdout 协议行喂入: result 行到达→完成当前回合（M-3: result 到才释放） */
  feedProtocolLine(line: string): boolean {
    const t = line.trim();
    if (!t) return false;
    let obj: Record<string, unknown>;
    try { obj = JSON.parse(t); } catch { return false; }
    if (obj.type !== 'result') return false;
    const turn = this.current;
    if (!turn) return true; // 非投递回合 result（自循环面）——吞
    const isErr = obj.is_error === true;
    const result = typeof obj.result === 'string' ? obj.result : '(empty)';
    // M-3: 超时窗内（interrupt 已发）的 result=aborted 面仍释放（error_during_execution 真值）
    const interrupted = this.interruptSent && isErr;
    turn.resolve({ ok: !isErr, result, interrupted });
    return true;
  }

  queueDepth(): number { return this.queue.length + (this.current ? 1 : 0); }
  busy(): boolean { return this.current !== null; }

  /** H-1 甲形迁移件①: 提取全部待运件（current 在途标 interrupted(process-exit) 后并入队首）——原 msg_id 按序 */
  drainForMigration(): DispatchRequest[] {
    const reqs: DispatchRequest[] = [];
    if (this.current) {
      const t = this.current;
      this.current = null;
      t.resolve({ ok: false, interrupted: true, result: '(process-exit·迁移重入队)' }); // timer 清+journal interrupted+零 map（重入队零挡）
      reqs.push(t.req);
    }
    for (const t of this.queue.splice(0)) reqs.push(t.req);
    return reqs;
  }

  /** H-1 甲形迁移件②: 迁移件按原序入新队（同 msg_id 重入队照 D1 原形·journal migrate 逐条） */
  ingestMigrated(reqs: DispatchRequest[]): void {
    for (const r of reqs) {
      this.accept(r); // accept 面（去重/优先级/journal accepted）原形
      this.journal.append({ msgId: r.msgId, seat: this.seat, delivery_form: 'resident-stream', session_id: this.stream.sessionId() ?? '', turn_seq: this.turnSeq, priority: r.priority, event: 'migrated' });
    }
    this.pump();
  }
}
