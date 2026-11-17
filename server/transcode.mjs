// 转码兜底：把浏览器解不了的视频实时转成 HLS(fMP4)，边转边播
//
// 三种模式（按"能用更少 CPU 就绝不多花"的原则自动选择）：
//   remux  容器不合适但编码都支持 → -c copy，几乎零 CPU
//   audio  画面能播、音频不能播   → 只重编音频（AAC）
//   video  画面编码不支持         → 重编视频（优先硬件编码器）
//
// 转完整片的结果会交给 renditions 缓存成普通 MP4（见 rendition.mjs）：
// 同一部片、同一画质再看时直接播缓存，连 ffmpeg 都不用起。
import path from 'node:path';
import fsp from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';

/** @typedef {import('./rendition.mjs').Renditions} Renditions */

/** 分片时长（秒）。越短起播越快，但请求更多 */
const SEGMENT_SECONDS = 4;
/** 同时允许几个转码会话（一家人同时看够用） */
const MAX_SESSIONS = 3;
/** 无请求多久后回收（毫秒）。暂停超过这个时间再播会重开会话 */
const IDLE_TIMEOUT = 180_000;
/** 转完后保留多久（毫秒），便于浏览器补请求 */
const FINISHED_TTL = 5 * 60_000;

/** 画质档位（height=0 表示不缩放） */
export const QUALITIES = /** @type {Record<string, {height: number, crf: number, label: string}>} */ ({
  auto: { height: 0, crf: 20, label: '原画' },
  '1080': { height: 1080, crf: 21, label: '1080P' },
  '720': { height: 720, crf: 22, label: '720P' },
  '480': { height: 480, crf: 24, label: '480P' },
});

/** 能直接放进 HLS/fMP4 的编码 */
const COPY_VIDEO = new Set(['h264']);
const COPY_AUDIO = new Set(['aac']);

/**
 * 能用更少 CPU 就绝不多花：根据编码信息决定播放方式
 * @param {{vcodec: string, acodec: string}} item
 * @returns {'remux'|'audio'|'video'}
 */
export function chooseMode(item) {
  const v = (item.vcodec ?? '').toLowerCase();
  const a = (item.acodec ?? '').toLowerCase();
  const vOk = COPY_VIDEO.has(v);
  const aOk = COPY_AUDIO.has(a);
  if (vOk && aOk) return 'remux';
  if (vOk) return 'audio';
  return 'video';
}

/**
 * 把请求参数收敛成"同一份编码成果"的标志：同一画质、同一音轨才复用。
 * 实时会话与整片缓存必须用同一套规则，否则两边算出来的键对不上，缓存永远不命中。
 * @param {{ vcodec: string, acodec: string }} item
 * @param {{ quality?: string, mode?: string, audio?: number }} [params]
 * @returns {{ mode: 'remux'|'audio'|'video', quality: string, audio: number }}
 */
export function normalizeParams(item, params = {}) {
  const quality = typeof params.quality === 'string' && Object.hasOwn(QUALITIES, params.quality) ? params.quality : 'auto';
  const audio = Number.isInteger(params.audio) && /** @type {number} */ (params.audio) >= 0 ? /** @type {number} */ (params.audio) : 0;
  // 用户明确选了分辨率就必须重编码（copy 没办法缩放）；没选才按最优策略走
  const fallback = quality === 'auto' ? chooseMode(item) : 'video';
  const mode = /** @type {'remux'|'audio'|'video'} */ (
    params.mode && ['remux', 'audio', 'video'].includes(params.mode) ? params.mode : fallback
  );
  return { mode, quality, audio };
}

/**
 * @typedef {{ crf: number, fps: number, segment: number }} EncCtx
 * @typedef {object} EncoderSpec
 * @property {string} name
 * @property {boolean} hw
 * @property {(ctx: EncCtx) => string[]} args
 */

/** 优先硬件编码器：速度更快、CPU 占用更低 */
const CANDIDATES = /** @type {EncoderSpec[]} */ ([
  {
    name: 'h264_nvenc',
    hw: true,
    // NVENC 默认忽略 force_key_frames，必须加 -forced-idr 1 才会真的插入 IDR
    args: (c) => [
      '-c:v', 'h264_nvenc', '-preset', 'p4', '-tune', 'hq', '-rc', 'vbr',
      '-cq', String(c.crf + 3), '-b:v', '0', '-forced-idr', '1', '-pix_fmt', 'yuv420p',
    ],
  },
  {
    name: 'h264_amf',
    hw: true,
    // AMF 既不认 force_key_frames 也不认 forced-idr，只能用固定 GOP 帧数
    args: (c) => [
      '-c:v', 'h264_amf', '-quality', 'balanced', '-rc', 'cqp',
      '-qp_i', String(c.crf + 2), '-qp_p', String(c.crf + 4),
      '-g', String(Math.max(1, Math.round((c.fps || 25) * c.segment))), '-pix_fmt', 'yuv420p',
    ],
  },
  {
    name: 'libx264',
    hw: false,
    args: (c) => ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(c.crf), '-pix_fmt', 'yuv420p'],
  },
]);

/**
 * @typedef {object} Session
 * @property {string} sid
 * @property {string} itemId
 * @property {string} input
 * @property {string} dir
 * @property {number} start
 * @property {string} quality
 * @property {'remux'|'audio'|'video'} mode
 * @property {number} audio 选中的音轨序号
 * @property {import('node:child_process').ChildProcess} proc
 * @property {number} createdAt
 * @property {number} lastAccess
 * @property {number} encoded 已转出的秒数（源时间轴）
 * @property {boolean} done
 * @property {string|null} error
 * @property {string} encoder
 * @property {number} width
 * @property {number} height
 * @property {import('./library.mjs').MediaItem} item 会话对应的条目（结束后据此落地缓存）
 */

export class Transcoder {
  /** @type {string} */
  #cacheDir;
  /** @type {Map<string, Session>} */
  #sessions = new Map();
  /** @type {EncoderSpec|null} */
  #encoder = null;
  /** @type {EncoderSpec[]} */
  #usable = [];
  /** @type {NodeJS.Timeout|null} */
  #gcTimer = null;
  /** @type {Renditions|null} */
  #renditions = null;

  /** 是否可用（ffmpeg 存在且至少一个编码器可用） */
  available = false;
  /** 探测结论说明，用于日志 */
  note = '未初始化';

  /**
   * @param {string} cacheDir
   * @param {{ renditions?: Renditions }} [opts]
   */
  constructor(cacheDir, opts = {}) {
    this.#cacheDir = path.join(cacheDir, 'hls');
    this.#renditions = opts.renditions ?? null;
  }

  /**
   * 探测可用的 H.264 编码器（真实跑一帧验证参数可用）
   * @returns {Promise<void>}
   */
  async init() {
    await fsp.mkdir(this.#cacheDir, { recursive: true });
    await this.#cleanSessions();

    // 并行自检，避免启动时串行等三个 ffmpeg
    const results = await Promise.all(
      CANDIDATES.map(async (spec) => ({ spec, ok: await probeEncoder(spec) })),
    );
    this.#usable = results.filter((r) => r.ok).map((r) => r.spec);
    this.#encoder = this.#usable[0] ?? null;
    this.available = Boolean(this.#encoder);
    this.note = this.#usable.length
      ? `可用编码器：${this.#usable.map((e) => `${e.name}${e.hw ? '(硬件)' : ''}`).join(' > ')}`
      : '没有可用的 H.264 编码器，转码兜底不可用';

    this.#gcTimer = setInterval(() => this.gc(), 30_000);
    this.#gcTimer.unref?.();
  }

  /**
   * 上次进程留下的会话目录已经没人认领了（会话只活在内存里），启动时直接清掉。
   * 不清的话，每看一次片就多一份没人删的分片，攒到几十 GB 也没人发现。
   * 只删「最近没被写过」的：万一同一台机器上还开着另一个实例，它的活会话不会被误删。
   */
  async #cleanSessions() {
    /** @type {import('node:fs').Dirent[]} */
    let entries = [];
    try {
      entries = await fsp.readdir(this.#cacheDir, { withFileTypes: true });
    } catch {
      return;
    }
    const cutoff = Date.now() - 10 * 60_000;
    let removed = 0;
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const target = path.join(this.#cacheDir, entry.name);
      const stat = await fsp.stat(target).catch(() => null);
      if (!stat || stat.mtimeMs > cutoff) continue;
      await fsp.rm(target, { recursive: true, force: true }).catch(() => {});
      removed++;
    }
    if (removed) console.log(`[transcode] 清理了 ${removed} 个上次运行留下的会话目录`);
  }

  /** 供前端展示的能力信息 */
  /**
   * 给"统一参数重编码"用的编码器参数（剪辑的兜底路线）
   * @param {{ crf?: number, fps?: number, segment?: number }} [ctx]
   * @returns {{ encoder: string, hardware: boolean, args: string[] }|null}
   */
  encodeArgs(ctx = {}) {
    if (!this.#encoder) return null;
    return {
      encoder: this.#encoder.name,
      hardware: this.#encoder.hw,
      args: this.#encoder.args({ crf: ctx.crf ?? 21, fps: ctx.fps ?? 25, segment: ctx.segment ?? 4 }),
    };
  }

  capabilities() {
    return {
      available: this.available,
      encoder: this.#encoder?.name ?? null,
      hardware: this.#encoder?.hw ?? false,
      qualities: Object.entries(QUALITIES).map(([value, q]) => ({ value, label: q.label })),
      // 缓存目录与占用：前端在画质菜单里显示「已缓存」靠它们
      cache: this.#renditions?.stats() ?? null,
    };
  }

  /**
   * 后台把整片转成缓存 MP4；和实时会话用同一个编码器、同一套取舍
   * @param {import('./library.mjs').MediaItem} item
   * @param {{ quality?: string, mode?: string, audio?: number }} [params]
   */
  encodeRendition(item, params = {}) {
    if (!this.available || !this.#encoder) throw new Error(this.note);
    if (!this.#renditions) throw new Error('缓存目录不可用');
    return this.#renditions.encode(item, params, this.#encoder);
  }

  /**
   * 根据编码信息决定最省 CPU 的播放方式
   * @param {{vcodec: string, acodec: string}} item
   * @returns {'remux'|'audio'|'video'}
   */
  /**
   * 开启一个转码会话；已经有现成缓存就直接给出缓存文件，不起 ffmpeg
   * @param {import('./library.mjs').MediaItem} item
   * @param {{start?: number, quality?: string, mode?: string, audio?: number}} [opts]
   */
  async start(item, opts = {}) {
    if (!this.available || !this.#encoder) throw new Error('转码不可用：缺少 ffmpeg 或 H.264 编码器');

    const start = Math.max(0, Number(opts.start) || 0);
    const { mode, quality, audio } = normalizeParams(item, opts);

    // 之前完整转过同一部片、同一画质、同一音轨：直接播那个 MP4
    const cached = this.#renditions?.find(item, { mode, quality, audio });
    if (cached) {
      this.#renditions?.touch(cached.key);
      return {
        sid: '',
        cached: true,
        // 缓存是整片，起点由播放器自己 seek；这里固定从 0 开始
        start: 0,
        duration: item.duration || cached.duration,
        file: this.#renditions?.urlFor(cached.key) ?? '',
        mode: cached.mode,
        quality: cached.quality,
        audio: cached.audio,
        size: cached.bytes,
        encoder: cached.encoder,
        hardware: this.#encoder.hw,
        created: cached.createdAt,
      };
    }

    // 会话数超限时先回收最旧的
    while (this.#sessions.size >= MAX_SESSIONS) {
      const oldest = [...this.#sessions.values()].sort((a, b) => a.createdAt - b.createdAt)[0];
      if (!oldest) break;
      this.stop(oldest.sid);
    }

    const sid = randomBytes(6).toString('hex');
    const dir = path.join(this.#cacheDir, sid);
    await fsp.mkdir(dir, { recursive: true });

    const q = QUALITIES[quality];
    const args = buildArgs({
      input: item.absPath,
      dir,
      start,
      mode,
      q,
      encoder: this.#encoder,
      sourceHeight: item.height,
      fps: item.fps ?? 0,
      audio,
    });

    const proc = spawn('ffmpeg', args, {
      windowsHide: true,
      // 关键：ffmpeg 的 -hls_fmp4_init_filename 是相对 cwd 解析的，
      // 必须在会话目录里起进程，init.mp4 才会和分片待在一起
      cwd: dir,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    /** @type {Session} */
    const session = {
      sid,
      itemId: item.id,
      input: item.absPath,
      dir,
      start,
      quality,
      mode,
      audio,
      proc,
      createdAt: Date.now(),
      lastAccess: Date.now(),
      encoded: 0,
      done: false,
      error: null,
      encoder: this.#encoder.name,
      width: item.width,
      height: item.height,
      item,
    };
    this.#sessions.set(sid, session);

    let stderrTail = '';
    proc.stdout?.setEncoding('utf8');
    proc.stdout?.on('data', (chunk) => {
      // -progress 输出 out_time_us=1234567
      for (const line of String(chunk).split('\n')) {
        const m = /^out_time_us=(\d+)/.exec(line.trim());
        if (m) session.encoded = start + Number(m[1]) / 1e6;
      }
    });
    proc.stderr?.setEncoding('utf8');
    proc.stderr?.on('data', (chunk) => {
      stderrTail = (stderrTail + String(chunk)).slice(-2000);
    });

    proc.on('error', (err) => {
      session.error = err.message;
      session.done = true;
    });
    proc.on('close', (code) => {
      session.done = true;
      if (code !== 0 && !session.error) {
        session.error = stderrTail.trim().split('\n').slice(-3).join(' | ') || `ffmpeg 退出码 ${code}`;
        console.warn(`[transcode] ${sid} 失败：${session.error}`);
      } else {
        session.encoded = Math.max(session.encoded, start);
        // 从 0 一路转到了结尾：这份分片就是整片，顺手重封装置成缓存
        void this.#renditions
          ?.promote(item, session)
          .then((meta) => {
            if (meta) console.log(`[rendition] 已缓存 ${item.title}（${meta.quality} ${meta.mode} ${(meta.bytes / 1048576).toFixed(0)}MB）`);
          })
          .catch((err) => console.warn(`[rendition] 落地失败 ${item.title}：${err instanceof Error ? err.message : err}`));
      }
    });

    return {
      sid,
      playlist: `/hls/${sid}/index.m3u8`,
      start,
      duration: null,
      mode,
      quality,
      audio,
      encoder: this.#encoder.name,
      hardware: this.#encoder.hw,
      created: Date.now(),
    };
  }

  /** @param {string} sid */
  get(sid) {
    return this.#sessions.get(sid) ?? null;
  }

  /** @param {string} sid */
  touch(sid) {
    const s = this.#sessions.get(sid);
    if (s) s.lastAccess = Date.now();
    return s;
  }

  /**
   * 允许访问的文件名白名单，顺带挡住路径穿越
   * @param {string} sid
   * @param {string} name
   */
  fileFor(sid, name) {
    const session = this.#sessions.get(sid);
    if (!session) return null;
    if (!/^(index\.m3u8|init\.mp4|seg\d{5}\.m4s)$/.test(name)) return null;
    return path.join(session.dir, name);
  }

  /** @param {string} sid */
  stop(sid) {
    const session = this.#sessions.get(sid);
    if (!session) return false;
    this.#sessions.delete(sid);
    try {
      session.proc.kill('SIGKILL');
    } catch {
      /* 进程已退出 */
    }
    void fsp.rm(session.dir, { recursive: true, force: true }).catch(() => {});
    return true;
  }

  /** 回收空闲 / 过期的会话 */
  gc() {
    const now = Date.now();
    for (const session of [...this.#sessions.values()]) {
      const stale = session.done ? now - session.lastAccess > FINISHED_TTL : now - session.lastAccess > IDLE_TIMEOUT;
      if (stale) this.stop(session.sid);
    }
  }

  /** 进程退出时清理所有 ffmpeg */
  shutdown() {
    if (this.#gcTimer) clearInterval(this.#gcTimer);
    for (const sid of [...this.#sessions.keys()]) this.stop(sid);
  }

  get sessionCount() {
    return this.#sessions.size;
  }
}

/**
 * @param {object} opts
 * @param {string} opts.input
 * @param {string} opts.dir
 * @param {number} opts.start
 * @param {'remux'|'audio'|'video'} opts.mode
 * @param {{height: number, crf: number}} opts.q
 * @param {EncoderSpec} opts.encoder
 * @param {number} opts.sourceHeight
 * @param {number} opts.fps
 * @param {number} [opts.audio] 音轨序号（-map 0:a:N）
 * @returns {string[]}
 */
function buildArgs({ input, dir, start, mode, q, encoder, sourceHeight, fps, audio = 0 }) {
  /** @type {string[]} */
  const args = ['-hide_banner', '-nostdin', '-v', 'error', '-progress', 'pipe:1', '-nostats'];

  // 输入定位用 -ss 放在 -i 之前：利用关键帧索引，几百毫秒就能到目标位置
  if (start > 0.05) args.push('-ss', start.toFixed(3));
  args.push('-i', input);

  args.push('-map', '0:v:0', '-map', `0:a:${audio}?`, '-sn', '-dn');
  args.push('-max_muxing_queue_size', '1024');

  // ── 视频 ──
  if (mode === 'remux' || mode === 'audio') {
    args.push('-c:v', 'copy');
  } else {
    args.push(...encoder.args({ crf: q.crf, fps, segment: SEGMENT_SECONDS }));
    // 目标高度按源分辨率算，避免在 ffmpeg 滤镜表达式里转义逗号
    if (q.height > 0 && sourceHeight > q.height) {
      args.push('-vf', `scale=-2:${q.height}`);
    }
  }

  // ── 音频 ──
  if (mode === 'remux') {
    args.push('-c:a', 'copy');
  } else {
    args.push('-c:a', 'aac', '-b:a', '160k', '-ac', '2');
  }

  // ── 输出：HLS + fMP4（文件名全用相对路径，配合 spawn 的 cwd = 会话目录） ──
  args.push(
    '-f', 'hls',
    '-hls_time', String(SEGMENT_SECONDS),
    '-hls_list_size', '0',
    '-hls_playlist_type', 'event',
    '-hls_segment_type', 'fmp4',
    '-hls_fmp4_init_filename', 'init.mp4',
    '-hls_segment_filename', 'seg%05d.m4s',
    '-hls_flags', 'independent_segments+temp_file',
  );

  // 重编码时强制对齐关键帧，分片边界才整齐（copy 模式沿源关键帧切分会自动处理）
  if (mode === 'video') {
    args.push('-force_key_frames', `expr:gte(t,n_forced*${SEGMENT_SECONDS})`);
  }

  args.push('index.m3u8');
  return args;
}

/**
 * 整片落地用的参数：取舍和实时会话完全一致，只是输出一个可拖动的普通 MP4。
 * 这里不能带 -ss，缓存要的就是从头到尾的完整片子。
 * @param {object} opts
 * @param {string} opts.input
 * @param {string} opts.output
 * @param {'remux'|'audio'|'video'} opts.mode
 * @param {{height: number, crf: number}} opts.q
 * @param {EncoderSpec} opts.encoder
 * @param {number} opts.sourceHeight
 * @param {number} opts.fps
 * @param {number} [opts.audio]
 * @returns {string[]}
 */
export function buildFileArgs({ input, output, mode, q, encoder, sourceHeight, fps, audio = 0 }) {
  /** @type {string[]} */
  const args = ['-hide_banner', '-nostdin', '-v', 'error', '-progress', 'pipe:1', '-nostats'];
  args.push('-i', input);
  args.push('-map', '0:v:0', '-map', `0:a:${audio}?`, '-sn', '-dn');
  args.push('-max_muxing_queue_size', '1024');

  if (mode === 'remux' || mode === 'audio') {
    args.push('-c:v', 'copy');
  } else {
    args.push(...encoder.args({ crf: q.crf, fps, segment: SEGMENT_SECONDS }));
    if (q.height > 0 && sourceHeight > q.height) {
      args.push('-vf', `scale=-2:${q.height}`);
    }
  }

  if (mode === 'remux') {
    args.push('-c:a', 'copy');
  } else {
    args.push('-c:a', 'aac', '-b:a', '160k', '-ac', '2');
  }

  // +faststart：把 moov 挪到文件头，播放器不用先读结尾就能拖动
  args.push('-movflags', '+faststart', '-f', 'mp4', output);
  return args;
}

/**
 * 真实跑一帧来验证编码器与参数是否可用
 * @param {EncoderSpec} spec
 */
async function probeEncoder(spec) {
  return new Promise((resolve) => {
    const args = [
      '-hide_banner', '-v', 'error', '-nostdin',
      '-f', 'lavfi', '-i', 'nullsrc=s=320x180:d=0.3',
      '-frames:v', '2',
      ...spec.args({ crf: 22, fps: 24, segment: SEGMENT_SECONDS }),
      '-f', 'null', '-',
    ];
    const proc = spawn('ffmpeg', args, { windowsHide: true, stdio: 'ignore' });
    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      resolve(false);
    }, 15_000);
    proc.on('error', () => {
      clearTimeout(timer);
      resolve(false);
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      resolve(code === 0);
    });
  });
}
