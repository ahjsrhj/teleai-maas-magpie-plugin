/**
 * 浏览器窗口的代理。
 *
 * magpie 不向插件暴露它给供应商选的代理（authorize 只收到 { signal }），
 * 所以插件自己决定：登录时问一次，存进 config.json，之后开浏览器都按这个值走。
 *
 *   ""            跟随系统代理  → 不加参数
 *   "direct"      强制直连      → --no-proxy-server
 *   "http://…"    走这个代理    → --proxy-server=http://…
 *   "socks5://…"  走这个代理    → --proxy-server=socks5://…
 *
 * 只认 http / https / socks5：Chromium 不认 socks4，认错的 scheme 会让浏览器起不来。
 */

/** 能交给 Chromium 的 scheme */
const SCHEMES = ["http", "https", "socks5", "socks5h"]

/** 归一化：去空白、认几个同义词 */
export function normalizeProxy(raw) {
  const s = String(raw ?? "").trim()
  if (!s) return ""
  const lower = s.toLowerCase()
  if (lower === "direct" || lower === "none" || lower === "off" || lower === "直连") return "direct"
  if (lower === "system" || lower === "auto" || lower === "跟随系统" || lower === "系统代理") return ""
  return s
}

/** 校验；能用返回空串，否则返回一句人话 */
export function proxyProblem(raw) {
  const s = String(raw ?? "").trim()
  if (!s) return ""
  if (s === "direct") return ""

  let u
  try {
    u = new URL(s)
  } catch {
    return "代理地址要写成 http://host:port 或 socks5://host:port（现在这个读不出来）"
  }
  const scheme = u.protocol.replace(/:$/, "").toLowerCase()
  if (!SCHEMES.includes(scheme)) {
    return "只支持 http / https / socks5 三种代理（" + scheme + " 不行）"
  }
  if (!u.hostname) return "代理地址里没有主机名"
  if (!u.port) return "代理地址里没有端口（例如 127.0.0.1:7890）"
  return ""
}

/** 代理值 → Chromium 启动参数；写错的值不传，让浏览器正常起来 */
export function proxyArgs(raw) {
  const s = normalizeProxy(raw)
  if (!s) return []
  if (s === "direct") return ["--no-proxy-server"]
  const problem = proxyProblem(s)
  if (problem) return []
  return ["--proxy-server=" + s]
}

/** 代理值 → 给人看的一句话 */
export function proxyLabel(raw) {
  const s = normalizeProxy(raw)
  if (!s) return "跟随系统代理"
  if (s === "direct") return "直连（不走代理）"
  return s
}

/** 掩掉地址里的用户名密码，日志和错误信息里用 */
export function maskProxy(raw) {
  const s = String(raw ?? "").trim()
  if (!s || s === "direct") return s
  try {
    const u = new URL(s)
    if (!u.username && !u.password) return s
    u.username = "***"
    u.password = ""
    return u.toString()
  } catch {
    return s
  }
}

export function normalizeNetwork(raw) {
  const s = String(raw ?? "").trim().toLowerCase()
  if (s === "direct" || s === "none" || s === "off" || s === "直连") return "direct"
  return "proxy"
}

export function networkLabel(raw) {
  return normalizeNetwork(raw) === "direct" ? "直连（不走代理）" : "走代理（沿用 Magpie 的代理）"
}

export function withNetwork(network, doFetch = globalThis.fetch) {
  if (normalizeNetwork(network) !== "direct") return doFetch
  return (input, init) => doFetch(input, { ...(init ?? {}), proxy: "" })
}
