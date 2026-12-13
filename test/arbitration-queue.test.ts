// ── 仲裁库白盒（W2-2·M-6 库基座）──
// 用例谱: 优先级插序/去重回执/turn 生命周期/waiter interrupt/迁移 drain+ingest/journal
// 全事件谱/dispatch 失败语义（resident-dispatch 原形承录）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { ArbiterQueue, ARBITER_PRIORITY } from '../src/orchestration/arbitration-queue.js';
import type { ArbiterItem, ArbiterJournalSink, ArbiterTurnRunner } from '../src/orchestration/arbitration-queue.js';

type P = { text: string };
const item = (msgId: string, priority: keyof typeof ARBITER_PRIORITY, text = msgId): ArbiterItem<P> =>
  ({ msgId, priority, payload: { text } });

function makeRunner(sent: ArbiterItem<P>[] = [], interrupted: ArbiterItem<P>[] = [], failMsgIds: Set<string> = new Set()): ArbiterTurnRunner<P> {
  return {
    dispatch(it) { if (failMsgIds.has(it.msgId)) return false; sent.push(it); return true; },
    interrupt(it) { interrupted.push(it); },
  };
}

test('优先级插序: 首件即派在途·余按序 ceo 恒前·同序 FIFO（accept 即泵原形）', () => {
  const sent: ArbiterItem<P>[] = [];
  const q = new ArbiterQueue<P>(makeRunner(sent));
  q.accept(item('t1', 'task'));
  q.accept(item('h1', 'human'));
  q.accept(item('t2', 'task'));
  q.accept(item('ceo1', 'ceo'));
  assert.deepEqual(sent.map((i) => i.msgId), ['t1'], 't1 空队即派在途');
  let guard = 0;
  while (q.busy() && guard++ < 10) q.completeCurrent({ ok: true });
  assert.deepEqual(sent.map((i) => i.msgId), ['t1', 'ceo1', 'h1', 't2'], '余按 ceo(0)>human(1)>task(2)·task 同序 FIFO');
});

test('去重回执: 完成后同 msgId 二投=原回执零重派（results-only 原形）', () => {
  const sent: ArbiterItem<P>[] = [];
  const q = new ArbiterQueue<P>(makeRunner(sent));
  const r1 = q.accept(item('m1', 'task'));
  assert.equal(r1.duplicate, false);
  assert.equal(q.busy(), true, '首投=在途');
  const r2 = q.accept(item('m1', 'task'));
  assert.equal(r2.accepted, true);
  assert.equal(r2.duplicate, false, '在途未完成二投=重入队（results-only 原形·非 duplicate）');
  q.completeCurrent({ ok: true, result: 'done-1' });
  const r3 = q.accept(item('m1', 'task'));
  assert.equal(r3.duplicate, true);
  assert.equal(r3.priorResult, 'done-1', '完成后二投=原结果回执');
  assert.equal(sent.length, 2, 'm1 首派+在途重入队件重派·完成三投零重派');
  while (q.busy()) q.completeCurrent({ ok: true }); // 收尾 timer 清
});

test('turn 生命周期: result 到才释放·泵下一件（串轮防）', () => {
  const sent: ArbiterItem<P>[] = [];
  const q = new ArbiterQueue<P>(makeRunner(sent));
  q.accept(item('a', 'task'));
  q.accept(item('b', 'task'));
  assert.deepEqual(sent.map((i) => i.msgId), ['a'], 'a 在途 b 留队');
  q.completeCurrent({ ok: true, result: 'ra' });
  assert.deepEqual(sent.map((i) => i.msgId), ['a', 'b'], 'a 释放→b 泵');
  q.completeCurrent({ ok: true, result: 'rb' });
  assert.equal(q.queueDepth(), 0);
  assert.equal(q.busy(), false);
  q.drainForMigration(); // 收尾 timer 清（防 240s 泄漏挂进程）
});

test('waiter 超时 interrupt: 超时发 interrupt·result 到仍释放', async () => {
  const sent: ArbiterItem<P>[] = [];
  const interrupted: ArbiterItem<P>[] = [];
  const q = new ArbiterQueue<P>(makeRunner(sent, interrupted), undefined, { waiterMs: 60 });
  q.accept(item('slow', 'task'));
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(interrupted.length, 1, 'waiter 超时 interrupt 已发');
  const fed = q.completeCurrent({ ok: false, result: 'error_during_execution', interrupted: true });
  assert.equal(fed, true);
  assert.equal(q.busy(), false, 'aborted 面仍释放');
});

test('迁移 drain+ingest: 在途标 interrupted 零 map·重入队零挡+journal 逐条', () => {
  const events: string[] = [];
  const journal: ArbiterJournalSink = { append: (ev) => events.push(ev) };
  const sent: ArbiterItem<P>[] = [];
  const q1 = new ArbiterQueue<P>(makeRunner(sent), journal);
  q1.accept(item('m1', 'task'));
  q1.accept(item('m2', 'task'));
  const drained = q1.drainForMigration();
  assert.deepEqual(drained.map((i) => i.msgId), ['m1', 'm2'], '在途+队列全提取按序');
  assert.ok(events.includes('interrupted'), '在途件 journal interrupted');
  // 新队 ingest: 同 msg_id 重入队零挡（interrupted 零 map 实锚）
  const q2 = new ArbiterQueue<P>(makeRunner(sent), journal);
  q2.ingestMigrated(drained);
  assert.equal(sent.length, 2, '两件重派');
  assert.ok(events.filter((e) => e === 'migrated').length === 2, 'journal migrated 逐条');
  q2.drainForMigration(); // 收尾 timer 清
});

test('dispatch 失败语义: results 标记+泵下一件（resident-dispatch 原形承录）', () => {
  const sent: ArbiterItem<P>[] = [];
  const runner = makeRunner(sent, [], new Set(['bad']));
  const q = new ArbiterQueue<P>(runner);
  q.accept(item('bad', 'task'));
  q.accept(item('good', 'task'));
  assert.deepEqual(sent.map((i) => i.msgId), ['good'], 'bad 失败标记后泵 good');
  const r = q.accept(item('bad', 'task'));
  assert.equal(r.duplicate, true, '失败件 msgId 入去重 map（原形语义）');
  q.drainForMigration(); // 收尾 timer 清
});

test('journal 全事件谱: accepted/sent/result/duplicate/timeout-interrupt/dispatch-failed', async () => {
  const events: Array<{ ev: string; msgId: string }> = [];
  const journal: ArbiterJournalSink = { append: (ev, it) => events.push({ ev, msgId: it.msgId }) };
  const q1 = new ArbiterQueue<P>(makeRunner([], [], new Set(['bf'])), journal, { waiterMs: 40 });
  q1.accept(item('ok1', 'task'));
  q1.completeCurrent({ ok: true, result: 'r' });
  q1.accept(item('ok1', 'task')); // 完成后二投=duplicate 命中
  q1.accept(item('bf', 'task'));
  const evs = events.map((e) => e.ev);
  assert.ok(evs.includes('accepted') && evs.includes('sent') && evs.includes('result') && evs.includes('duplicate') && evs.includes('dispatch-failed'), `谱=${evs.join(',')}`);
  q1.drainForMigration(); // 收尾 timer 清
});
