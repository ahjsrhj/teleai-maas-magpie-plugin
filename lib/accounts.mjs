/**
 * 按账号存的东西。
 *
 * `getAuth()` 返回的对象里没有账号 id（只有 { type, key }），所以账号身份从 Key 算：
 * 同一把 Key 永远同一个 id，不依赖 magpie 内部结构。
 *
 * Cookie 与 appId 都是「这个账号的」，全局只存一份会被下一个账号盖掉。
 *
 * config.json：
 *   {
 *     "version": 2,
 *     "browserProxy": "",            ← 插件行为设置，全局
 *     "accounts": {
 *       "acc_1a2b3c4d5e6f": {
 *         "consoleCookie": "operToken=…",
 *         "consoleApiKey": "sk-…",
 *         "consoleAppId": "296369779f…",
 *         "consoleApp": "magpie",
 *         "consoleSignedIn": true,
 *         "network": "direct",
 *         "keyHint": "…pJVG"         ← 只给人看，不参与认证
 *       }
 *     }
 *   }
 *
 * 老版本把四个 console* 键平铺在顶层，migrateFlatConfig() 会搬进 accounts。
 */

import { createHash } from "node:crypto"

import { readConfig, replaceConfig, writeConfig } from "./paths.mjs"

/** 当前 config 结构版本 */
export const CONFIG_VERSION = 2

/** 从一把 Key 算账号 id；同一把 Key 永远同一个 id */
export function accountIdOf(key) {
  const k = String(key ?? "").trim()
  if (!k) return ""
  return "acc_" + createHash("sha256").update(k).digest("hex").slice(0, 16)
}

/** 只给人看的 Key 尾号，不参与认证 */
export function keyHint(key) {
  const k = String(key ?? "").trim()
  return k ? "…" + k.slice(-4) : ""
}

/** 一个账号的配置；没有就是空对象 */
export function accountConfig(key) {
  const id = accountIdOf(key)
  if (!id) return {}
  const bag = readConfig()?.accounts?.[id]
  return bag && typeof bag === "object" && !Array.isArray(bag) ? bag : {}
}

/**
 * 写一个账号的配置，合并保留其他键。
 *
 * @param {string} key 这个账号的 API Key（用来算 id）
 * @param {Record<string, unknown>} patch
 */
export function writeAccountConfig(key, patch) {
  const id = accountIdOf(key)
  if (!id) return {}
  const all = readConfig()
  const accounts = all.accounts && typeof all.accounts === "object" && !Array.isArray(all.accounts) ? all.accounts : {}
  const current = accounts[id] && typeof accounts[id] === "object" ? accounts[id] : {}
  const next = { ...current, ...patch }
  writeConfig({
    version: CONFIG_VERSION,
    accounts: { ...accounts, [id]: next },
  })
  return next
}

/** 删掉一个账号的某个键（写回其余） */
export function clearAccountConfig(key, keys) {
  const id = accountIdOf(key)
  if (!id) return {}
  const all = readConfig()
  const accounts = all.accounts && typeof all.accounts === "object" && !Array.isArray(all.accounts) ? all.accounts : {}
  const current = accounts[id] && typeof accounts[id] === "object" ? { ...accounts[id] } : {}
  for (const k of Array.isArray(keys) ? keys : [keys]) delete current[k]
  writeConfig({ version: CONFIG_VERSION, accounts: { ...accounts, [id]: current } })
  return current
}

/** 所有存过配置的账号 id */
export function accountIds() {
  const accounts = readConfig()?.accounts
  if (!accounts || typeof accounts !== "object" || Array.isArray(accounts)) return []
  return Object.keys(accounts)
}

/**
 * 把 v1 的扁平结构搬进 accounts，返回是否搬了东西。
 * 扁平结构里的 Key 跟这次的不一样就不搬——那是别的账号的残留。
 */
export function migrateFlatConfig(key) {
  const k = String(key ?? "").trim()
  if (!k) return false
  const all = readConfig()
  const flat = {}
  for (const name of ["consoleCookie", "consoleApiKey", "consoleAppId", "consoleApp", "consoleSignedIn"]) {
    if (Object.hasOwn(all, name) && all[name] !== "" && all[name] != null) flat[name] = all[name]
  }
  if (Object.keys(flat).length === 0) return false

  // 扁平结构里的 Key 如果跟这次的不一样，说明那是别的账号的残留，不搬
  const flatKey = String(flat.consoleApiKey ?? "").trim()
  if (flatKey && flatKey !== k) return false

  const id = accountIdOf(k)
  const accounts = all.accounts && typeof all.accounts === "object" && !Array.isArray(all.accounts) ? all.accounts : {}
  const current = accounts[id] && typeof accounts[id] === "object" ? accounts[id] : {}

  const patch = { ...current }
  if (flat.consoleCookie && !patch.consoleCookie) patch.consoleCookie = flat.consoleCookie
  if (flat.consoleApiKey && !patch.consoleApiKey) patch.consoleApiKey = flat.consoleApiKey
  if (flat.consoleAppId && !patch.consoleAppId) patch.consoleAppId = flat.consoleAppId
  if (flat.consoleApp && !patch.consoleApp) patch.consoleApp = flat.consoleApp
  if (typeof flat.consoleSignedIn === "boolean" && typeof patch.consoleSignedIn !== "boolean") {
    patch.consoleSignedIn = flat.consoleSignedIn
  }
  patch.keyHint = patch.keyHint || keyHint(k)

  const next = { ...all, version: CONFIG_VERSION, accounts: { ...accounts, [id]: patch } }
  for (const name of ["consoleCookie", "consoleApiKey", "consoleAppId", "consoleApp", "consoleSignedIn"]) {
    delete next[name]
  }
  replaceConfig(next)
  return true
}

/**
 * 这个账号是否登录过控制台。老数据没有 consoleSignedIn 时按「有 Cookie 就算」。
 */
export function consoleSignedIn(key) {
  const cfg = accountConfig(key)
  if (typeof cfg.consoleSignedIn === "boolean") return cfg.consoleSignedIn
  return Boolean(String(cfg.consoleCookie ?? "").trim())
}
