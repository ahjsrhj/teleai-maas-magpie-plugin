/**
 * 用浏览器登录天翼 AI 控制台，把额度接口要用的 Cookie 抓出来。
 *
 * 控制台没有 OAuth，额度接口只认浏览器 Cookie。所以做法跟书生/端砚那类登录一样：
 * 开一个**只给插件用**的浏览器 profile（数据目录下的 browser\），让用户在里面自己登录，
 * 插件通过调试端口读 Cookie，并**真去打一次额度接口**确认这个登录态能用，然后关窗。
 *
 * 不读账号密码，只读 Cookie；profile 与日常浏览器完全隔离。
 */

import { spawn } from "node:child_process"
import { existsSync, mkdirSync, rmSync } from "node:fs"
import { join } from "node:path"

import { dataDir } from "./paths.mjs"
import { fetchQuota } from "./console.mjs"
import { proxyArgs, proxyLabel } from "./proxy.mjs"

export const CONSOLE_PAGE = "https://console.teleai.com.cn/product/overview/TeleModel/Semantic"

/**
 * 候选浏览器，按平台分组。
 *
 * CDP over WebSocket 本身与平台无关，Chromium 三端一个协议；这里要补的只是
 * 每端浏览器装在哪。macOS 的 .app 里那个可执行文件必须给到 Contents/MacOS/ 下
 * 的那一个，给 .app 目录本身 spawn 会 EACCES。
 *
 * Windows 上还有一个 Microsoft\Edge\Application 下的 Edge（系统级 vs 用户级），
 * 两个都列，用户级那个要拼 LOCALAPPDATA。
 */
function browserCandidates() {
  const home = process.env.HOME || process.env.USERPROFILE || ""
  const localAppData = process.env.LOCALAPPDATA || ""
  const programFiles = process.env.ProgramFiles || "C:\\Program Files"
  const programFilesX86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)"

  if (process.platform === "win32") {
    return [
      join(programFilesX86, "Microsoft", "Edge", "Application", "msedge.exe"),
      join(programFiles, "Microsoft", "Edge", "Application", "msedge.exe"),
      localAppData ? join(localAppData, "Microsoft", "Edge", "Application", "msedge.exe") : "",
      join(programFiles, "Google", "Chrome", "Application", "chrome.exe"),
      join(programFilesX86, "Google", "Chrome", "Application", "chrome.exe"),
      localAppData ? join(localAppData, "Google", "Chrome", "Application", "chrome.exe") : "",
    ]
  }

  if (process.platform === "darwin") {
    return [
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      home ? join(home, "Applications", "Microsoft Edge.app", "Contents", "MacOS", "Microsoft Edge") : "",
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      home ? join(home, "Applications", "Google Chrome.app", "Contents", "MacOS", "Google Chrome") : "",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
      "/Applications/Vivaldi.app/Contents/MacOS/Vivaldi",
    ]
  }

  // Linux / 其它 POSIX：发行版把同一份二进制摆在 /usr/bin 或 /opt 下，
  // 名字有 -stable / -beta / -unstable 几种写法，全都试一遍。
  return [
    "/usr/bin/microsoft-edge",
    "/usr/bin/microsoft-edge-stable",
    "/usr/bin/microsoft-edge-beta",
    "/opt/microsoft/msedge/microsoft-edge",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/opt/google/chrome/chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/snap/bin/chromium",
    "/var/lib/flatpak/exports/bin/com.google.Chrome",
    home ? join(home, ".local", "share", "flatpak", "exports", "bin", "com.google.Chrome") : "",
    "/usr/bin/brave-browser",
    "/usr/bin/vivaldi",
  ]
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 本机可用的浏览器；显式路径优先（环境变量 TELEAI_MAAS_BROWSER 也行） */
export function findBrowser(explicit) {
  const wanted = String(explicit || process.env.TELEAI_MAAS_BROWSER || "").trim()
  if (wanted) {
    if (!existsSync(wanted)) throw new Error("指定的浏览器不存在：" + wanted)
    return wanted
  }
  for (const p of browserCandidates()) if (p && existsSync(p)) return p
  const names =
    process.platform === "win32"
      ? "Edge 或 Chrome"
      : process.platform === "darwin"
        ? "Microsoft Edge、Google Chrome、Chromium、Brave 或 Vivaldi"
        : "microsoft-edge、google-chrome、chromium、brave 或 vivaldi"
  throw new Error(
    "没找到 " +
      names +
      "（" +
      process.platform +
      "）。装一个再试；已经装在别处就设环境变量 TELEAI_MAAS_BROWSER 指向它的绝对路径；" +
      "或者照 README「手动填」那节把控制台 Cookie 写进 config.json。",
  )
}

/** 从 start 起找一个没人监听的端口 */
async function freePort(start) {
  for (let port = start; port < start + 20; port++) {
    let busy = false
    try {
      await fetch("http://127.0.0.1:" + port + "/json/version", { signal: AbortSignal.timeout(600) })
      busy = true
    } catch {
      busy = false
    }
    if (!busy) return port
  }
  throw new Error("找不到空闲的调试端口")
}

/** 连浏览器的调试端口，返回只会 send 的小客户端 */
async function cdpConnect(url, deadline) {
  const ws = new WebSocket(url)
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("连不上浏览器的调试端口")), 15000)
    ws.addEventListener(
      "open",
      () => {
        clearTimeout(timer)
        resolve(null)
      },
      { once: true },
    )
    ws.addEventListener(
      "error",
      () => {
        clearTimeout(timer)
        reject(new Error("连不上浏览器的调试端口"))
      },
      { once: true },
    )
  })
  let id = 0
  const pending = new Map()
  ws.addEventListener("message", (ev) => {
    let msg
    try {
      msg = JSON.parse(String(ev.data))
    } catch {
      return
    }
    const slot = pending.get(msg.id)
    if (!slot) return
    pending.delete(msg.id)
    if (msg.error) slot.reject(new Error(msg.error.message || "浏览器调试接口报错"))
    else slot.resolve(msg.result)
  })
  return {
    send(method, params, sessionId) {
      const mid = ++id
      return new Promise((resolve, reject) => {
        pending.set(mid, { resolve, reject })
        const frame = { id: mid, method, params: params || {} }
        if (sessionId) frame.sessionId = sessionId
        ws.send(JSON.stringify(frame))
      })
    },
    close() {
      try {
        ws.close()
      } catch {
        /* 已经断了 */
      }
    },
  }
}

async function waitDebugger(port, deadline) {
  while (Date.now() < deadline) {
    try {
      const res = await fetch("http://127.0.0.1:" + port + "/json/version", { signal: AbortSignal.timeout(1500) })
      if (res.ok) return await res.json()
    } catch {
      /* 还没起来 */
    }
    await sleep(400)
  }
  throw new Error("浏览器没有把调试端口开起来")
}

/** 属于 control 台的 Cookie，拼成请求头的写法 */
export function cookieHeader(cookies) {
  return (Array.isArray(cookies) ? cookies : [])
    .filter((c) => String(c && c.domain).includes("teleai.com.cn"))
    .map((c) => c.name + "=" + c.value)
    .join("; ")
}

/**
 * 开窗等用户登录，直到抓到能查到额度的登录态。
 * 返回 { cookie, models }；超时/取消/关窗都会抛出带 cancelled 或 timeout 标记的错误。
 *
 * keepProfile=false 时用一次性 profile，登录完（不论成败）整个删掉，本机不留登录态。
 * 默认 true：留 profile 才能在 Cookie 快过期时无头续期，且下次开窗不用重新输账号。
 */
export async function signInWithBrowser({ browser, timeoutMs, startPort, signal, log, keepProfile = true, proxy = "", fetch: doFetch } = {}) {
  const say = typeof log === "function" ? log : () => {}
  const exe = findBrowser(browser)
  const port = await freePort(Number(startPort || process.env.TELEAI_LOGIN_PORT || 9333))
  const dir = dataDir()
  const keep = keepProfile !== false
  const profile = keep ? join(dir, "browser") : join(dir, "browser-" + Date.now())
  mkdirSync(profile, { recursive: true })

  say("浏览器：" + exe)
  say("要打开的页面：" + CONSOLE_PAGE)
  say("网络： " + proxyLabel(proxy))
  say("会弹出一个只给插件用的浏览器窗口，在里面登录天翼 AI 控制台，登录好就别动它。")

  const child = spawn(
    exe,
    [
      "--user-data-dir=" + profile,
      "--remote-debugging-port=" + String(port),
      "--remote-debugging-address=127.0.0.1",
      // 代理由插件的 browserProxy 选项决定，magpie 不向插件暴露它的选择。
      //   空         → 不加参数，跟随系统代理
      //   direct     → --no-proxy-server
      //   http://…   → --proxy-server=…
      ...proxyArgs(proxy),
      "--no-first-run",
      "--no-default-browser-check",
      CONSOLE_PAGE,
    ],
    { stdio: "ignore" },
  )
  let closed = false
  child.on("exit", () => {
    closed = true
  })
  child.on("error", () => {
    closed = true
  })

  const total = Number(timeoutMs || process.env.TELEAI_LOGIN_TIMEOUT || 10 * 60 * 1000)
  const deadline = Date.now() + total
  const probeDir = join(dir, "login-probe")
  let client = null
  let saved = null

  const giveUp = (error) => {
    try {
      rmSync(probeDir, { recursive: true, force: true })
    } catch {
      /* 没建过 */
    }
    if (!keep) {
      try {
        rmSync(profile, { recursive: true, force: true })
      } catch {
        /* 浏览器可能还占着，下次再说 */
      }
    }
    if (client) {
      Promise.resolve(client.send("Browser.close")).catch(() => {})
      client.close()
    }
    if (!closed) {
      try {
        child.kill()
      } catch {
        /* 已经退出 */
      }
    }
    throw error
  }

  try {
    const version = await waitDebugger(port, deadline)
    client = await cdpConnect(version.webSocketDebuggerUrl, deadline)

    // 每次开窗都清掉专用浏览器里的旧登录态（Cookie/localStorage/缓存全套），再重新导航到控制台页。
    // profile 里残留的旧 Cookie 会让页面停在半授权态、或让插件在你还没登录时就误判
    // "登录完成"直接关窗——看到的就是卡在授权、窗口一闪就没。
    // 清干净后每次都落在真正的登录页（手机号/账号登录）。
    try {
      // 挂到第一个页面级 target 上：删父域 Cookie 和重新导航都需要页面会话。
      const targets = await client.send("Target.getTargets")
      const pageTarget = targets && targets.targetInfos
        ? targets.targetInfos.find((t) => t.type === "page")
        : null
      let pageSession = ""
      if (pageTarget) {
        const attached = await client.send("Target.attachToTarget", {
          targetId: pageTarget.targetId,
          flatten: true,
        })
        pageSession = attached && attached.sessionId ? attached.sessionId : ""
      }
      // 实测（2026-12-09，本机 Edge）：Storage.clearDataForOrigin 会报 Internal error，
      // 真正可靠的是 Network.clearBrowserCookies（全清）。专用浏览器只用于 teleai 登录，全清无副作用。
      await client.send("Network.clearBrowserCookies", {}, pageSession).catch(() => {})
      await client.send("Network.clearBrowserCookies").catch(() => {}) // 兜底：不带会话的浏览器级调用
      let recheck = await client.send("Storage.getCookies")
      let stale = (recheck && recheck.cookies ? recheck.cookies : []).filter((c) =>
        String(c && c.domain).includes("teleai.com.cn"),
      )
      if (stale.length > 0) {
        // 全清后仍有残留（个别版本只认其中一种调用方式）就逐个删。
        for (const c of stale) {
          await client
            .send("Network.deleteCookies", { name: c.name, domain: c.domain, path: c.path }, pageSession)
            .catch(() => {})
        }
        recheck = await client.send("Storage.getCookies")
        stale = (recheck && recheck.cookies ? recheck.cookies : []).filter((c) =>
          String(c && c.domain).includes("teleai.com.cn"),
        )
      }
      say("已清掉旧登录态（剩 " + stale.length + " 个 teleai Cookie），重新打开控制台页…")
      if (pageSession) {
        await client.send("Page.enable", {}, pageSession).catch(() => {})
        await client.send("Page.navigate", { url: CONSOLE_PAGE }, pageSession).catch(() => {})
      } else {
        say("没挂上页面会话，请在窗口里手动按一次 F5。")
      }
    } catch (e) {
      say("清旧登录态时出了点问题（不拦登录）：" + (e && e.message ? e.message : e))
    }

    let last = ""
    let tries = 0
    while (Date.now() < deadline) {
      if (signal?.aborted) {
        const e = new Error("登录被取消")
        e.cancelled = true
        giveUp(e)
      }
      if (closed) {
        const e = new Error("浏览器被关掉了")
        e.cancelled = true
        giveUp(e)
      }
      let header = ""
      try {
        const out = await client.send("Storage.getCookies")
        header = cookieHeader(out && out.cookies)
      } catch {
        header = ""
      }
      if (header && header !== last) {
        last = header
        tries += 1
        say("读到 " + header.split("; ").length + " 个 Cookie，验证能不能查到额度…")
        try {
          const quota = await fetchQuota(header, { ttlMs: 0, dir: probeDir, fetch: doFetch })
          if (quota && Array.isArray(quota.models) && quota.models.length) {
            saved = { cookie: header, models: quota.models }
            break
          }
        } catch {
          say("还没登录好，等你登录…（第 " + tries + " 次检查）")
        }
      }
      await sleep(2000)
    }
    if (!saved) {
      const e = new Error("等了 " + Math.round(total / 60000) + " 分钟也没读到能查到额度的登录态")
      e.timeout = true
      giveUp(e)
    }
  } catch (e) {
    if (e && (e.cancelled || e.timeout)) throw e
    giveUp(e)
  }

  try {
    rmSync(probeDir, { recursive: true, force: true })
  } catch {
    /* 没建过 */
  }
  try {
    await client.send("Browser.close")
  } catch {
    /* 已经关了 */
  }
  client.close()
  if (!closed) {
    try {
      child.kill()
    } catch {
      /* 已经退出 */
    }
  }
  if (!keep) {
    // 关窗后 profile 还锁着几秒；删不掉不报错，下次开窗前会再试一次
    await sleep(300)
    try {
      rmSync(profile, { recursive: true, force: true })
    } catch {
      /* 留给下次 */
    }
    say("已删除这次用的一次性浏览器配置（没留登录态）")
  }
  say("✓ 登录态可用，浏览器已关闭")
  return saved
}
