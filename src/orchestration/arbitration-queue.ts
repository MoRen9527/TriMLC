// ── 仲裁库（W2-2·M-6 裁承·B10 三线共用基座 v1 形）──
// 真源: cto-b10-2-arch-verdict-v11 §一 M-6（抽仲裁库——keeper 与 relay 共用一套·
// 队列/回执/优先级/持久化·不并第二套实现）+M-6 合包扩项（队列持久化补 K-5 drain 缺口
// 同根+H-1/H-4 共用库一次修）。
// 形态: 通用核心 ArbiterQueue<T>（优先级插序 FIFO/去重回执/turn 生命周期 waiter+interrupt/
// 迁移 drain+ingest）+TurnRunner 注入缝（IO 层宿主承担——keeper=信封写 stdin 面·relay=
// holder spawn headless 面）+ArbiterJournalSink 持久化注入缝。
// 消费面现势: ①TriMLC keeper ResidentDispatcher（resident-dispatch.ts）——**迁移切形候
// M-6 合包窗激活段**（现役零动=热区保护 13/13 照守·本库=落码+接口钉形）②TriCompany BOD
// relay（W2-1）——接口对表形（跨仓包依赖拓扑候 CTO 裁·过渡=接口镜像形如实注）。
// H-1 教训内化: timer 清理收口库层（drain/complete 全路径 clearTimeout）·pid 守卫面=宿主
// 层职责（库层零 pid 假设·StreamHandle 语义归宿主）。
export const ARBITER_PRIORITY = { ceo: 0, human: 1, task: 2, remind: 3 } as const;
export type ArbiterPriority = keyof typeof ARBITER_PRIORITY;

export const ARBITER_WAITER_MS_DEFAULT = 240_000;

/** 队列项（泛化 payload——keeper=DispatchRequest·relay=relay turn 请求形）。 */
export interface ArbiterItem<T> {
  msgId: string;
  priority: ArbiterPriority;
  payload: T;
  /** 入队时标（ms·持久化/对表面）。 */
  enqueuedAt?: number;
}

/** 受理回执（M-2 受理面+M-4 去重面+E2 入队回执 queuedPosition 面）。 */
export interface ArbiterReceipt {
  accepted: boolean;
  duplicate: boolean;
  msgId: string;
  queuedPosition?: number;
  /** duplicate=true 时=原回执结果。 */
  priorResult?: string;
}

/** 持久化注入缝（append-only·宿主承担落盘形——keeper=DispatchJournal·relay=journal 形）。 */
export interface ArbiterJournalSink {
  append(event: string, item: ArbiterItem<unknown>, extra?: Record<string, unknown>): void;
}

/** IO 注入缝：宿主承担派发/interrupt 物理（stdin 写/headless spawn/进程 abort）。 */
export interface ArbiterTurnRunner<T> {
  /** 派发一件。false=派发失败（件回队首·库层 journal dispatch-failed）。 */
  dispatch(item: ArbiterItem<T>): boolean;
  /** waiter 超时 interrupt 语义（宿主承担协议面——control_request/进程 abort）。 */
  interrupt(item: ArbiterItem<T>): void;
}

interface DeckTurn<T> {
  item: ArbiterItem<T>;
  seq: number;
  sentAt: number;
  waiterMs: number;
  timer?: NodeJS.Timeout;
}

export class ArbiterQueue<T> {
  private queue: ArbiterItem<T>[] = [];
  private deck: DeckTurn<T> | null = null;
  private results = new Map<string, string>(); // M-4 去重回执（interrupted 迁移形零 set·D1 语义）
  private turnSeq = 0;
  private interruptSent = false;

  constructor(
    private readonly runner: ArbiterTurnRunner<T>,
    private readonly journal?: ArbiterJournalSink,
    private readonly opts: { waiterMs?: number } = {},
  ) {}

  /** 受理面：去重查（重复=原回执零重派）→优先级插序（同序 FIFO）→journal accepted→泵。 */
  accept(item: ArbiterItem<T>): ArbiterReceipt {
    const prior = this.results.get(item.msgId);
    if (prior !== undefined) {
      this.journal?.append('duplicate', item, { result: prior });
      return { accepted: true, duplicate: true, msgId: item.msgId, priorResult: prior };
    }
    const full: ArbiterItem<T> = { ...item, enqueuedAt: item.enqueuedAt ?? Date.now() };
    let pos = 0;
    while (pos < this.queue.length && ARBITER_PRIORITY[this.queue[pos]!.priority] <= ARBITER_PRIORITY[full.priority]) pos++;
    this.queue.splice(pos, 0, full);
    this.journal?.append('accepted', full);
    this.pump();
    return { accepted: true, duplicate: false, msgId: full.msgId, queuedPosition: this.deck?.item === full ? 0 : pos };
  }

  /** 泵：空闲且队列非空→runner 派发+waiter timer（超时 interrupt·result 到才释放）。 */
  pump(): void {
    if (this.deck || this.queue.length === 0) return;
    const item = this.queue.shift()!;
    const seq = ++this.turnSeq;
    const sentAt = Date.now();
    const waiterMs = this.opts.waiterMs ?? ARBITER_WAITER_MS_DEFAULT;
    this.deck = { item, seq, sentAt, waiterMs };
    this.interruptSent = false;
    const ok = this.runner.dispatch(item);
    this.journal?.append(ok ? 'sent' : 'dispatch-failed', item, { seq });
    if (!ok) {
      this.deck = null;
      this.results.set(item.msgId, '(dispatch-failed)');
      this.pump();
      return;
    }
    const deck = this.deck;
    const timer = setTimeout(() => {
      if (this.deck !== deck) return;
      if (!this.interruptSent) {
        this.interruptSent = true;
        this.runner.interrupt(item);
        this.journal?.append('timeout-interrupt', item, { seq });
      }
    }, waiterMs);
    deck.timer = timer;
  }

  /** 宿主喂 result（一次一 turn·current 隐含 msgId）——result 到才释放（串轮防）。 */
  completeCurrent(result: { ok: boolean; result?: string; interrupted?: boolean }): boolean {
    const deck = this.deck;
    if (!deck) return false;
    if (deck.timer) clearTimeout(deck.timer); // H-1 教训内化：全路径 timer 清
    this.deck = null;
    const text = result.result ?? (result.interrupted ? '(aborted)' : '(no-result)');
    // H-1 修形承：interrupted（迁移形）=零 map.set（同 msg_id 重入队零挡·D1 语义）
    if (!result.interrupted) this.results.set(deck.item.msgId, text);
    this.journal?.append(result.interrupted ? 'interrupted' : 'result', deck.item, {
      seq: deck.seq,
      result: text,
      latency_ms: Date.now() - deck.sentAt,
    });
    this.pump();
    return true;
  }

  queueDepth(): number { return this.queue.length + (this.deck ? 1 : 0); }
  busy(): boolean { return this.deck !== null; }

  /** 迁移件①：提取全部待运件（在途标 interrupted 后并入——timer 清+零 map·原 msg_id 按序）。 */
  drainForMigration(): ArbiterItem<T>[] {
    const items: ArbiterItem<T>[] = [];
    if (this.deck) {
      const d = this.deck;
      this.deck = null;
      if (d.timer) clearTimeout(d.timer);
      this.completeCurrentRaw(d, { ok: false, interrupted: true });
      items.push(d.item);
    }
    for (const it of this.queue.splice(0)) items.push(it);
    return items;
  }

  /** 迁移件②：按原序入新队（accept 面+journal migrated 逐条）。 */
  ingestMigrated(items: ArbiterItem<T>[]): void {
    for (const it of items) {
      this.accept(it);
      this.journal?.append('migrated', it);
    }
    this.pump();
  }

  /** completeCurrent 的迁移内用形（零 pump·drain 面自控）。 */
  private completeCurrentRaw(deck: DeckTurn<T>, result: { ok: boolean; result?: string; interrupted?: boolean }): void {
    const text = result.result ?? (result.interrupted ? '(aborted)' : '(no-result)');
    if (!result.interrupted) this.results.set(deck.item.msgId, text);
    this.journal?.append(result.interrupted ? 'interrupted' : 'result', deck.item, { seq: deck.seq, result: text });
  }
}
