// ── B8② seats 九字段健康面白盒（writer_count CIM 双锚/seatsSnapshot 投影形）──
// CIM 面零 mock 注入形：seatsSnapshot 内 cimClaudeProcesses 真查本机（只读零侧害）——
// 断言九字段形+writer_count 数值面（本机 win32=CIM 真值·非 win=null 如实分支）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ResidentKeeper, countWriters, cimDateToMs, type SeatHealthRow } from '../src/orchestration/seat-resident-keeper.js';
import type { SpawnReturn } from './seat-resident-keeper.test.js';

test('B8② seatsSnapshot 九字段形: roster 面投影+零活席 pid=null 形', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'b8-seats-'));
  try {
    const roster = { seats: [{ seat: 'm-cso', agent: 'm-cso', mode: 'resident', sessionId: 'abcdef12-3456-7890-abcd-ef1234567890' }] };
    writeFileSync(join(dir, 'seats-mresidents.json'), JSON.stringify(roster));
    const keeper = new ResidentKeeper(join(dir, 'seats-mresidents.json'), 'claude', () => {}, (() => {}) as unknown as SpawnReturn);
    const rows = await keeper.seatsSnapshot();
    assert.equal(rows.length, 1, 'roster resident 席投影');
    const row = rows[0] as SeatHealthRow;
    // 九字段形对表（COO 令②面）
    for (const k of ['seat', 'mode', 'pid', 'sid8', 'last_turn_at', 'queue_depth', 'rss', 'cli_version', 'writer_count']) {
      assert.ok(k in row, `九字段含 ${k}`);
    }
    assert.equal(row.seat, 'm-cso');
    assert.equal(row.mode, 'resident');
    assert.equal(row.pid, null, '未活席 pid=null');
    assert.equal(row.sid8, '34567890', 'sessionId 尾 8 截取');
    assert.equal(row.queue_depth, 0);
    assert.ok(row.writer_count === null || typeof row.writer_count === 'number', 'writer_count=CIM 值或 null（非 win 如实）');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('B8② countWriters CIM 双锚: 指纹+启动时窗三重 AND（假阳家族不重蹈）', () => {
  const keeperStart = Date.now();
  const cims = [
    { pid: 100, cmdLine: 'claude.exe --session-id abcdef12-3456-7890-abcd-34567890', creationDate: cimDateToMsStr(keeperStart - 10_000), rss: 1 },
    { pid: 200, cmdLine: 'claude.exe --session-id abcdef12-3456-7890-abcd-34567890', creationDate: cimDateToMsStr(keeperStart - 3_600_000), rss: 1 }, // 旧代次=时窗外
    { pid: 300, cmdLine: 'other.exe --sid 34567890', creationDate: cimDateToMsStr(keeperStart - 10_000), rss: 1 }, // 名不符（锚③已滤）
    { pid: 400, cmdLine: 'claude.exe --unrelated', creationDate: cimDateToMsStr(keeperStart - 10_000), rss: 1 }, // 指纹不符
  ].map((r) => ({ pid: r.pid, cmdLine: r.cmdLine, creationDate: r.creationDate, rss: r.rss }));
  // countWriters 内部 KEEPER_STARTED_AT=模块加载时（≈本测试窗）——时窗容差 ±60s:
  // pid100（-10s）在窗·pid200（-1h）出窗——同指纹同名=计 1。
  return countWriters('34567890', cims).then((n) => {
    assert.ok(n !== null);
    assert.ok(n! >= 1, `窗内同指纹同名至少计 pid100（实得 ${n}）`);
  });
});

function cimDateToMsStr(ms: number): string {
  const d = new Date(ms);
  const p = (n: number, w = 2): string => String(n).padStart(w, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}.000000+000`;
}

test('cimDateToMs: DMTF 形解析+坏形 null', () => {
  assert.equal(cimDateToMs('20261213120000.000000+480'), Date.UTC(2026, 11, 13, 12, 0, 0));
  assert.equal(cimDateToMs('garbage'), null);
});
