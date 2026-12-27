// 时间点标签面板：在当前播放位置打标签，列出本条视频的所有标记，点时间跳过去。
//
// 标签是全局字典，标记挂在 (itemId, time) 上；面板只跟服务端 /api/marks 说话。
import { esc, fmtTime, icon, requestJSON } from './common.js';

/**
 * @typedef {object} Tag
 * @property {string} id
 * @property {string} name
 * @property {string} color
 * @property {string} createdAt
 *
 * @typedef {object} Mark
 * @property {string} id
 * @property {string} itemId
 * @property {string} tagId
 * @property {number} time
 * @property {string} note
 * @property {string} createdAt
 *
 * @typedef {object} TagsSnapshot
 * @property {Tag[]} tags
 * @property {Mark[]} marks
 * @property {Record<string, number>} counts
 */

/** @param {string} id */
const $ = (id) => /** @type {HTMLElement} */ (document.getElementById(id));

/**
 * @param {string} url
 * @param {unknown} [body]
 * @param {string} [method]
 */
function send(url, body, method = 'POST') {
  const init =
    body === undefined
      ? { method }
      : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
  return requestJSON(url, init);
}

/**
 * @param {object} opts
 * @param {() => number} opts.getTime 当前播放位置（秒）
 * @param {() => string} opts.itemId 当前视频 ID
 * @param {(time: number) => void} opts.seek 跳到某个时间点
 * @param {(message: string) => void} opts.toast
 * @param {(opts: {title: string, note?: string, value?: string|null, okText?: string, danger?: boolean}) => Promise<string|null>} opts.ask
 */
export function createTagPanel(opts) {
  const panel = $('tagPanel');
  const btn = $('tagBtn');
  const atEl = $('tagAt');
  const form = /** @type {HTMLFormElement} */ ($('tagForm'));
  const nameInput = /** @type {HTMLInputElement} */ ($('tagName'));
  const noteInput = /** @type {HTMLInputElement} */ ($('tagNote'));
  const chipsEl = $('tagChips');
  const listEl = $('tagList');
  const totalEl = $('tagTotal');
  const namesEl = $('tagNames');
  const closeBtn = $('tagClose');

  /** @type {Tag[]} */
  let tags = [];
  /** @type {Mark[]} */
  let marks = [];
  let loadedFor = '';
  let visible = false;
  let busy = false;
  /** @type {number|undefined} */
  let tickTimer;

  const tagOf = (/** @type {string} */ tagId) => tags.find((t) => t.id === tagId);

  function startTick() {
    stopTick();
    const paint = () => {
      atEl.textContent = fmtTime(opts.getTime());
    };
    paint();
    tickTimer = window.setInterval(paint, 250);
  }

  function stopTick() {
    if (tickTimer !== undefined) window.clearInterval(tickTimer);
    tickTimer = undefined;
  }

  function render() {
    // 已有标签：点一下就在当前时间打上这个标签
    chipsEl.innerHTML = tags.length
      ? tags
          .map(
            (tag) => `<button class="tag-chip" type="button" data-tag="${esc(tag.id)}" title="在当前时间打「${esc(tag.name)}」">
              <span class="tag-dot" style="background:${esc(tag.color)}"></span>${esc(tag.name)}
            </button>`,
          )
          .join('')
      : '<span class="tag-hint">还没有标签，在下面输入名字就能新建</span>';

    namesEl.innerHTML = tags.map((tag) => `<option value="${esc(tag.name)}"></option>`).join('');

    if (!marks.length) {
      listEl.innerHTML = '<li class="tag-empty">这条视频还没有标记</li>';
    } else {
      listEl.innerHTML = marks
        .map((mark) => {
          const tag = tagOf(mark.tagId);
          const color = tag?.color ?? '#64748b';
          return `<li class="tag-item" data-id="${esc(mark.id)}">
            <button class="tag-time tnum" type="button" data-seek="${mark.time}" title="跳到 ${fmtTime(mark.time)}">${fmtTime(mark.time)}</button>
            <span class="tag-dot" style="background:${esc(color)}"></span>
            <span class="tag-body">
              <b class="tag-name">${esc(tag?.name ?? '未命名')}</b>
              ${mark.note ? `<span class="tag-note-text">${esc(mark.note)}</span>` : ''}
            </span>
            <button class="tag-act" type="button" data-edit="${esc(mark.id)}" title="编辑备注" aria-label="编辑备注">${icon('pencil', 'icon--sm')}</button>
            <button class="tag-act tag-act--del" type="button" data-del="${esc(mark.id)}" title="删除标记" aria-label="删除标记">${icon('trash', 'icon--sm')}</button>
          </li>`;
        })
        .join('');
    }

    totalEl.textContent = marks.length ? `${marks.length} 个标记` : '还没有标记';
  }

  async function refresh() {
    const id = opts.itemId();
    if (!id) {
      tags = [];
      marks = [];
      loadedFor = '';
      render();
      return;
    }
    try {
      const data = await send(`/api/item/${encodeURIComponent(id)}/marks`, undefined, 'GET');
      if (opts.itemId() !== id) return;
      tags = Array.isArray(data.tags) ? data.tags : [];
      marks = Array.isArray(data.marks) ? data.marks : [];
      loadedFor = id;
      render();
    } catch (err) {
      opts.toast(err instanceof Error ? err.message : '标签加载失败');
    }
  }

  /** @param {TagsSnapshot & { mark?: Mark, tag?: Tag }} data */
  function applySnapshot(data) {
    const id = opts.itemId();
    if (Array.isArray(data.tags)) tags = data.tags;
    if (Array.isArray(data.marks)) marks = data.marks.filter((m) => m.itemId === id);
    render();
  }

  /** @param {{ tagId?: string, name?: string, note?: string }} payload */
  async function addMark(payload) {
    if (busy) return;
    const id = opts.itemId();
    if (!id) {
      opts.toast('还没有打开视频');
      return;
    }
    busy = true;
    try {
      const time = Math.max(0, opts.getTime());
      const data = await send('/api/marks', { itemId: id, time, ...payload });
      applySnapshot(data);
      const tagName = data?.tag?.name ?? payload.name ?? '';
      opts.toast(`已在 ${fmtTime(time)} 打上「${tagName}」`);
      noteInput.value = '';
      nameInput.value = tagName;
    } catch (err) {
      opts.toast(err instanceof Error ? err.message : '打标签失败');
    } finally {
      busy = false;
    }
  }

  function open() {
    visible = true;
    panel.hidden = false;
    btn.classList.add('is-on');
    startTick();
    void refresh();
    nameInput.focus();
  }

  function close() {
    visible = false;
    panel.hidden = true;
    btn.classList.remove('is-on');
    stopTick();
  }

  function toggle() {
    if (visible) close();
    else open();
  }

  btn.addEventListener('click', toggle);
  closeBtn.addEventListener('click', close);

  form.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      close();
    }
  });

  form.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const name = nameInput.value.trim();
    if (!name) {
      nameInput.focus();
      return;
    }
    void addMark({ name, note: noteInput.value.trim() });
  });

  chipsEl.addEventListener('click', (ev) => {
    const target = ev.target;
    if (!(target instanceof Element)) return;
    const chip = target.closest('[data-tag]');
    if (!(chip instanceof HTMLElement)) return;
    void addMark({ tagId: chip.dataset.tag ?? '', note: noteInput.value.trim() });
  });

  listEl.addEventListener('click', (ev) => {
    const target = ev.target;
    if (!(target instanceof Element)) return;

    const seekEl = target.closest('[data-seek]');
    if (seekEl instanceof HTMLElement) {
      opts.seek(Number(seekEl.dataset.seek));
      return;
    }

    const editEl = target.closest('[data-edit]');
    if (editEl instanceof HTMLElement) {
      const mark = marks.find((m) => m.id === editEl.dataset.edit);
      if (!mark) return;
      void opts
        .ask({ title: '编辑备注', note: `${fmtTime(mark.time)} · ${tagOf(mark.tagId)?.name ?? ''}`, value: mark.note, okText: '保存' })
        .then(async (value) => {
          if (value === null) return;
          try {
            const data = await send(`/api/marks/${encodeURIComponent(mark.id)}`, { note: value.trim() }, 'PATCH');
            applySnapshot(data);
          } catch (err) {
            opts.toast(err instanceof Error ? err.message : '保存失败');
          }
        });
      return;
    }

    const delEl = target.closest('[data-del]');
    if (delEl instanceof HTMLElement) {
      const id = delEl.dataset.del ?? '';
      void (async () => {
        try {
          const data = await send(`/api/marks/${encodeURIComponent(id)}`, undefined, 'DELETE');
          applySnapshot(data);
          opts.toast('已删除标记');
        } catch (err) {
          opts.toast(err instanceof Error ? err.message : '删除失败');
        }
      })();
    }
  });

  return {
    get visible() {
      return visible;
    },
    toggle,
    open,
    close,
    /** 切到另一条视频时调用：清空旧标记，面板开着就重新拉 */
    resetForItem() {
      if (loadedFor && loadedFor !== opts.itemId()) {
        marks = [];
        loadedFor = '';
        render();
      }
      if (visible) void refresh();
    },
    /** 键盘快捷键：打开面板并把焦点放到标签输入框 */
    mark() {
      if (!visible) open();
      nameInput.focus();
      nameInput.select();
    },
    refresh,
  };
}
