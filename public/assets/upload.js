// 浏览器上传：裸 PUT + XHR 进度（标准库没有 multipart 解析器，单文件一个请求更稳）
import { esc } from './common.js';

/**
 * @typedef {object} UploadItem
 * @property {number} id
 * @property {File} file
 * @property {'等待'|'上传中'|'完成'|'失败'} status
 * @property {number} pct
 * @property {string} error
 */

/**
 * @param {object} opts
 * @param {HTMLElement} opts.panel 进度面板容器
 * @param {() => string} opts.root 目标媒体库名称（'vault' 表示保险箱）
 * @param {() => void} [opts.onDone] 全部结束后回调
 * @param {(message: string, ok?: boolean) => void} [opts.notify]
 */
export function createUploader(opts) {
  const input = document.createElement('input');
  input.type = 'file';
  input.multiple = true;
  input.accept = 'video/*,.mkv,.avi,.rmvb,.wmv,.ts,.m2ts,.mov,.flv';
  input.hidden = true;
  document.body.append(input);

  /** @type {UploadItem[]} */
  let items = [];
  let active = 0;
  let seq = 0;

  function render() {
    if (!items.length) {
      opts.panel.hidden = true;
      opts.panel.innerHTML = '';
      return;
    }
    opts.panel.hidden = false;
    const done = items.filter((i) => i.status === '完成').length;
    opts.panel.innerHTML = `<div class="up-head">
      <b>上传 ${done}/${items.length}</b>
      <button class="up-x" type="button" data-up-close>清空</button>
    </div>
    ${items
      .map(
        (item) => `<div class="up-row">
          <span class="up-name" title="${esc(item.file.name)}">${esc(item.file.name)}</span>
          <span class="up-pct">${item.status === '失败' ? esc(item.error) : item.status === '等待' ? '等待' : `${Math.round(item.pct)}%`}</span>
          <div class="up-bar"><i style="width:${Math.max(0, Math.min(100, item.pct)).toFixed(1)}%"></i></div>
        </div>`,
      )
      .join('')}`;
    opts.panel.querySelector('[data-up-close]')?.addEventListener('click', () => {
      items = items.filter((i) => i.status === '上传中');
      render();
    });
  }

  /** @param {UploadItem} item @returns {Promise<void>} */
  function uploadOne(item) {
    return new Promise((resolve, reject) => {
      const root = opts.root();
      if (!root) {
        reject(new Error('没有可用的媒体库'));
        return;
      }
      const xhr = new XMLHttpRequest();
      xhr.open('PUT', `/api/upload?root=${encodeURIComponent(root)}&name=${encodeURIComponent(item.file.name)}`);
      xhr.upload.onprogress = (ev) => {
        if (!ev.lengthComputable) return;
        item.pct = (ev.loaded / ev.total) * 100;
        render();
      };
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          item.pct = 100;
          resolve();
          return;
        }
        if (xhr.status === 401) window.dispatchEvent(new CustomEvent('auth:required'));
        /** @type {any} */
        let data = null;
        try {
          data = JSON.parse(xhr.responseText);
        } catch {
          /* 非 JSON 错误 */
        }
        reject(new Error(data?.error || `HTTP ${xhr.status}`));
      };
      xhr.onerror = () => reject(new Error('网络中断'));
      xhr.send(item.file);
    });
  }

  async function pump() {
    while (active < 2) {
      const next = items.find((i) => i.status === '等待');
      if (!next) break;
      active++;
      next.status = '上传中';
      render();
      try {
        await uploadOne(next);
        next.status = '完成';
      } catch (err) {
        next.status = '失败';
        next.error = err instanceof Error ? err.message : String(err);
        opts.notify?.(`上传失败：${next.error}`, false);
      } finally {
        active--;
        render();
      }
    }
    if (active === 0 && !items.some((i) => i.status === '等待' || i.status === '上传中')) {
      const failed = items.filter((i) => i.status === '失败').length;
      opts.onDone?.();
      if (!failed) {
        opts.notify?.(`上传完成：${items.length} 个文件`);
        // 成功的条目自动淡出，失败的留着重试/查看
        window.setTimeout(() => {
          items = items.filter((i) => i.status === '失败');
          render();
        }, 4000);
      }
    }
  }

  /** @param {FileList|File[]} files */
  function addFiles(files) {
    const list = Array.from(files).filter((f) => f.size > 0);
    if (!list.length) return;
    for (const file of list) {
      items.push({ id: ++seq, file, status: '等待', pct: 0, error: '' });
    }
    render();
    void pump();
  }

  input.addEventListener('change', () => {
    if (input.files?.length) addFiles(input.files);
    input.value = '';
  });

  return {
    addFiles,
    /** @param {HTMLElement} trigger */
    bind(trigger) {
      trigger.addEventListener('click', () => input.click());
    },
  };
}

/**
 * 整页拖拽上传
 * @param {{ addFiles: (files: FileList|File[]) => void }} uploader
 */
export function enableDropZone(uploader) {
  let depth = 0;

  /** @param {DragEvent} ev */
  const hasFiles = (ev) => Array.from(ev.dataTransfer?.types ?? []).includes('Files');
  const clear = () => {
    depth = 0;
    document.body.classList.remove('is-dropping');
  };

  window.addEventListener('dragenter', (ev) => {
    if (!hasFiles(ev)) return;
    ev.preventDefault();
    depth++;
    document.body.classList.add('is-dropping');
  });
  window.addEventListener('dragover', (ev) => {
    if (!hasFiles(ev)) return;
    ev.preventDefault();
  });
  window.addEventListener('dragleave', (ev) => {
    if (!hasFiles(ev)) return;
    depth = Math.max(0, depth - 1);
    if (!depth) clear();
  });
  window.addEventListener('drop', (ev) => {
    if (!hasFiles(ev)) return;
    ev.preventDefault();
    clear();
    const files = ev.dataTransfer?.files;
    if (files?.length) uploader.addFiles(files);
  });
}
