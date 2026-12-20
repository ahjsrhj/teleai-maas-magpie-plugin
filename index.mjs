/**
 * 天翼星辰MaaS 的 magpie / OpenCode v1 供应商插件。
 *
 * 入口只导出插件工厂，逻辑都在 lib/ 里；_internal 是对象，不会被当成插件调用。
 * 配置按账号分开存（见 lib/accounts.mjs）：Cookie、appId 都属于具体账号，
 * 全局只存一份时第二个账号会覆盖第一个。
 */

import { appendFileSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
/** 设了 TELEAI_DEBUG 就记一行到临时目录，用来查宿主到底什么时候问额度 */
function debug(what) {
  if (!process.env.TELEAI_DEBUG) return
  try {
    appendFileSync(join(tmpdir(), "teleai-usage.log"), new Date().toISOString() + " " + what + "\n")
  } catch {
    /* 记不上就算了 */
  }
}

import { homedir } from "node:os"
import { join } from "node:path"

import { BASE_URL, MODELS, PROVIDER, staticModels } from "./lib/models.mjs"
import { CANONICAL_MODELS, canonical, modelOfBody, rewriteBody } from "./lib/request.mjs"
import { createVideo, generateImage, videoContent, videoStatus } from "./lib/generate.mjs"
import { ocrKie, ocrParse, vlChat } from "./lib/understand.mjs"
import {
  appForApiKey,
  ensurePluginApp,
  fetchConsoleApps,
  fetchQuota,
  peekQuota,
  remainingTokens,
  totalTokens,
  trimNumber,
  usableApps,
} from "./lib/console.mjs"
import { readConfig, writeConfig } from "./lib/paths.mjs"
import {
  accountConfig,
  accountIdOf,
  clearAccountConfig,
  consoleSignedIn,
  keyHint,
  migrateFlatConfig,
  writeAccountConfig,
} from "./lib/accounts.mjs"
import { ICON } from "./lib/icon.mjs"
import { signInWithBrowser } from "./lib/browser-login.mjs"
import { networkLabel, normalizeNetwork, normalizeProxy, proxyLabel, proxyProblem, withNetwork } from "./lib/proxy.mjs"
import { option as pluginOption, declaredOptions, textOption } from "./lib/options.mjs"

export { PROVIDER }

// 图标在 lib/icon.mjs 里，package.json 的 magpie.icon 用同一个

/** 控制台的一个模型额度 → magpie 的额度窗口；付费包还有量就不该显示「用完」 */
function consoleWindow(m) {
  const paid = m.paid || { init: 0, value: 0 }
  const limit = m.init + paid.init
  const left = Math.max(0, m.value) + Math.max(0, paid.value)
  const usedPct = limit > 0 ? Math.min(100, Math.round((10000 * (limit - left)) / limit) / 100) : 0
  const unit = m.unit || "百万Tokens"
  const parts = []
  // 只有付费包的模型（免费活动已结束）不显示「0 / 0」，否则看着像没额度
  if (m.init > 0 || !m.paid) parts.push(trimNumber(m.value) + " / " + trimNumber(m.init) + " " + unit)
  if (m.paid) {
    parts.push("付费 " + trimNumber(paid.value) + " / " + trimNumber(paid.init))
    parts.push("合计剩余 " + trimNumber(left) + " / " + trimNumber(limit) + " " + unit)
  }
  return {
    name: m.name,
    used: usedPct,
    remaining: Math.max(0, Math.round((100 - usedPct) * 100) / 100),
    // OCR 的包单位是页/次，没有 token 口径；面板按原单位显示，不换算
    amount: Math.round((limit - left) * (String(m.unit || "").includes("Tokens") ? 1e6 : 1)),
    limit: Math.round(limit * (String(m.unit || "").includes("Tokens") ? 1e6 : 1)),
    unit: String(m.unit || "").includes("Tokens") ? "tokens" : m.unit || "",
    display: parts.join(" · "),
  }
}

/** 给测试用的内部件（对象不会被当成插件） */
export const _internal = { consoleWindow }

function lower(s) {
  return String(s ?? "").toLowerCase()
}

function fmt(n) {
  return Number(n ?? 0).toLocaleString("en-US")
}

/** 请求头：删掉旧 auth 头与 content-length，换成这个账号的 Bearer */
function signedHeaders(key, headers) {
  const h = new Headers(headers ?? undefined)
  for (const name of ["authorization", "x-api-key", "content-length"]) h.delete(name)
  h.set("authorization", "Bearer " + key)
  return h
}

/** 401 响应加 X-Magpie-Sign-In，让 magpie 知道是 key 失效 */
function expiredResponse(res) {
  const headers = new Headers(res.headers)
  headers.set("x-magpie-sign-in", "expired")
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
}

/**
 * 生成路径的统一出口：401 也要补 `X-Magpie-Sign-In`。
 * 生成请求不走下面 Chat 的那段，漏了这一步，key 失效时宿主只会报「生成失败」，不会提示重新登录。
 */
function withSignIn(res) {
  return res && res.status === 401 ? expiredResponse(res) : res
}

function json(status, payload, extraHeaders) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json", ...(extraHeaders ?? {}) },
  })
}

/** 解析请求 URL 的 pathname；解析不了返回空串（交给原来的聊天逻辑兜底） */
function pathOf(url) {
  try {
    return new URL(String(url)).pathname
  } catch {
    return ""
  }
}

/** 卡片操作 id：登录控制台取额度（小写字母 / 数字 / _ / -，最长 40） */
const ACTION_SIGNIN = "console-signin"

function networkPrompt() {
  return {
    type: "select",
    key: "network",
    message: "先选择网络方式：直连不经过 Magpie 配置的代理，直接访问天翼星辰 MaaS；走代理使用 Magpie 为该供应商/账号配置的代理（没有则使用全局代理）。",
    options: [
      { label: "直连", value: "direct", hint: "直接访问 api-maas.teleai.com.cn / console.teleai.com.cn；代理重置连接时选这个" },
      { label: "走代理", value: "proxy", hint: "使用 Magpie 的全局或供应商/账号代理" },
    ],
  }
}

export default async function TeleaiMaasPlugin(input = {}, options = {}) {
  const opts = options && typeof options === "object" && !Array.isArray(options) ? options : {}

  /** 宿主是否支持卡片操作；不支持时列了 actions 也没人渲染 */
  const cardActions = input?.magpie?.cardActions === true

  /** 读插件选项。宿主对没设过的选项返回 false，跟「明确关掉」分不开，所以 false 当没设。 */
  async function readOption(name) {
    const own = opts[name]
    if (own !== undefined && own !== null && own !== "") return own
    const m = input?.magpie
    const call = async (fn, args) => {
      if (typeof fn !== "function") return undefined
      try {
        return await fn(...args)
      } catch {
        return undefined
      }
    }
    const pick = (bag) => (bag && typeof bag === "object" ? bag[name] : undefined)
    const first = await call(m?.option, [PROVIDER, name])
    const value = first === false ? undefined : first
    return (
      value ??
      pick(await call(m?.options, [PROVIDER])) ??
      pick(m?.options?.[PROVIDER]) ??
      pick(m?.options) ??
      pick(m?.option?.[PROVIDER]) ??
      undefined
    )
  }

  /** 控制台显示免费资源包用完后，是否还继续转发（默认不转发，避免走按量计费） */
  async function allowOverage() {
    const raw =
      (await readOption("allowOverage")) ??
      (await readOption("allow_overage")) ??
      readConfig().allowOverage ??
      declaredOptions().allowOverage
    return raw === true || raw === 1 || raw === "1" || raw === "true"
  }

  /** 行为开关；默认全开，关掉只是让人手工接管 */
  const switchOn = (key, fallback = true) => pluginOption(key, fallback, opts)

  /**
   * 浏览器窗口走哪个代理：供应商选项 > 上次登录保存的 > 空（跟随系统）。
   * magpie 不向插件暴露代理值，providers[].proxy 又会卡在旧值上，所以只能自己存。
   */
  function browserProxyDefault() {
    const fromOption = normalizeProxy(textOption("browserProxy", "", opts))
    if (fromOption) return fromOption
    return normalizeProxy(readConfig().browserProxy)
  }

  /** 登录提示里的 placeholder，把当前默认值显示出来 */
  function proxyPlaceholder() {
    const now = browserProxyDefault()
    const hint = now ? proxyLabel(now) : "system proxy"
    return "now: " + hint + " — blank keeps it, direct = no proxy, or http://127.0.0.1:7890"
  }

  function fetchForNetwork(network) {
    return withNetwork(network, opts.fetch ?? globalThis.fetch)
  }

  /**
   * 这个账号的控制台额度；没登录过控制台就返回 null。
   *
   * 只读当前账号的 Cookie。API key only 登录不该显示控制台数据，
   * 那会让人以为额度跟这把 Key 有关。
   */
  async function consoleQuota(fresh = false, getAuth = null) {
    // usage() 传进来的 getAuth 是这个账号的凭证，比 apiKeyNow() 猜更准
    let key = ""
    let auth = null
    if (typeof getAuth === "function") {
      try {
        auth = await getAuth()
        key = String(auth?.key ?? auth?.apiKey ?? "").trim()
      } catch {
        /* 拿不到就退回 apiKeyNow */
      }
    }
    if (!key) key = await apiKeyNow()
    if (!key) return null
    // usage() 可能比 loader() 先跑（`magpie provider show` 就是），
    // 所以这里也补一次迁移，否则老数据要等到第一次发请求才搬。
    try {
      migrateFlatConfig(key)
    } catch {
      /* 搬不动不影响读数 */
    }
    // API key only 登录不该显示控制台数据
    if (!consoleSignedIn(key)) return null
    const cfg = accountConfig(key)
    const cookie = String(cfg.consoleCookie ?? "").trim()
    if (!cookie) return null
    const network = normalizeNetwork(cfg.network ?? auth?.metadata?.network)
    try {
      return await fetchQuota(cookie, {
        ...(fresh ? { ttlMs: 0 } : {}),
        fetch: fetchForNetwork(network),
      })
    } catch {
      return null
    }
  }


  /** 当前账号存着的 API Key：宿主给了就用，没有就退回读 magpie 的凭证文件 */
  async function apiKeyNow() {
    try {
      const auth = await input?.getAuth?.()
      const key = typeof auth?.key === "string" ? auth.key.trim() : ""
      if (key) return key
      const apiKey = typeof auth?.apiKey === "string" ? auth.apiKey.trim() : ""
      if (apiKey) return apiKey
    } catch {
      /* 宿主不给就算了 */
    }
    try {
      const file = join(process.env.MAGPIE_HOME || join(homedir(), ".config", "magpie"), "plugin-auth.json")
      const raw = JSON.parse(readFileSync(file, "utf8"))
      if (raw && typeof raw === "object") {
        const own = raw[PROVIDER]
        if (own && typeof own.key === "string" && own.key.trim()) return own.key.trim()
        for (const [name, entry] of Object.entries(raw)) {
          if (name.startsWith(PROVIDER + "#") && entry && typeof entry.key === "string" && entry.key.trim()) {
            return entry.key.trim()
          }
        }
      }
    } catch {
      /* 读不到就当没有 */
    }
    return ""
  }

  /** 拿这把 Key 问一次上游 /v1/models：控制台删过的旧 Key 会是 401，不能只信长度 */
  async function probeKey(key, doFetch = opts.fetch ?? globalThis.fetch) {
    if (!key) return false
    try {
      const res = await doFetch(BASE_URL + "/models", {
        headers: { authorization: "Bearer " + key },
        signal: AbortSignal.timeout(15000),
      })
      return res.ok
    } catch {
      return false
    }
  }
  /** 把粘贴进来的东西整理成 Cookie 头：去掉开头那个 "Cookie:"，换行折成一行，分号两侧的空格统一 */
  function tidyCookie(raw) {
    let s = String(raw ?? "").trim()
    if (/^cookie\s*:/i.test(s)) s = s.replace(/^cookie\s*:/i, "")
    // 只贴了 operToken 的值（没有 name=）也认：控制台真正需要的就它一个
    if (s && !s.includes("=") && !s.includes(";") && s.length >= 32) s = "operToken=" + s
    return s
      .replace(/[\r\n]+/g, " ")
      .replace(/\s*;\s*/g, "; ")
      .replace(/^[;\s]+|[;\s]+$/g, "")
  }

  /** 余量清单：登录成功后直接给人看一眼，省得他再点开 panel */
  function quotaLines(models) {
    return models
      .map((m) => "  " + m.name + "  " + trimNumber(m.value) + " / " + trimNumber(m.init) + " " + (m.unit || "百万Tokens"))
      .join("\n")
  }

  /**
   * 拿一段 Cookie 去真问一次控制台：能查到资源包才算这段 Cookie 有效，顺手把 Key 补齐。
   * 两种登录入口（浏览器 / 手动粘贴）共用这一段，行为才一致。
   */
  async function adoptCookie(raw, givenKey, network = "proxy") {
    const cookie = tidyCookie(raw)
    if (!cookie) {
      throw new Error("没收到 Cookie：从浏览器开发者工具里复制 console.teleai.com.cn 请求的整段 Cookie 请求头再贴进来。")
    }
    if (!/operToken/i.test(cookie)) {
      throw new Error("这段 Cookie 里没有 operToken。控制台真正认的就它一个（实测：只有 operToken=… 也查得到额度和 Key），从 console.teleai.com.cn 的请求头里把它复制进来就行。")
    }
    // 探测用一次性目录，避免旧的缓存把「校验失败」盖成「成功」
    const net = normalizeNetwork(network)
    const doFetch = fetchForNetwork(net)
    let live
    try {
      live = await fetchQuota(cookie, { ttlMs: 0, dir: join(tmpdir(), "teleai-probe-" + Date.now()), fetch: doFetch })
    } catch (e) {
      throw new Error(
        "Cookie 没通过校验：" + (e && e.message ? e.message : String(e)) + "。可能复制时漏了一段，或者控制台已经掉登录，重新登一次再复制。",
      )
    }
    // 找插件自己那个 magpie 应用，没有就建一个。
    // 不能随便挑第一个：每把 Key 只认自己那个 appId，挑错上游回 401 code=10011008。
    const reclaim = switchOn("reclaimKey", true)
    const typed = typeof givenKey === "string" ? givenKey.trim() : ""
    const saved = await apiKeyNow()

    let owned = null
    let createdApp = false
    if (reclaim) {
      try {
        owned = await ensurePluginApp(cookie, { fetch: doFetch })
        createdApp = Boolean(owned?.created)
      } catch (e) {
        // 建不了应用不致命：额度已经拿到了，Key 可以由用户手填。
        owned = null
        debug("建 magpie 应用失败：" + (e && e.message ? e.message : String(e)))
      }
    }

    const fresh = owned && owned.apiKey ? owned.apiKey.trim() : ""
    let key = ""
    let source = ""
    for (const [cand, how] of [
      [typed, "typed"],
      [fresh, "console"],
      [saved, "saved"],
    ]) {
      if (!cand || cand === key) continue
      if (await probeKey(cand, doFetch)) {
        key = cand
        source = how
        break
      }
    }
    if (!key) {
      if (!reclaim && !typed && !saved) {
        throw new Error(
          "登录成功了，但「浏览器登录后自动创建 / 领回 API Key」这个开关是关着的，而你没填 Key，本机也没存过能用的。要么打开那个开关，要么这次登录时把 Key 填进输入框。",
        )
      }
      if (typed || saved || fresh) {
        throw new Error(
          "额度拿到了，但现有的 API Key 都被上游拒了（401）。去 console.teleai.com.cn/application 把这个应用的 Key 重置一下，再走一遍登录。",
        )
      }
      throw new Error(
        "额度拿到了，但没能拿到 API Key（建 magpie 应用的请求没成功）。去 console.teleai.com.cn/application 手动建一个应用，把它的 Key 填进来。",
      )
    }
    // 按账号存：Cookie / appId 都是「这个账号的」，全局只存一份会被下一个账号盖掉。
    // appId 按 Key 精确匹配，匹配不到就只写 Key，不写错的。
    let owner = null
    if (switchOn("syncAppId", true)) {
      if (owned && owned.appId && owned.apiKey === key) {
        // 就是插件自己那个应用，直接用它的 appId
        owner = { appName: owned.appName, appId: owned.appId }
      } else {
        // 用的是 typed / saved 的 Key：重新拉一次列表按 Key 反查
        owner = appForApiKey(await fetchConsoleApps(cookie, { fetch: doFetch }), key)
      }
    }

    const patch = {
      consoleCookie: cookie,
      consoleApiKey: key,
      consoleSignedIn: true, // 这次真的登录了控制台
      keyHint: keyHint(key),
      network: net,
    }
    if (owner) {
      patch.consoleApp = owner.appName
      patch.consoleAppId = owner.appId || ""
    }
    writeAccountConfig(key, patch)

    return {
      cookie,
      models: live.models,
      key,
      found: owned ? { appName: owned.appName, appId: owned.appId } : null,
      owner,
      keySource: source,
      usedSavedKey: source === "saved",
      createdApp,
      network: net,
    }
  }

  /** 方式二：开专用浏览器登控制台，Cookie 管额度，登录完顺手把这个账号在控制台里的 API Key 领回来 */
  function browserSignIn(inputs = {}) {
    const typedKey = typeof inputs.apiKey === "string" ? inputs.apiKey.trim() : ""
    const network = normalizeNetwork(inputs.network)
    // 代理：这次回答的 > 供应商选项里的默认值 > 跟随系统
    const answered = Object.hasOwn(inputs, "proxy") ? normalizeProxy(inputs.proxy) : null
    const chosen = network === "direct" ? "direct" : answered !== null ? answered : browserProxyDefault()
    return {
      url: "",
      opened: true,
      method: "auto",
      instructions:
        "A private browser window opens on the TeleAI console. Sign in there: the plugin reads the cookie for real resource-pack quotas and fetches this account's existing API key. No password is read.\n" +
        "Network: " +
        networkLabel(network) +
        (network === "direct" ? "" : " · browser: " + proxyLabel(chosen)),
      async callback(_code, { signal } = {}) {
        const trail = []
        try {
          const doFetch = fetchForNetwork(network)
          const launch = typeof opts.browserSignIn === "function" ? opts.browserSignIn : signInWithBrowser
          const { cookie } = await launch({
            signal,
            keepProfile: switchOn("keepProfile", true),
            proxy: chosen,
            fetch: doFetch,
            log: (m) => {
              trail.push(m)
              console.error("[teleai-maas] " + m)
            },
          })
          // 这次回答过代理问题就记下来，下次开窗不用再填
          if (network !== "direct" && answered !== null) writeConfig({ browserProxy: answered })
          const adopted = await adoptCookie(cookie, typedKey, network)
          return {
            type: "success",
            access: adopted.key,
            key: adopted.key,
            apiKey: adopted.key,
            source: "browser",
            metadata: { network },
            message:
              (adopted.usedSavedKey
                ? "登录成功，Key 用的是你填的 / 原来那个，"
                : "登录成功，已领回应用「" + (adopted.found?.appName || "") + "」的 API Key，") +
              "\n网络：" +
              networkLabel(network) +
              "\n" +
              "资源包余量：\n" +
              quotaLines(adopted.models),
          }
        } catch (e) {
          const why = e && e.message ? e.message : String(e)
          const steps = trail.length ? "\n（" + trail.slice(-3).join("；") + "）" : ""
          return { type: "failed", error: (e?.cancelled ? "登录被取消" : "浏览器登录失败：" + why) + steps }
        }
      },
    }
  }

  /** 方式三：手动贴 Cookie（浏览器起不来、或者想用别的浏览器时用），Key 同样可以留空自动领 */
  async function cookieSignIn(inputs = {}) {
    try {
      const network = normalizeNetwork(inputs?.network)
      const adopted = await adoptCookie(inputs.cookie, inputs.apiKey, network)
      return {
        type: "success",
        access: adopted.key,
        key: adopted.key,
        apiKey: adopted.key,
        source: "cookie",
        metadata: { network },
        message:
          (adopted.usedSavedKey
            ? "Cookie 有效，Key 用的是你填的 / 原来那个，"
            : "Cookie 有效，已领回应用「" + (adopted.found?.appName || "") + "」的 API Key，") +
          "\n网络：" +
          networkLabel(network) +
          "\n" +
          "资源包余量：\n" +
          quotaLines(adopted.models),
      }
    } catch (e) {
      return { type: "failed", error: e && e.message ? e.message : String(e) }
    }
  }

  /**
   * 这次请求还能不能发：只看已经缓存的额度读数（peekQuota 不发请求），
   * 请求路径上不能为了判断额度多等一次网络。没有读数就不拦。
   */
  function budget() {
    const peeked = peekQuota()
    if (!peeked) return null
    const limit = totalTokens(peeked.models)
    const remaining = remainingTokens(peeked.models)
    // limit 为 0 = 缓存里没有任何 token 口径的读数（比如只剩「秒」「张」的生成包），
    // 那是没有数据，不是没有额度：按文档里「宁可放行也不误伤」处理，不拦。
    if (limit <= 0) return null
    return { limit, remaining, used: limit - remaining }
  }

  /**
   * 方式一：只填 API Key，不登录控制台。
   * 拿不到 Cookie 就查不到额度，也反查不了 appId；图片 / 视频 / 视觉 / OCR 缺 appId 会 403，
   * 所以 appId 做成可选：填了那四个模型立刻可用，没填只影响它们。
   */
  async function apiKeyOnlySignIn(inputs = {}) {
    const key = String(inputs?.apiKey ?? "").trim()
    if (!key) return { type: "failed", error: "API Key 必填。" }
    const appId = String(inputs?.appId ?? "").trim()
    const network = normalizeNetwork(inputs?.network)
    const doFetch = fetchForNetwork(network)

    let ok = false
    try {
      ok = await probeKey(key, doFetch)
    } catch {
      ok = false
    }
    if (!ok) {
      return {
        type: "failed",
        error:
          "这把 API Key 没能通过上游校验（401/403）。去 console.teleai.com.cn/application 确认它还在、没被删，或者重新创建一把。",
      }
    }

    // API key only：这个账号没有登录过控制台，所以额度面板必须是空的。
    // consoleSignedIn 显式写 false —— 老数据里可能有浏览器登录留下的 Cookie，
    // 不写这个标记的话 usage() 会拿那份残留去查额度，显示的是别人的数。
    const patch = {
      consoleApiKey: key,
      consoleSignedIn: false,
      keyHint: keyHint(key),
      network,
    }
    if (appId) patch.consoleAppId = appId
    writeAccountConfig(key, patch)

    return {
      type: "success",
      access: key,
      key,
      apiKey: key,
      source: "api",
      metadata: { network },
      message:
        (appId
          ? "API Key 已保存，应用 ID 也记下了——对话、图片、视频、视觉、OCR 全部可用。"
          : "API Key 已保存。只填 Key 时能用的只有对话模型；图片 / 视频 / 视觉 / OCR 还需要应用 ID，到控制台「应用及API Key」复制后补进来即可。") +
        "\n网络：" +
        networkLabel(network),
    }
  }

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      // 新模型要「合并」进来：provider 可能已由宿主或上一次调用建好，直接 ??= 会把图像/视频模型丢掉
      const p = (cfg.provider[PROVIDER] ??= {})
      p.name ??= "天翼星辰MaaS"
      p.npm ??= "@ai-sdk/openai-compatible"
      p.api ??= BASE_URL
      p.models = { ...staticModels(), ...(p.models ?? {}) }
    },

    auth: {
      provider: PROVIDER,
      icon: ICON,
      maxConcurrency: 4,

      /**
       * 供应商设置页里的开关。key 与 lib/options.mjs 读的名字一致，
       * default 与那边的 fallback 一致——两边写岔了，界面上显示开、实际是关。
       */
      options: [
        {
          key: "browserProxy",
          label: "Proxy for the sign-in browser window",
          description:
            "magpie does not tell a plugin which proxy the user picked for it, so the browser this plugin opens has to be told directly. Empty: follow the system proxy. direct: no proxy at all. Or an address such as http://127.0.0.1:7890 / socks5://127.0.0.1:7890. Changing it here is the default; a sign-in that answers the proxy question saves that answer for the next windows.",
          labels: {
            zh: "登录浏览器窗口走哪个代理",
            "zh-TW": "登入瀏覽器視窗走哪個代理",
          },
          descriptions: {
            zh: "magpie 不向插件暴露「你给它选了哪个代理」，所以插件开的浏览器只能由插件自己告诉。留空：跟随系统代理；direct：完全不走代理；也可以填 http://127.0.0.1:7890 或 socks5://127.0.0.1:7890。这里是默认值；登录时回答了代理问题，会以那次回答为准并保存下来。",
            "zh-TW": "magpie 不向插件暴露「你給它選了哪個代理」，所以外掛開的瀏覽器只能由外掛自己告訴。留空：跟隨系統代理；direct：完全不走代理；也可以填 http://127.0.0.1:7890 或 socks5://127.0.0.1:7890。這裡是預設值；登入時回答了代理問題，會以那次回答為準並儲存下來。",
          },
          default: "",
        },
        {
          key: "reclaimKey",
          label: "Reclaim the account's API key on browser sign-in",
          description:
            "After a console sign-in, take the API key this account already has and save it. Off: only a key you paste is used, so an account with several applications never gets silently switched to the first one.",
          labels: {
            zh: "浏览器登录后自动领回 API Key",
            "zh-TW": "瀏覽器登入後自動領回 API Key",
          },
          descriptions: {
            zh: "登录控制台后，把账号里已有的 API Key 领回来并保存。关掉后只用你自己填的那把——账号下挂着多个应用时，不会被悄悄换成列表里的第一把。",
            "zh-TW": "登入控制台後，把帳號裡已有的 API Key 領回來並儲存。關掉後只用你自己填的那把——帳號下掛著多個應用時，不會被悄悄換成清單裡的第一把。",
          },
          default: true,
        },
        {
          key: "syncAppId",
          label: "Match the application ID to the key in use",
          description:
            "Write the application ID of whichever key actually passed the upstream check, instead of always the first application in the console list. Off: the application ID in config.json is left alone, so a manually chosen ID survives every sign-in.",
          labels: {
            zh: "按生效的 Key 同步应用 ID",
            "zh-TW": "按生效的 Key 同步應用 ID",
          },
          descriptions: {
            zh: "写进 config.json 的应用 ID 跟着「真正通过上游校验的那把 Key」走，而不是永远取控制台列表里的第一个应用。关掉后应用 ID 完全不动，手工配的 ID 每次登录都不会被覆盖。",
            "zh-TW": "寫進 config.json 的應用 ID 跟著「真正通過上游校驗的那把 Key」走，而不是永遠取控制台清單裡的第一個應用。關掉後應用 ID 完全不動，手工配的 ID 每次登入都不會被覆蓋。",
          },
          default: true,
        },
        {
          key: "keepProfile",
          label: "Keep a browser profile for the console session",
          description:
            "Keep the dedicated browser profile, so the next sign-in skips the account form and an expiring cookie can be renewed headlessly. Off: a one-off profile is deleted right after each sign-in and nothing is left on this machine.",
          labels: {
            zh: "保留浏览器配置（记住控制台登录态）",
            "zh-TW": "保留瀏覽器設定（記住控制台登入狀態）",
          },
          descriptions: {
            zh: "保留专用浏览器配置：下次登录不用再输账号，Cookie 快过期时也能无头续期。关掉则每次登录用一个一次性配置，用完立刻删掉，本机不留任何控制台登录态。",
            "zh-TW": "保留專用瀏覽器設定：下次登入不用再輸帳號，Cookie 快過期時也能無痕續期。關掉則每次登入用一個一次性設定，用完立刻刪掉，本機不留任何控制台登入狀態。",
          },
          default: true,
        },
        {
          key: "allowOverage",
          label: "Keep serving after the free packs run out",
          description:
            "When the console shows every free pack at zero, keep forwarding to the pay-as-you-go tier instead of answering 429. Off: the request is refused with a quota error, so no billable usage happens by surprise.",
          labels: {
            zh: "免费资源包用完后继续按量转发",
            "zh-TW": "免費資源包用完後繼續按量轉發",
          },
          descriptions: {
            zh: "控制台显示免费资源包全部见底后，继续按量付费转发，而不是直接回 429。关掉时请求会被额度错误拦住，不会在不知情的情况下产生计费。",
            "zh-TW": "控制台顯示免費資源包全部見底後，繼續按量付費轉發，而不是直接回 429。關掉時請求會被額度錯誤攔住，不會在不知情的情況下產生計費。",
          },
          default: false,
        },
      ],

      methods: [
        {
          type: "api",
          label: "API key only (no quota view)",
          prompts: [
            networkPrompt(),
            {
              type: "password",
              key: "apiKey",
              message: "API key",
              placeholder: "sk-…  Create one at console.teleai.com.cn/application",
              validate: (v) => (String(v ?? "").trim() ? undefined : "API key is required"),
            },
            {
              type: "text",
              key: "appId",
              message: "应用 ID（可选；图片 / 视频 / 视觉 / OCR 需要，纯对话模型不需要）",
              placeholder: "控制台「应用及API Key」里的应用 ID，例如 77c733c1…",
            },
          ],
          authorize: (inputs) => apiKeyOnlySignIn(inputs),
        },
        {
          type: "oauth",
          id: "console",
          label: "API key + console sign-in (quota + key)",
          prompts: [
            networkPrompt(),
            {
              key: "proxy",
              type: "text",
              message: "Proxy for the browser window (blank = system proxy, direct = none, or http://host:port)",
              placeholder: proxyPlaceholder(),
              condition: (inputs) => normalizeNetwork(inputs?.network) !== "direct",
              validate: (v) => proxyProblem(normalizeProxy(v)) || undefined,
            },
          ],
          authorize: (inputs) => browserSignIn(inputs),
        },
        {
          type: "api",
          label: "API key + paste cookie (quota only path)",
          prompts: [
            networkPrompt(),
            {
              key: "apiKey",
              type: "password",
              message: "API key (optional — fetched with the cookie)",
              placeholder: "sk-…",
            },
            {
              key: "cookie",
              type: "text",
              message: "Console cookie (operToken is all that is needed)",
              placeholder: "operToken=…",
            },
          ],
          authorize: (inputs) => cookieSignIn(inputs),
        },
      ],

      /** 每条请求都从这里过：认模型、看额度、换 Key、改上游认识的字段 */
      async loader(getAuth) {
        const auth = await getAuth()
        const key = typeof auth?.key === "string" ? auth.key.trim() : ""
        if (!key) return {}

        // 老版本把 Cookie / appId 平铺在 config.json 顶层，这里搬到 accounts 下。
        // 只在第一次用到时搬一次，搬完就返回 false。
        try {
          migrateFlatConfig(key)
        } catch {
          /* 搬不动不影响请求 */
        }

        return {
          apiKey: key,
          baseURL: BASE_URL,
          async fetch(url, init = {}) {
            const body = typeof init?.body === "string" ? init.body : ""
            const method = String(init?.method || "GET").toUpperCase()
            const path = pathOf(url)
            const cfg = accountConfig(key)
            const network = normalizeNetwork(cfg.network ?? auth?.metadata?.network)
            const doFetch = fetchForNetwork(network)

            // 图像 / 视频走电信自有协议，由 lib/generate.mjs 翻译。
            // 它们的免费包按「秒」「张」计量（控制台 MultiGeneration 目录），没有 token 口径，
            // 所以下面的额度闸（token 求和）只管对话模型——提前拦会拿聊天余量误伤画图/出片。
            if (/\/images\/generations\/?$/.test(path)) {
              return withSignIn(await generateImage(body, { key, appId: cfg.consoleAppId, doFetch }))
            }
            if (/\/images\/edits\/?$/.test(path)) {
              return json(400, {
                error: {
                  message: "Xing-Image2.0 只支持文生图（/images/generations），不支持图像编辑（/images/edits）。",
                  type: "invalid_request_error",
                  code: "unsupported_operation",
                },
              })
            }
            const contentMatch = path.match(/\/videos\/([^/]+)\/content\/?$/)
            if (contentMatch) return withSignIn(await videoContent(decodeURIComponent(contentMatch[1]), { key, doFetch }))
            const videoMatch = path.match(/\/videos\/([^/]+)\/?$/)
            if (videoMatch) return withSignIn(await videoStatus(decodeURIComponent(videoMatch[1]), { key, doFetch }))
            if (/\/videos\/?$/.test(path) && method === "POST") return withSignIn(await createVideo(body, { key, doFetch }))

            // —— 以下为 Chat Completions 转发 ——
            const asked = body ? modelOfBody(body) : ""
            const lowerAsked = String(asked || "").toLowerCase()
            const appId = cfg.consoleAppId

            // —— 视觉理解 / 文档解析：宿主按 chat 形状发来，这里按模型名分流 ——
            const isVision = lowerAsked === "xing-vl2.0" || lowerAsked === "xing_vl2.0" || asked === "TeleAI/TeleMM"
            if (lowerAsked === "teleocr-parse") {
              // OCR 的包是「页」/「次」，没有 token 口径：不走下面的 token 额度闸，余量由上游判定
              return withSignIn(await ocrParse(body, { key, appId, doFetch }))
            }
            if (lowerAsked === "teleocr-kie") {
              return withSignIn(await ocrKie(body, { key, appId, doFetch }))
            }

            if (asked && !CANONICAL_MODELS[lowerAsked] && !isVision) {
              return json(404, {
                error: {
                  message: "天翼星辰MaaS 没有对话模型 " + asked + "。这个账号能用的对话模型：" + Object.keys(CANONICAL_MODELS).join(" / "),
                  type: "invalid_request_error",
                  code: "model_not_found",
                },
              })
            }

            // 免费 + 付费资源包都见底才拦；付费包还有量时不误判用完。读数是缓存，过期就不拦
            const quota = budget()
            if (quota && quota.remaining <= 0 && !(await allowOverage())) {
              debug("拦住请求：所有资源包见底 remaining=" + quota.remaining)
              return json(429, {
                error: {
                  message:
                    "所有资源包（免费 + 付费）都用完了（" + fmt(quota.limit) + " tokens 全用光）。去 console.teleai.com.cn 升配，或者在插件选项里打开 allowOverage 继续按量付费。",
                  type: "insufficient_quota",
                  code: "free_pack_exhausted",
                },
              })
            }

            // VL 的包在 Multimodal 目录、单位是百万Tokens，和对话模型共用 token 求和，所以放在额度闸之后
            // VL 超时单独放宽（默认 120 秒，流式不挂 abort）；可用插件选项 vlTimeoutMs 覆盖
            if (isVision) {
              const vlTimeoutMs = Number(opts.vlTimeoutMs) > 0 ? Number(opts.vlTimeoutMs) : undefined
              return withSignIn(await vlChat(url, init, { key, appId, doFetch, vlTimeoutMs }))
            }

            const next = body ? rewriteBody(asked, body) : init?.body
            const res = await doFetch(url, { ...init, body: next, headers: signedHeaders(key, init?.headers) })
            if (res.status === 401) return expiredResponse(res)
            return res
          },
        }
      },

      /**
       * 额度面板。没登录控制台时挂一个补登按钮（宿主支持 cardActions 才有）。
       * GUI 目前不渲染 actions，只有 CLI `magpie quota action` 能用。
       */
      async usage(getAuth) {
        const auth = await getAuth().catch(() => null)
        const key = String(auth?.key ?? auth?.apiKey ?? "").trim()
        const signedIn = key ? consoleSignedIn(key) : false
        const live = await consoleQuota(true, getAuth)

        // 卡片操作：没登录控制台时才给，登录了就不占位置
        const actions = []
        if (cardActions && key && !signedIn) {
          actions.push({
            id: ACTION_SIGNIN,
            label: "Sign in to the console for quota",
            labels: { zh: "登录控制台取额度", "zh-TW": "登入控制台取額度" },
          })
        }

        if (!live || !Array.isArray(live.models) || live.models.length === 0) {
          return {
            plan: signedIn
              ? "控制台暂时没连上 · 这是上次成功的读数，稍后自动重试"
              : "只填了 API Key · 没有控制台额度数据",
            windows: [],
            ...(actions.length ? { actions } : {}),
          }
        }
        const windows = live.models.map(consoleWindow).sort((a, b) => (b.amount || 0) - (a.amount || 0))
        return {
          plan: "免费资源包（控制台）" + (live.stale ? " · 控制台暂时没连上，这是上次成功的读数" : ""),
          windows,
          ...(actions.length ? { actions } : {}),
        }
      },

      /**
       * 补登控制台。和 usage 一样在账号作用域里跑，getAuth() 就是被点那个账号，
       * 所以 Cookie 只写到它名下。只补额度，不碰 Key 与 appId。
       */
      async action(getAuth, _provider, { id, signal } = {}) {
        if (id !== ACTION_SIGNIN) return { message: "未知操作：" + String(id ?? "") }

        const auth = await getAuth().catch(() => null)
        const key = String(auth?.key ?? auth?.apiKey ?? "").trim()
        if (!key) return { message: "这个账号没有 API Key，补不了控制台登录。" }
        const network = normalizeNetwork(accountConfig(key).network ?? auth?.metadata?.network)
        const doFetch = fetchForNetwork(network)

        const trail = []
        let cookie = ""
        try {
          // 测试与宿主替身可以注入；正常路径就是真开浏览器
          const launch = typeof opts.browserSignIn === "function" ? opts.browserSignIn : signInWithBrowser
          const out = await launch({
            signal,
            keepProfile: switchOn("keepProfile", true),
            proxy: network === "direct" ? "direct" : browserProxyDefault(),
            fetch: doFetch,
            log: (m) => {
              trail.push(m)
              console.error("[teleai-maas] " + m)
            },
          })
          cookie = out.cookie
        } catch (e) {
          const why = e && e.message ? e.message : String(e)
          const steps = trail.length ? "（" + trail.slice(-2).join("；") + "）" : ""
          return { message: (e?.cancelled ? "登录被取消" : "浏览器登录失败：" + why) + steps }
        }

        // 真查一次额度，确认这段 Cookie 能用
        let live
        try {
          live = await fetchQuota(cookie, {
            ttlMs: 0,
            dir: join(tmpdir(), "teleai-action-" + Date.now()),
            fetch: doFetch,
          })
        } catch (e) {
          return { message: "登录了，但控制台额度查不到：" + (e && e.message ? e.message : String(e)) }
        }
        if (!live || !Array.isArray(live.models) || live.models.length === 0) {
          return { message: "登录了，但控制台没有返回任何额度。" }
        }

        // 只补 Cookie 与登录标记：Key / appId 不动，那是这个账号自己的东西
        writeAccountConfig(key, {
          consoleCookie: cookie,
          consoleSignedIn: true,
          keyHint: keyHint(key),
        })

        return {
          message: "已补上控制台登录，额度：" + live.models.length + " 个模型",
        }
      },
    },

    /**
     * 回完整目录：config 里那份缺 capabilities，回退到它图像/视频模型会变成纯文本。
     */
    provider: {
      id: PROVIDER,
      async models() {
        // 不论是否已登录都回完整目录：config 里那份缺 capabilities，
        // 回退到它会又变成纯文本模型。
        return staticModels()
      },
    },
  }
}
