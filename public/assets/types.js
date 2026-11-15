// 仅用于 JSDoc 类型定义（供 tsc checkJs 使用），无运行时代码
export {};

/**
 * @typedef {object} Progress
 * @property {number} position 秒
 * @property {number} duration 秒
 * @property {boolean} finished
 * @property {number} updatedAt 毫秒时间戳
 */

/**
 * @typedef {object} Sub
 * @property {number} i 序号，用于 /api/subs/:id/:i
 * @property {string} label 例如「简体中文」
 * @property {string} lang 语言代码
 */

/**
 * @typedef {object} Item
 * @property {string} id
 * @property {string} title
 * @property {number|null} year
 * @property {number|null} season
 * @property {number|null} episode
 * @property {number} duration
 * @property {Progress|null} progress
 * @property {string} [rel]
 * @property {string} [root]
 * @property {string} [folder]
 * @property {string} [name]
 * @property {string} [ext]
 * @property {number} [size]
 * @property {number} [mtime]
 * @property {number} [width]
 * @property {number} [height]
 * @property {string} [vcodec]
 * @property {'ok'|'maybe'|'no'} [playback]
 * @property {{ container: boolean, video: boolean, audio: boolean }} [native]
 * @property {'library'|'vault'|'clip'} [source]
 * @property {Sub[]} [subs]
 */

/**
 * @typedef {object} WatchDir
 * @property {string} path
 * @property {boolean} recursive
 * @property {boolean} enabled
 */

/**
 * @typedef {object} VaultItem
 * @property {string} id
 * @property {string} name
 * @property {string} ext
 * @property {number} size
 * @property {number} mtime
 * @property {number} importedAt
 * @property {string} originalPath
 */

/**
 * @typedef {object} TranscodeCaps
 * @property {boolean} available
 * @property {string|null} encoder
 * @property {boolean} hardware
 * @property {Array<{ value: string, label: string }>} qualities
 */

/**
 * @typedef {object} LibraryResponse
 * @property {boolean} scanning
 * @property {{ done: number, total: number }} progress
 * @property {number} updatedAt
 * @property {string|null} error
 * @property {Array<{ name: string, path: string }>} roots
 * @property {TranscodeCaps|null} transcode
 * @property {number} count
 * @property {Item[]} items
 */

/**
 * @typedef {object} ItemResponse
 * @property {Item} item
 * @property {Item|null} prev
 * @property {Item|null} next
 * @property {TranscodeCaps|null} transcode
 */
