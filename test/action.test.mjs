// 卡片操作：没登录控制台时挂「登录控制台取额度」按钮，点了只补这个账号的 Cookie。

import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, test } from "node:test"

const DATA = mkdtempSync(join(tmpdir(), "teleai-action-"))
process.env.TELEAI_MAAS_DATA = DATA
const MAGPIE = mkdtempSync(join(tmpdir(), "teleai-action-magpie-"))
process.env.MAGPIE_HOME = MAGPIE

after(() => {
  for (const d of [DATA, MAGPIE]) {
    try {
      rmSync(d, { recursive: true, force: true })
    } catch {
      /* 清不掉就算了 */
    }
  }
})

const { default: teleai } = await import("../index.mjs")
const { accountConfig, writeAccountConfig } = await import("../lib/accounts.mjs")

const KEY = "sk-action-test-1111222233334444"

const okJson = (payload, status = 200) =>
  new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } })

function reset() {
  rmSync(join(DATA, "config.json"), { force: true })
  rmSync(join(DATA, "console-quota.json"), { force: true })
}

/** 宿主带 cardActions 的样子 */
const host = (cardActions = true) => ({ magpie: { cardActions } })

/** 控制台额度接口的回包 */
const quotaPage = (models) => ({
  code: 200,
  data: {
    list: models.map((m) => ({
      websiteProdName: m.name,
      yuLiangList: [{ isFree: true, balanceInit: m.init, balanceValue: m.value, unitName: m.unit || "百万Tokens" }],
    })),
  },
})

// ---------- usage 里的 actions ----------

test("usage：没登录控制台 + 宿主支持操作 → 挂「登录控制台取额度」", async () => {
  reset()
  const made = await teleai(host(true), {})
  const out = await made.auth.usage(async () => ({ type: "api", key: KEY }))
  assert.ok(Array.isArray(out.actions), "应当有 actions")
  assert.equal(out.actions.length, 1)
  assert.equal(out.actions[0].id, "console-signin")
  assert.ok(out.actions[0].label, "要有 label，否则 magpie 会丢掉这个操作")
  assert.ok(out.actions[0].labels?.zh, "要有中文标签")
  assert.match(out.plan, /只填了 API Key/)
  reset()
})

test("usage：宿主不支持操作（老 magpie）→ 不写 actions", async () => {
  reset()
  const made = await teleai({}, {}) // 没有 input.magpie
  const out = await made.auth.usage(async () => ({ type: "api", key: KEY }))
  assert.equal("actions" in out, false, "老宿主不该看到 actions")
  reset()
})

test("usage：cardActions 为 false 时也不写", async () => {
  reset()
  const made = await teleai(host(false), {})
  const out = await made.auth.usage(async () => ({ type: "api", key: KEY }))
  assert.equal("actions" in out, false)
  reset()
})

test("usage：已经登录过控制台 → 不再挂按钮", async () => {
  reset()
  writeAccountConfig(KEY, { consoleCookie: "operToken=x", consoleSignedIn: true })
  const made = await teleai(host(true), {})
  const out = await made.auth.usage(async () => ({ type: "api", key: KEY }))
  assert.equal("actions" in out, false, "登录了就不该再提示登录")
  reset()
})

test("usage：没有 Key 时不挂按钮", async () => {
  reset()
  const made = await teleai(host(true), {})
  const out = await made.auth.usage(async () => null)
  assert.equal("actions" in out, false, "没有账号就没有可补的额度")
  reset()
})

test("usage：额度读到了但没登录 → 仍然挂按钮（让用户能补）", async () => {
  reset()
  // 种一份缓存，但账号没标记登录
  const { writeFileSync } = await import("node:fs")
  writeFileSync(
    join(DATA, "console-quota.json"),
    JSON.stringify({ at: Date.now(), models: [{ name: "Xing4.1-Preview", init: 100, value: 90, unit: "百万Tokens", paid: null }] }),
  )
  const made = await teleai(host(true), {})
  const out = await made.auth.usage(async () => ({ type: "api", key: KEY }))
  // 没登录控制台时 consoleQuota 直接返回 null，所以窗口是空的
  assert.deepEqual(out.windows, [])
  assert.ok(out.actions, "仍然要能补登")
  reset()
})

// ---------- action 钩子 ----------

test("action：未知 id 时给一句人话，不崩", async () => {
  reset()
  const made = await teleai(host(true), {})
  const out = await made.auth.action(async () => ({ type: "api", key: KEY }), "teleai-maas", { id: "nope" })
  assert.match(out.message, /未知操作/)
  reset()
})

test("action：没有 Key 时明确说补不了", async () => {
  reset()
  const made = await teleai(host(true), {})
  const out = await made.auth.action(async () => null, "teleai-maas", { id: "console-signin" })
  assert.match(out.message, /没有 API Key/)
  reset()
})

test("action：action 钩子存在且签名正确", async () => {
  const made = await teleai(host(true), {})
  assert.equal(typeof made.auth.action, "function")
  // 第三个参数带默认值，所以 length 是 2；调用时仍能收到 { id, signal }
  assert.ok(made.auth.action.length >= 2)
})

test("action：只补 Cookie 与登录标记，不碰这个账号的 Key 与 appId", async () => {
  reset()
  writeAccountConfig(KEY, { consoleApiKey: KEY, consoleAppId: "app-keep", consoleApp: "magpie" })
  // 注入替身：绝不开真浏览器
  const made = await teleai(host(true), {
    browserSignIn: async () => {
      throw new Error("用户取消了登录")
    },
  })

  const out = await made.auth.action(async () => ({ type: "api", key: KEY }), "teleai-maas", { id: "console-signin" })
  assert.match(out.message, /失败|取消/, "应当报告失败原因")

  const cfg = accountConfig(KEY)
  assert.equal(cfg.consoleAppId, "app-keep", "失败不该动 appId")
  assert.equal(cfg.consoleApiKey, KEY, "失败不该动 Key")
  reset()
})

test("action：补登成功时写入 Cookie 与登录标记", async () => {
  reset()
  writeAccountConfig(KEY, { consoleApiKey: KEY, consoleAppId: "app-keep" })
  const made = await teleai(host(true), {
    browserSignIn: async () => ({ cookie: "operToken=stub" }),
    fetch: async () => okJson(quotaPage([{ name: "Xing4.1-Preview", init: 100, value: 90 }])),
  })

  const out = await made.auth.action(async () => ({ type: "api", key: KEY }), "teleai-maas", { id: "console-signin" })
  assert.match(out.message, /已补上控制台登录/)

  const cfg = accountConfig(KEY)
  assert.equal(cfg.consoleCookie, "operToken=stub")
  assert.equal(cfg.consoleSignedIn, true)
  assert.equal(cfg.consoleAppId, "app-keep", "补登不该动 appId")
  reset()
})

test("action：账号选直连时补登浏览器和额度请求都直连", async () => {
  reset()
  writeAccountConfig(KEY, { consoleApiKey: KEY, network: "direct" })
  let launch = null
  const seen = []
  const made = await teleai(host(true), {
    browserSignIn: async (options) => {
      launch = options
      return { cookie: "operToken=direct" }
    },
    fetch: async (url, init) => {
      seen.push(init)
      return okJson(quotaPage([{ name: "Xing4.1-Preview", init: 10, value: 9 }]))
    },
  })
  const out = await made.auth.action(async () => ({ type: "api", key: KEY }), "teleai-maas", { id: "console-signin" })
  assert.match(out.message, /已补上控制台登录/)
  assert.equal(launch.proxy, "direct")
  assert.equal(typeof launch.fetch, "function")
  assert.ok(seen.every((init) => init.proxy === ""))
  reset()
})

// ---------- 多账号隔离 ----------

test("action：补登只写被点那个账号，别的账号不受影响", async () => {
  reset()
  const KEY_B = "sk-action-test-9999888877776666"
  writeAccountConfig(KEY, { consoleApiKey: KEY })
  writeAccountConfig(KEY_B, { consoleCookie: "operToken=B", consoleSignedIn: true })

  const made = await teleai(host(true), {
    browserSignIn: async () => ({ cookie: "operToken=A" }),
    fetch: async () => okJson(quotaPage([{ name: "M", init: 10, value: 5 }])),
  })
  // 点的是 KEY 那个账号
  await made.auth.action(async () => ({ type: "api", key: KEY }), "teleai-maas", { id: "console-signin" })

  assert.equal(accountConfig(KEY).consoleCookie, "operToken=A", "被点的账号要写上")
  assert.equal(accountConfig(KEY_B).consoleCookie, "operToken=B", "别的账号不能动")
  assert.equal(accountConfig(KEY_B).consoleSignedIn, true)
  reset()
})
