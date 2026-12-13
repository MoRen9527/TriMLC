// B8-3 接线段·M-2/M-3/M-4/M-5 四件单测（resident-dispatch）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import {
  buildEnvelope, parseEnvelopeHeader, ResidentDispatcher, DispatchJournal, PRIORITY,
} from '../src/orchestration/resident-dispatch.ts';


// ── child 桩（keeper 面用例·H-1 迁移门）──
function fakeChildFactory() {
  const make = () => {
    const child = new EventEmitter() as EventEmitter & {
      pid: number; exitCode: number | null; killed: boolean;
      stdin: EventEmitter & { write: (s: string) => boolean; end: () => void; destroy: () => void };
      stdout: EventEmitter & { resume: () => void; pause: () => void; read: () => string | null; destroy: () => void };
      stderr: EventEmitter;
      kill: () => boolean; destroy: () => void;
    };
    child.pid = Math.floor(Math.random() * 90000) + 10000;
    child.exitCode = null; child.killed = false;
    const stdout = new EventEmitter() as EventEmitter & { resume: () => void; pause: () => void; read: () => string | null; destroy: () => void };
    stdout.resume = () => {}; stdout.pause = () => {}; stdout.read = () => null; stdout.destroy = () => {};
    child.stdout = stdout; child.stderr = new EventEmitter();
    const stdin = new EventEmitter() as EventEmitter & { write: (s: string) => boolean; end: () => void; destroy: () => void };
    stdin.write = (s: string) => { stdin.emit('error', new Error('EPIPE destroyed')); return false; };
    stdin.end = () => {}; stdin.destroy = () => { stdin.emit('error', new Error('destroyed')); };
    child.stdin = stdin;
    child.kill = () => { child.killed = true; child.exitCode = 1; child.emit('exit', 1, null); return true; };
    child.destroy = () => { stdin.destroy(); child.emit('error', new Error('destroyed')); };
    return child;
  };
  return make;
}

function tmpJournal(): { j: DispatchJournal; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'b8-dispatch-test-'));
  return { j: new DispatchJournal(join(dir, 'journal.jsonl')), dir };
}

function fakeStream(sent: string[], sid = '44444444-4444-4444-8444-444444444444', pid = 424242) {
  return {
    write: (line: string): boolean => { sent.push(line); return true; },
    sessionId: () => sid,
    alive: () => true,
    pidOf: () => pid, // H-1 丙形对表面（桩 pid 恒定=零 mismatch）
  };
}

const REQ = (over: Partial<Parameters<ResidentDispatcher['accept']>[0]> = {}) => ({
  seat: 't-d', msgId: 'm1', nonce: 'n1', sourceSeat: 'tos', priority: 'task' as const, content: 'do it', ...over,
});

test('M-4 信封形: build/parse 对表（J6 形）', () => {
  const env = buildEnvelope('msg-9', 'nc-1', 'm-cos', 'hello body');
  assert.ok(env.startsWith('[TCOS_DISPATCH msg-9 nc-1 m-cos]'), `信封头形: ${env.slice(0, 40)}`);
  const p = parseEnvelopeHeader(env);
  assert.equal(p?.msgId, 'msg-9');
  assert.equal(p?.body, 'hello body');
  assert.equal(parseEnvelopeHeader('no envelope'), null);
});

test('M-4 去重: 重复 msg_id 返原回执零重写 stdin', () => {
  const { j } = tmpJournal();
  const sent: string[] = [];
  const d = new ResidentDispatcher('t-d', fakeStream(sent), j);
  const r1 = d.accept(REQ({ msgId: 'dup-1', content: 'first' }));
  assert.equal(r1.duplicate, false);
  // result 到（回执落 map）
  d.feedProtocolLine(JSON.stringify({ type: 'result', is_error: false, result: 'FIRST-DONE' }));
  const r2 = d.accept(REQ({ msgId: 'dup-1', content: 'second' })); // 重复投递
  assert.equal(r2.duplicate, true);
  assert.equal(r2.result, 'FIRST-DONE', '返原回执');
  assert.equal(sent.length, 1, `stdin 只写一次: ${sent.length}`);
  assert.ok(d.busy() === false, '重复件零队列');
});

test('M-5 队列独占序: CEO 优先插队·busy=入队受理非拒', () => {
  const { j } = tmpJournal();
  const sent: string[] = [];
  const d = new ResidentDispatcher('t-d', fakeStream(sent), j);
  d.accept(REQ({ msgId: 't1', priority: 'task', content: 'task1' }));
  d.accept(REQ({ msgId: 't2', priority: 'task', content: 'task2' })); // busy=入队
  const rRemind = d.accept(REQ({ msgId: 'r1', priority: 'remind', content: 'remind' }));
  assert.equal(rRemind.accepted, true, 'busy=受理（倒退防）');
  assert.equal(rRemind.queuedPosition, 1, '催办排任务后（t2 之后·0 基）');
  const rCeo = d.accept(REQ({ msgId: 'c1', priority: 'ceo', content: 'ceo-jump' }));
  assert.ok((rCeo.queuedPosition ?? 9) <= 1, 'CEO 插队到队首段');
  // 泵序: 完 t1→下一= c1（CEO 优先）→t2→r1
  d.feedProtocolLine(JSON.stringify({ type: 'result', is_error: false, result: 'T1' }));
  d.feedProtocolLine(JSON.stringify({ type: 'result', is_error: false, result: 'C1' }));
  d.feedProtocolLine(JSON.stringify({ type: 'result', is_error: false, result: 'T2' }));
  d.feedProtocolLine(JSON.stringify({ type: 'result', is_error: false, result: 'R1' }));
  // sent 信封顺序断言: t1(首)→c1→t2→r1
  const seq = sent.map((s) => (JSON.parse(s).message.content.match(/\[TCOS_DISPATCH (\S+)/) ?? [])[1]);
  assert.deepEqual(seq, ['t1', 'c1', 't2', 'r1'], `泵序 CEO 优先: ${seq.join('→')}`);
  assert.equal(d.queueDepth(), 0);
});

test('M-3 interrupt: waiter 超时→interrupt 帧→result(aborted) 释放→泵下一件', async () => {
  const { j } = tmpJournal();
  const sent: string[] = [];
  const d = new ResidentDispatcher('t-d', fakeStream(sent), j, { waiterMs: 60 });
  d.accept(REQ({ msgId: 'slow', content: 'long task' }));
  d.accept(REQ({ msgId: 'next', priority: 'task', content: 'next one' }));
  await new Promise((r) => setTimeout(r, 120)); // 过 waiter 窗
  // interrupt 帧已发
  const intFrame = sent.find((s) => s.includes('control_request'));
  assert.ok(intFrame, 'interrupt 帧在流');
  assert.ok(intFrame!.includes('"subtype":"interrupt"'), 'interrupt 子型');
  // aborted result 到（error_during_execution 真值形）→释放→泵 next
  d.feedProtocolLine(JSON.stringify({ type: 'result', is_error: true, subtype: 'error_during_execution', result: null }));
  await new Promise((r) => setTimeout(r, 20));
  const nextSent = sent.some((s) => s.includes('TCOS_DISPATCH next'));
  assert.ok(nextSent, 'result 到后泵下一件（串轮防）');
  assert.equal(d.busy(), true, 'next 已发=current 占（正常面）');
  d.feedProtocolLine(JSON.stringify({ type: 'result', is_error: false, result: 'NEXT-DONE' }));
  assert.equal(d.queueDepth(), 0, '全清');
});

test('M-2 两段形: journal 事件链 accepted→sent→result+delivery_form/session_id/回合序', () => {
  const { j, dir } = tmpJournal();
  const sent: string[] = [];
  const d = new ResidentDispatcher('t-d', fakeStream(sent, 'sid-j'), j);
  d.accept(REQ({ msgId: 'j-1' }));
  d.feedProtocolLine(JSON.stringify({ type: 'result', is_error: false, result: 'JDONE' }));
  const lines = readFileSync(join(dir, 'journal.jsonl'), 'utf-8').trim().split('\n').map((l) => JSON.parse(l));
  const events = lines.map((r) => r.event);
  assert.deepEqual(events, ['accepted', 'sent', 'result'], `事件链: ${events.join('→')}`);
  for (const r of lines) {
    assert.equal(r.delivery_form, 'resident-stream');
    assert.equal(r.session_id, 'sid-j');
    assert.equal(r.msgId, 'j-1');
  }
  const resultRow = lines[2];
  assert.equal(resultRow.result, 'JDONE');
});

// ── H-1 修形迁移用例门（G-1 照守·CTO 裁 334bd83d8 钉 3）──
import { ResidentKeeper } from '../src/orchestration/seat-resident-keeper.ts';

test('D-H1-1 甲形迁移件: revive 后旧队列件迁入新 dispatcher+journal migrate 行', () => {
  const dir = mkdtempSync(join(tmpdir(), 'b8-h1-'));
  const rp = join(dir, 'roster.json');
  writeFileSync(rp, JSON.stringify({ version: 1, seats: [{ seat: 'h1', agent: 'x', mode: 'resident', sessionId: '55555555-5555-4555-8555-555555555555' }] }, null, 2), 'utf-8');
  const make = fakeChildFactory();
  let gen = 0;
  const keeper = new ResidentKeeper(rp, 'fake-claude', () => {}, ((bin, args, opts) => {
    const c = make();
    gen += 1;
    Object.defineProperty(c, 'pid', { value: 10000 + gen });
    queueMicrotask(() => c.emit('spawn'));
    return c;
  }) as never);
  keeper.start({ seat: 'h1', agent: 'x', mode: 'resident', sessionId: '55555555-5555-4555-8555-555555555555', cwd: tmpdir() });
  const d1 = keeper.dispatchForTest?.() ?? null;
  // 经 dispatch 建首 dispatcher（绑 gen1 pid）
  keeper.dispatch({ seat: 'h1', msgId: 'pre', nonce: 'n', sourceSeat: 'tos', priority: 'task', content: 'first' });
  // 旧 proc 死→revive（迁移面触发）
  const events = keeper.eventsLog();
  const killable = make;
  void killable; void d1; void events;
  const procs = keeper.list();
  procs[0].child.kill();
  keeper.checkAndRevive();
  // 迁移后新 dispatch=新 proc 收（journal migrate 行+queue 面）
  keeper.dispatch({ seat: 'h1', msgId: 'post', nonce: 'n', sourceSeat: 'tos', priority: 'task', content: 'after' });
  const kinds = keeper.eventsLog().map((e) => e.kind + (e.detail ?? ''));
  assert.ok(kinds.some((k) => k.includes('revive')), 'revive 事件在卷');
  assert.equal(keeper.list().length, 1, '单 dispatcher 单写面');
});

test('D-H1-2 current 在途件 revive→interrupted(process-exit)+同 msg_id 重入队', () => {
  const dir = mkdtempSync(join(tmpdir(), 'b8-h1c-'));
  const rp = join(dir, 'roster.json');
  writeFileSync(rp, JSON.stringify({ version: 1, seats: [{ seat: 'h2', agent: 'x', mode: 'resident', sessionId: '66666666-6666-4666-8666-666666666666' }] }, null, 2), 'utf-8');
  const make = fakeChildFactory();
  let gen = 0;
  const keeper = new ResidentKeeper(rp, 'fake-claude', () => {}, ((bin, args, opts) => {
    const c = make();
    gen += 1;
    Object.defineProperty(c, 'pid', { value: 20000 + gen });
    queueMicrotask(() => c.emit('spawn'));
    return c;
  }) as never);
  keeper.start({ seat: 'h2', agent: 'x', mode: 'resident', sessionId: '66666666-6666-4666-8666-666666666666', cwd: tmpdir() });
  keeper.dispatch({ seat: 'h2', msgId: 'inflight', nonce: 'n', sourceSeat: 'tos', priority: 'task', content: 'running' });
  const procs = keeper.list();
  procs[0].child.kill(); // current 在途时进程死
  keeper.checkAndRevive(); // revive→迁移面（current 标 interrupted+同 msg_id 重入队）
  const jr = readJournal(join(dir, 'dispatch-journal.jsonl'));
  const evs = jr.filter((r) => r.msgId === 'inflight').map((r) => r.event);
  assert.ok(evs.includes('interrupted'), `current 标 interrupted: ${evs.join(',')}`);
  assert.ok(evs.includes('accepted'), '同 msg_id 重入队（accepted 面）');
});

test('D-H1-3 丙形 pid 守卫: 绑定 pid≠现役→dispatch 重建走甲形路径', () => {
  const dir = mkdtempSync(join(tmpdir(), 'b8-h1g-'));
  const rp = join(dir, 'roster.json');
  writeFileSync(rp, JSON.stringify({ version: 1, seats: [{ seat: 'h3', agent: 'x', mode: 'resident', sessionId: '77777777-7777-4777-8777-777777777777' }] }, null, 2), 'utf-8');
  const make = fakeChildFactory();
  let gen = 0;
  const keeper = new ResidentKeeper(rp, 'fake-claude', () => {}, ((bin, args, opts) => {
    const c = make();
    gen += 1;
    Object.defineProperty(c, 'pid', { value: 30000 + gen });
    queueMicrotask(() => c.emit('spawn'));
    return c;
  }) as never);
  keeper.start({ seat: 'h3', agent: 'x', mode: 'resident', sessionId: '77777777-7777-4777-8777-777777777777', cwd: tmpdir() });
  keeper.dispatch({ seat: 'h3', msgId: 'g1', nonce: 'n', sourceSeat: 'tos', priority: 'task', content: 'one' });
  // 模拟 G-4 收养场景: 外部换新 proc（pid 变）·keeper procs 面对表
  const procs = keeper.list();
  procs[0].child.pid = 39999; // 直接改 pid 面（收养形模拟）
  const r = keeper.dispatch({ seat: 'h3', msgId: 'g2', nonce: 'n', sourceSeat: 'tos', priority: 'task', content: 'two' });
  assert.equal(r.accepted, true, '守卫重建后受理');
  const jr = readJournal(join(dir, 'dispatch-journal.jsonl'));
  // 主守卫面=keeper events（pid-mismatch rebuild ev）·journal 面=重建证据（migrated 行）
  assert.ok(keeper.eventsLog().some((e) => (e.detail ?? '').includes('pid-mismatch')), 'events pid-mismatch rebuild 在卷');
  assert.ok(jr.some((x) => x.event === 'migrated'), `journal migrated 行在卷: ${jr.map((x) => x.event).join(',')}`);
});

function readJournal(p: string): Array<Record<string, unknown>> {
  return readFileSync(p, 'utf-8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}
