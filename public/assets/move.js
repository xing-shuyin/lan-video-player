// 「移动到…」弹层：挑目录 → 发起移动 → 轮询进度。
// 跨盘移动实际是「复制 → 校验 → 删原文件」，动辄十几分钟，进度必须看得见；
// 关掉弹层不会中断服务端任务（状态在 /api/item/move，重启页面也能接着看）。
import { esc, fmtSize, getJSON, postJSON, store } from './common.js';

/** @type {Record<string, string>} */
const PHASE_TEXT = {
  move: '正在移动文件…',
  copy: '正在复制…',
  remap: '正在迁移剪辑与进度…',
  rescan: '正在重建媒体库…',
  done: '完成',
};

const MOVE_CWD_KEY = 'lanplay:movecwd';

/**
 * @typedef {object} MoveJob
 * @property {string} itemId
 * @property {string} title
 * @property {string} phase
 * @property {number} done
 * @property {number} total
 * @property {string|null} error
 * @property {string|null} newId
 * @property {string|null} newPath
 */

/**
 * 打开目录选择器并执行移动。
 * @param {{ item: { id: string, title: string, source?: string }, onDone?: (job: MoveJob) => void }} opts
 */
export async function openMoveDialog({ item, onDone }) {
  const sheet = document.createElement('dialog');
  sheet.className = 'sheet sheet--move';
  sheet.innerHTML = `
    <form class="sheet-form sheet-form--move" method="dialog">
      <h3>移动到…</h3>
      <p class="sheet-note" id="moveNote">同盘是瞬间改名；跨盘是「复制 → 校验 → 删原文件」，中途失败原文件不动。</p>
      <div class="fs-drives" id="moveDrives"></div>
      <div class="fs-path">
        <button class="btn btn--ghost" type="button" id="moveUp" title="上一级">↑</button>
        <div class="crumbs" id="moveCrumbs"></div>
      </div>
      <div class="fs-list" id="moveList"></div>
      <div class="move-progress" id="moveProgress" hidden>
        <div class="move-bar"><i id="moveBarFill"></i></div>
        <span id="moveProgressText"></span>
      </div>
      <div class="sheet-actions">
        <button class="btn" type="button" id="moveCancel">取消</button>
        <button class="btn btn--primary" type="button" id="moveHere" disabled>移到这里</button>
      </div>
    </form>`;
  document.body.appendChild(sheet);

  const pick = (/** @type {string} */ id) => /** @type {HTMLElement} */ (sheet.querySelector(`#${id}`));
  const list = pick('moveList');
  const crumbs = pick('moveCrumbs');
  const drives = pick('moveDrives');
  const note = pick('moveNote');
  const upBtn = /** @type {HTMLButtonElement} */ (pick('moveUp'));
  const hereBtn = /** @type {HTMLButtonElement} */ (pick('moveHere'));
  const cancelBtn = /** @type {HTMLButtonElement} */ (pick('moveCancel'));
  const barFill = pick('moveBarFill');
  const progressText = pick('moveProgressText');
  const progress = pick('moveProgress');

  /** @type {string} */
  let cwd = '';
  /** @type {string|null} */
  let parent = null;
  /** @type {number} */
  let polling = 0;
  let busy = false;

  const close = () => {
    if (polling) window.clearInterval(polling);
    polling = 0;
    if (sheet.open) sheet.close();
    sheet.remove();
  };

  /** @param {string} target */
  async function nav(target) {
    try {
      const data = await getJSON(`/api/fs/list?path=${encodeURIComponent(target)}`);
      cwd = data.path;
      parent = data.parent ?? null;
      upBtn.disabled = !parent;
      /** @type {Array<{path: string, name: string}>} */
      const dirs = data.dirs ?? [];
      crumbs.innerHTML = crumbHtml(cwd);
      list.innerHTML = dirs
        .map((d) => `<button class="fs-row fs-row--dir" type="button" data-dir="${esc(d.path)}"><span class="name">${esc(d.name)}</span>›</button>`)
        .join('') || '<p class="sheet-note" style="padding:8px">这个目录里没有子目录</p>';
      if (!busy) note.textContent = `移到：${cwd}`;
    } catch (err) {
      list.innerHTML = `<p class="sheet-note" style="padding:8px">打不开这个目录：${esc(err instanceof Error ? err.message : String(err))}</p>`;
    }
    hereBtn.disabled = busy || !cwd;
  }

  drives.addEventListener('click', (ev) => {
    const btn = /** @type {HTMLElement} */ (ev.target).closest('[data-drive]');
    if (btn) void nav(btn.getAttribute('data-drive') ?? '');
  });
  crumbs.addEventListener('click', (ev) => {
    const btn = /** @type {HTMLElement} */ (ev.target).closest('[data-path]');
    if (btn) void nav(btn.getAttribute('data-path') ?? '');
  });
  list.addEventListener('click', (ev) => {
    const btn = /** @type {HTMLElement} */ (ev.target).closest('[data-dir]');
    if (btn) void nav(btn.getAttribute('data-dir') ?? '');
  });
  upBtn.addEventListener('click', () => { if (parent) void nav(parent); });
  cancelBtn.addEventListener('click', close);
  sheet.addEventListener('cancel', (ev) => { ev.preventDefault(); close(); });

  hereBtn.addEventListener('click', () => {
    void (async () => {
      if (!cwd) return;
      busy = true;
      hereBtn.disabled = true;
      cancelBtn.textContent = '后台继续';
      progress.hidden = false;
      try {
        store.set(MOVE_CWD_KEY, cwd);
        const res = await postJSON(`/api/item/${item.id}/move`, { dir: cwd });
        render(res.job);
        polling = window.setInterval(() => void poll(), 700);
      } catch (err) {
        busy = false;
        hereBtn.disabled = false;
        cancelBtn.textContent = '取消';
        progressText.textContent = '';
        progress.hidden = true;
        note.textContent = `移动失败：${err instanceof Error ? err.message : String(err)}（一个文件都没动）`;
      }
    })();
  });

  async function poll() {
    /** @type {{job: MoveJob|null}} */
    const data = await getJSON('/api/item/move').catch(() => ({ job: null }));
    if (!data.job || data.job.itemId !== item.id) return;
    render(data.job);
  }

  /** @param {MoveJob} job */
  function render(job) {
    if (job.phase === 'copy' && job.total > 0) {
      barFill.style.width = `${Math.min(99, Math.round((job.done / job.total) * 100))}%`;
      progressText.textContent = `正在复制 ${fmtSize(job.done)} / ${fmtSize(job.total)}`;
    } else {
      barFill.style.width = job.phase === 'move' ? '10%' : job.phase === 'remap' ? '95%' : job.phase === 'rescan' ? '98%' : '100%';
      progressText.textContent = PHASE_TEXT[job.phase] ?? job.phase;
    }
    if (job.phase === 'done') {
      if (polling) window.clearInterval(polling);
      polling = 0;
      barFill.style.width = '100%';
      progressText.textContent = '完成';
      window.setTimeout(() => {
        close();
        onDone?.(job);
      }, 350);
    } else if (job.phase === 'error') {
      if (polling) window.clearInterval(polling);
      polling = 0;
      busy = false;
      hereBtn.disabled = false;
      cancelBtn.textContent = '关闭';
      progressText.textContent = `移动失败：${job.error ?? '未知原因'}（原文件和剪辑都还在原处）`;
    }
  }

  try {
    const data = await getJSON('/api/fs/drives');
    /** @type {Array<{path: string, name: string}>} */
    const list0 = data.drives ?? [];
    drives.innerHTML = list0.map((d) => `<button class="chip" type="button" data-drive="${esc(d.path)}">${esc(d.name)}</button>`).join('');
    const saved = String(store.get(MOVE_CWD_KEY, '') ?? '');
    const start = saved || list0.find((d) => d.path !== 'C:\\')?.path || list0[0]?.path || '';
    if (start) await nav(start);
  } catch {
    drives.innerHTML = '';
  }

  sheet.showModal();
}

/**
 * 把路径拆成面包屑按钮
 * @param {string} dir
 */
function crumbHtml(dir) {
  const parts = dir.split(/[\\/]+/).filter(Boolean);
  /** @type {Array<{label: string, path: string}>} */
  const out = [];
  const drive = parts[0] ?? '';
  if (/^[A-Za-z]:$/.test(drive)) {
    parts.shift();
    out.push({ label: `${drive}\\`, path: `${drive}\\` });
  } else {
    out.push({ label: '/', path: '/' });
  }
  let acc = out[0].path;
  for (const part of parts) {
    acc = acc.endsWith('\\') || acc.endsWith('/') ? `${acc}${part}` : `${acc}\\${part}`;
    out.push({ label: part, path: acc });
  }
  return out
    .map((p, i) => `${i ? '<span class="crumb-sep">›</span>' : ''}<button class="crumb" type="button" data-path="${esc(p.path)}">${esc(p.label)}</button>`)
    .join('');
}
