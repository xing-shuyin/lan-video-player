// 剪辑面板：标 A/B 点，把片段攒成一条"虚拟影片"
//
// 面板只跟服务端说话，不做任何媒体处理：
// 加一段 = 存一条 (itemId, start, end)；播放 = 打开 /watch/<clipId>。
import { esc, fmtTime, getJSON, store, apiFetch } from './common.js';

/**
 * @typedef {object} ClipSegmentView
 * @property {string} itemId
 * @property {number} start
 * @property {number} end
 * @property {string} title
 * @property {number} duration
 * @property {number} actualStart
 * @property {number} actualEnd
 * @property {number} actualDuration
 *
 * @typedef {object} ClipDetail
 * @property {{id:string, title:string}} clip
 * @property {ClipSegmentView[]} segments
 * @property {number} duration
 * @property {number} size
 * @property {'direct'|'encode'|null} mode
 * @property {{message:string, done:number, total:number}|null} pending
 * @property {string|null} error
 */

/** @param {string} id */
const $ = (id) => /** @type {HTMLElement} */ (document.getElementById(id));

/**
 * @param {string} url
 * @param {unknown} [body]
 */
/**
 * @param {string} url
 * @param {unknown} [body]
 * @param {string} [method]
 */
async function send(url, body, method = 'POST') {
  const init = body === undefined
    ? { method }
    : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
  const res = await apiFetch(url, init);
  /** @type {any} */
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* 非 JSON 响应 */
  }
  if (!res.ok) throw new Error(data?.error || `${res.status} ${res.statusText}`);
  return data;
}

/**
 * @param {object} opts
 * @param {() => number} opts.getTime 当前播放位置（秒）
 * @param {() => string} opts.itemId 当前视频 ID
 * @param {(msg: string) => void} opts.toast
 * @param {(opts: {title: string, note?: string, value?: string|null, okText?: string, danger?: boolean}) => Promise<string|null>} opts.ask
 */
export function createClipPanel(opts) {
  const panel = $('clipPanel');
  const titleInput = /** @type {HTMLInputElement} */ ($('clipTitle'));
  const aBtn = $('clipA');
  const bBtn = $('clipB');
  const rangeEl = $('clipRange');
  const addBtn = /** @type {HTMLButtonElement} */ ($('clipAdd'));
  const listEl = $('clipList');
  const totalEl = $('clipTotal');
  const playLink = /** @type {HTMLAnchorElement} */ ($('clipPlay'));
  const doneBtn = /** @type {HTMLButtonElement} */ ($('clipDone'));
  const delBtn = /** @type {HTMLButtonElement} */ ($('clipDelete'));

  /** @type {string} */
  let clipId = String(store.get('clipDraft', '') || '');
  /** @type {ClipDetail|null} */
  let detail = null;
  /** @type {number|null} */
  let markA = null;
  /** @type {number|null} */
  let markB = null;
  let visible = false;
  let busy = false;
  /** @type {number|undefined} */
  let pollTimer;

  aBtn.addEventListener('click', () => mark('a'));
  bBtn.addEventListener('click', () => mark('b'));
  addBtn.addEventListener('click', () => void addSegment());
  doneBtn.addEventListener('click', () => void finish());
  $('clipClose').addEventListener('click', () => hide());

  titleInput.addEventListener('change', () => {
    if (!clipId || !detail) return;
    const title = titleInput.value.trim();
    if (!title || title === detail.clip.title) return;
    void send(`/api/clip/${clipId}`, { title })
      .then((res) => {
        detail = /** @type {ClipDetail} */ (res);
        render();
      })
      .catch((err) => opts.toast(`改名失败：${err instanceof Error ? err.message : err}`));
  });

  listEl.addEventListener('click', (ev) => {
    const btn = /** @type {HTMLElement} */ (ev.target).closest('button');
    if (!btn || !detail) return;
    const index = Number(btn.dataset.index);
    if (!Number.isInteger(index)) return;
    const act = btn.dataset.act;
    if (act === 'del') void mutate(detail.segments.filter((_, i) => i !== index));
    else if (act === 'up' && index > 0) void mutate(swap(detail.segments, index, index - 1));
    else if (act === 'down' && index < detail.segments.length - 1) void mutate(swap(detail.segments, index, index + 1));
  });

  playLink.addEventListener('click', (ev) => {
    if (!detail || !detail.segments.length) ev.preventDefault();
  });

  delBtn.addEventListener('click', async () => {
    if (!clipId) return;
    const answer = await opts.ask({
      title: '删除这条剪辑？',
      note: '只删掉这条剪辑和它的片段引用，源视频不受影响。',
      value: null,
      okText: '删除',
      danger: true,
    });
    if (answer === null) return;
    try {
      await send(`/api/item/${clipId}`, undefined, 'DELETE');
      clearDraft();
      hide();
      opts.toast('剪辑已删除');
    } catch (err) {
      opts.toast(`删除失败：${err instanceof Error ? err.message : err}`);
    }
  });

  /**
   * @template T
   * @param {T[]} list
   * @param {number} a
   * @param {number} b
   */
  function swap(list, a, b) {
    const out = [...list];
    const tmp = out[a];
    out[a] = out[b];
    out[b] = tmp;
    return out;
  }

  /** 打开面板：有草稿就接着编，没有就空白面板 */
  async function show() {
    visible = true;
    panel.hidden = false;
    await ensure();
  }

  function hide() {
    visible = false;
    panel.hidden = true;
    if (pollTimer) window.clearTimeout(pollTimer);
  }

  /** 把这条剪辑从面板上放下（服务端数据不动）；下次打开剪刀就是新的一条 */
  function clearDraft() {
    clipId = '';
    store.set('clipDraft', '');
    detail = null;
    markA = null;
    markB = null;
    titleInput.value = '';
  }

  /** 完成：片段在加入时就已经存到服务端了，这里只结束草稿 */
  async function finish() {
    if (busy) return;
    const count = detail?.segments.length ?? 0;
    const title = detail?.clip.title ?? '';
    busy = true;
    try {
      // 旧版本点开面板就会建项目，0 段的空壳顺手清掉，别留在库里
      if (clipId && count === 0) await send(`/api/item/${clipId}`, undefined, 'DELETE').catch(() => {});
    } finally {
      busy = false;
    }
    clearDraft();
    hide();
    opts.toast(count ? `已保存「${title}」· ${count} 段，可以剪下一段了` : '已结束，没有留下片段');
  }

  function toggle() {
    if (visible) hide();
    else void show();
  }

  async function ensure() {
    if (busy) return;
    if (!clipId) {
      detail = null;
      render();
      return;
    }
    busy = true;
    try {
      detail = /** @type {ClipDetail} */ (await getJSON(`/api/clip/${clipId}`));
      render();
    } catch (err) {
      // 只有“真的不存在”才丢草稿；网络抖动留着下次再试
      if (err instanceof Error && err.message.startsWith('404')) {
        clearDraft();
      } else {
        opts.toast(`读取剪辑失败：${err instanceof Error ? err.message : err}`);
      }
      render();
    } finally {
      busy = false;
    }
  }

  /** @param {'a'|'b'} which */
  function mark(which) {
    // 先把当前播放位置抓下来，别被加载草稿的网络往返拖走
    const t = Math.max(0, Math.round(opts.getTime() * 10) / 10);
    if (!visible) {
      void show().then(() => applyMark(which, t));
      return;
    }
    applyMark(which, t);
  }

  /**
   * @param {'a'|'b'} which
   * @param {number} t
   */
  function applyMark(which, t) {
    if (which === 'a') {
      markA = t;
      if (markB != null && markB <= markA) markB = null;
    } else {
      if (markA == null) {
        opts.toast('先按 A 设起点');
        return;
      }
      if (t <= markA + 0.2) {
        opts.toast('终点要在起点之后');
        return;
      }
      markB = t;
    }
    renderMarks();
  }

  async function addSegment() {
    if (markA == null || markB == null || busy) return;
    busy = true;
    addBtn.disabled = true;
    try {
      const itemId = opts.itemId();
      /** @type {ClipDetail} */
      let res;
      if (clipId) {
        res = await send(`/api/clip/${clipId}/segments`, { itemId, start: markA, end: markB });
      } else {
        // 第一段才真正建项目：只开面板不落库，媒体库里就不会堆 0 段的空剪辑
        const created = await send('/api/clips', {
          title: titleInput.value.trim(),
          segments: [{ itemId, start: markA, end: markB }],
        });
        clipId = created.clip.id;
        store.set('clipDraft', clipId);
        res = /** @type {ClipDetail} */ (created);
      }
      detail = res;
      markA = null;
      markB = null;
      render();
      opts.toast(`已加入第 ${detail.segments.length} 段`);
    } catch (err) {
      opts.toast(err instanceof Error ? err.message : String(err));
    } finally {
      busy = false;
      renderMarks();
    }
  }

  /** @param {ClipSegmentView[]} segments */
  async function mutate(segments) {
    if (!clipId || busy) return;
    busy = true;
    try {
      const res = await send(`/api/clip/${clipId}`, {
        segments: segments.map((s) => ({ itemId: s.itemId, start: s.start, end: s.end })),
      });
      detail = /** @type {ClipDetail} */ (res);
      render();
    } catch (err) {
      opts.toast(err instanceof Error ? err.message : String(err));
    } finally {
      busy = false;
    }
  }

  function renderMarks() {
    const a = markA == null ? '—' : fmtTime(markA);
    const b = markB == null ? '—' : fmtTime(markB);
    aBtn.classList.toggle('is-set', markA != null);
    bBtn.classList.toggle('is-set', markB != null);
    const span = markA != null && markB != null ? markB - markA : 0;
    rangeEl.textContent = markA != null && markB != null
      ? `${a} → ${b} · ${fmtTime(span)}`
      : markA != null
        ? `起点 ${a}，再标终点`
        : '播到想要的位置，按「设入点」或键盘 [';
    addBtn.disabled = !(markA != null && markB != null) || busy;
  }

  function render() {
    if (detail) titleInput.value = detail.clip.title;
    playLink.href = detail ? `/watch/${detail.clip.id}` : '#';
    const count = detail?.segments.length ?? 0;
    playLink.classList.toggle('is-disabled', count === 0);
    playLink.setAttribute('aria-disabled', String(count === 0));
    delBtn.disabled = !clipId;
    if (detail?.pending) {
      totalEl.textContent = detail.pending.message;
    } else if (detail && count) {
      totalEl.textContent = `${count} 段 · ${fmtTime(detail.duration)}${detail.mode === 'encode' ? ' · 统一参数' : ''}`;
    } else {
      totalEl.textContent = '还没有片段';
    }
    totalEl.title = detail?.error ?? '';
    schedulePoll();

    if (!detail || !count) {
      listEl.innerHTML = '<li class="clip-empty">在当前视频里标出起点和终点，就能攒成一条新片。</li>';
    } else {
      listEl.innerHTML = detail.segments
        .map((s, i) => {
          const snapped = Math.abs(s.actualStart - s.start) > 0.15;
          const hint = snapped ? ` title="已对齐到关键帧 ${fmtTime(s.actualStart)}"` : '';
          return `<li class="clip-item"${hint}>
  <span class="clip-idx">${i + 1}</span>
  <span class="clip-meta">
    <b>${esc(s.title)}</b>
    <span>${fmtTime(s.actualStart)} → ${fmtTime(s.actualEnd)} · ${fmtTime(s.actualDuration)}${snapped ? ' · 已对齐' : ''}</span>
  </span>
  <span class="clip-acts">
    <button type="button" data-act="up" data-index="${i}" title="上移" ${i === 0 ? 'disabled' : ''}>↑</button>
    <button type="button" data-act="down" data-index="${i}" title="下移" ${i === count - 1 ? 'disabled' : ''}>↓</button>
    <button type="button" data-act="del" data-index="${i}" title="移除">×</button>
  </span>
</li>`;
        })
        .join('');
    }
    renderMarks();
  }

  /** 重编码进行中时，面板自己轮询进度 */
  function schedulePoll() {
    if (pollTimer) window.clearTimeout(pollTimer);
    if (!visible || !detail?.pending) return;
    pollTimer = window.setTimeout(async () => {
      if (!clipId) return;
      try {
        detail = /** @type {ClipDetail} */ (await getJSON(`/api/clip/${clipId}`));
        render();
      } catch {
        /* 下次再试 */
      }
    }, 2500);
  }

  return {
    toggle,
    /** @param {'a'|'b'} which */
    mark,
    /** Enter：把当前 A→B 加进剪辑；没标全就什么都不做 */
    add: addSegment,
    /** @returns {boolean} */
    get visible() {
      return visible;
    },
    /** 换视频时把未提交的标记清掉（片段已经存服务端了，不会丢） */
    resetMarks() {
      markA = null;
      markB = null;
      renderMarks();
    },
  };
}
