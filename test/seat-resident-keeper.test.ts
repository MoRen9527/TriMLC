// B8-3 实现段·D-7 三组竞态用例（v1.1 D-7 形·M-7 前置）——spawn 注入桩形（零真进程·零挂）
// 三组: ①exit 回调按进程身份核删（迟到旧 exit 不删新 proc）
//       ②stdin/child error 监听（写毁不炸宿主）
//       ③sessionStore 原子写（tmp+rename·半写窗零暴露）+roster mode 拒启面
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import {
  ResidentKeeper, atomicWriteJson, validateEntry, buildResumeArgs, clearEnvForSpawn,
  type SeatModeEntry,
} from '../src/orchestration/seat-resident-keeper.ts';

// ── 假 child 桩: EventEmitter+可毁 stdin（kill/destroy/emit 全可控） ──
function fakeChildFactory() {
  const make = () => {
    const child = new EventEmitter() as EventEmitter & {
      pid: number; exitCode: number | null; killed: boolean;
      stdin: EventEmitter & { write: (s: string) => boolean; end: () => void; destroy: () => void };
      stdout: EventEmitter;
      stderr: EventEmitter;
      kill: () => boolean; destroy: () => void;
    };
    child.pid = Math.floor(Math.random() * 90000) + 10000;
    child.exitCode = null; child.killed = false;
    // stdout 桩带 Readable 面（readline createInterface 需 resume/pause/read）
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

function tmpRosterDoc(seats: SeatModeEntry[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'b8-keeper-test-'));
  const p = join(dir, 'seats-mresidents.json');
  writeFileSync(p, JSON.stringify({ version: 1, seats }, null, 2), 'utf-8');
  return p;
}

const SID1 = '11111111-1111-4111-8111-111111111111';

test('D7-① exit 回调按进程身份核删：迟到旧 exit 不删新 proc', async () => {
  const rp = tmpRosterDoc([]);
  let spawned: ReturnType<typeof fakeChildFactory>[] = [];
  const make = fakeChildFactory();
  const keeper = new ResidentKeeper(rp, 'fake-claude', () => {}, ((bin, args, opts) => {
    const c = make();
    spawned.push(c);
    // 模拟真 spawn 语义: stdin/stdout 已是桩面（EventEmitter）·opts.env 透传面忽略
    queueMicrotask(() => c.emit('spawn'));
    return c;
  }) as never);

  const r1 = keeper.start({ seat: 't-x', agent: 'rd-trainer', mode: 'resident', sessionId: SID1, cwd: tmpdir() });
  assert.equal(r1.ok, true);
  assert.equal(keeper.list().length, 1);
  const firstChild = spawned[0];

  firstChild.kill(); // exit→身份核删（cur===ref）
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(keeper.list().length, 0, '旧进程 exit 后 map 清空');

  const r2 = keeper.start({ seat: 't-x', agent: 'rd-trainer', mode: 'resident', sessionId: SID1, cwd: tmpdir() });
  assert.equal(r2.ok, true);
  assert.equal(keeper.list().length, 1, '新进程在役');
  const secondPid = keeper.list()[0].child.pid;

  firstChild.emit('exit', 1, null); // 迟到旧 exit 重放
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(keeper.list().length, 1, '迟到旧 exit 不删新 proc');
  assert.equal(keeper.list()[0].child.pid, secondPid, '现役仍为新进程');
  const kinds = keeper.eventsLog().map((e) => e.kind);
  assert.ok(kinds.includes('stale-exit'), `stale-exit 事件在卷: ${kinds.join(',')}`);
});

test('D7-② stdin/child error 监听：写毁不炸宿主', async () => {
  const rp = tmpRosterDoc([]);
  const make = fakeChildFactory();
  const keeper = new ResidentKeeper(rp, 'fake-claude', () => {}, ((bin, args, opts) => {
    const c = make();
    queueMicrotask(() => c.emit('spawn'));
    return c;
  }) as never);

  const r = keeper.start({ seat: 't-e', agent: 'rd-trainer', mode: 'resident', sessionId: '22222222-2222-4222-8222-222222222222', cwd: tmpdir() });
  assert.equal(r.ok, true);
  const proc = keeper.list()[0];

  // 写毁面: stdin 桩 write→emit error（监听正形=事件捕获·宿主不炸）
  assert.doesNotThrow(() => proc.child.stdin.write('x\n'));
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(keeper.eventsLog().some((e) => e.kind === 'stdin-error'), 'stdin-error 事件在卷');
  // child error 面（destroy 路径）
  assert.doesNotThrow(() => proc.child.destroy());
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(keeper.eventsLog().filter((e) => e.kind === 'stdin-error').length >= 1, 'error 监听捕获面');
  assert.doesNotThrow(() => keeper.list(), '宿主活体');
});

test('D7-③ sessionStore 原子写：tmp+rename·无半写残留', () => {
  const dir = mkdtempSync(join(tmpdir(), 'b8-atomic-'));
  const p = join(dir, 'roster.json');
  const doc = { version: 1, seats: [{ seat: 'a', agent: 'x', mode: 'fork' }] };
  atomicWriteJson(p, doc);
  assert.deepEqual(JSON.parse(readFileSync(p, 'utf-8')), doc, '终态完整');
  const leftovers = readdirSync(dir).filter((f) => f.includes('.tmp-'));
  assert.equal(leftovers.length, 0, `tmp 残留零: ${leftovers.join(',')}`);
  atomicWriteJson(p, { version: 2, seats: [] });
  assert.deepEqual(JSON.parse(readFileSync(p, 'utf-8')), { version: 2, seats: [] }, '连写终态完整');
});

test('D7-③ roster mode 拒启面（v1.1 裁③）', () => {
  assert.match(validateEntry({ seat: 'a', agent: 'x', mode: 'hot' as never })!, /mode 非法/);
  assert.match(validateEntry({ seat: 'a', agent: 'x', mode: 'resident' })!, /缺 sessionStore/);
  assert.match(validateEntry({ seat: 'a', agent: '', mode: 'fork' })!, /缺 agent/);
  assert.equal(validateEntry({ seat: 'a', agent: 'x', mode: 'resident', sessionId: '33333333-3333-4333-8333-333333333333' }), null);

  const rp = tmpRosterDoc([]);
  const keeper = new ResidentKeeper(rp, 'fake-claude');
  const r = keeper.start({ seat: 'b', agent: 'x', mode: 'resident' });
  assert.equal(r.ok, false);
  assert.ok(keeper.eventsLog().some((e) => e.kind === 'refuse'));
  assert.equal(keeper.list().length, 0);
});

test('D-6 钉死形: buildResumeArgs+env 清面', () => {
  const args = buildResumeArgs({ seat: 'm-rdt', agent: 'rd-trainer', mode: 'resident', sessionId: 'c505ffcb-0b28-4876-9bac-c806c77dc7f2', permissionMode: 'acceptEdits', model: 'glm-x' });
  assert.ok(args.includes('--resume'));
  assert.ok(args.includes('c505ffcb-0b28-4876-9bac-c806c77dc7f2'));
  assert.ok(args.includes('--agent') && args.includes('rd-trainer'));
  assert.ok(args.includes('--verbose'));
  assert.ok(!args.includes('--fork-session'), '属主模型: 零 fork 形');
  const env = clearEnvForSpawn({ ANTHROPIC_MODEL: 'x', KEEP: 'y' } as NodeJS.ProcessEnv);
  assert.equal(env.ANTHROPIC_MODEL, undefined);
  assert.equal(env.KEEP, 'y');
});
