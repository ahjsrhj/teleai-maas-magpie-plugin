import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, test } from "node:test"

// 每个测试文件是独立进程：把数据目录指到临时目录，不碰真实配置
const DATA = mkdtempSync(join(tmpdir(), "teleai-maas-test-"))
process.env.TELEAI_MAAS_DATA = DATA
// magpie 配置目录也要隔离：lib/options.mjs 会读它下面的 plugins.json / settings.json，
// 指向真实目录会让开发机上勾过的开关漏进测试（allowOverage 一开，额度用例就全绿得莫名其妙）。
const MAGPIE = mkdtempSync(join(tmpdir(), "teleai-maas-magpie-"))
process.env.MAGPIE_HOME = MAGPIE
const { default: teleai } = await import("../index.mjs")
const { writeConfig, readConfig } = await import("../lib/paths.mjs")

after(() => {
  for (const d of [DATA, MAGPIE]) {
    try {
      rmSync(d, { recursive: true, force: true })
    } catch {
      /* 删不掉也不影响测试结果 */
    }
  }
})

const KEY = "test-key-host"

const { accountConfig, writeAccountConfig } = await import("../lib/accounts.mjs")

/** 往当前测试账号写一份账号配置（新结构） */
function seedAccount(patch, key = KEY) {
  return writeAccountConfig(key, patch)
}

/** 读当前测试账号的配置 */
function accountOf(key = KEY) {
  return accountConfig(key)
}

/** 清掉整个 config.json（含所有账号） */
function clearConfigFile() {
  rmSync(join(DATA, "config.json"), { force: true })
}

/** 有的分支发 Headers 实例、有的发普通对象：统一取头 */
const hdr = (headers, name) => (typeof headers?.get === "function" ? headers.get(name) : headers?.[name])

/** 往额度缓存里塞一份读数（peekQuota 读的就是它） */
function seedQuota(models, at = Date.now()) {
  writeFileSync(join(DATA, "console-quota.json"), JSON.stringify({ at, models }))
}

const FULL_PACK = [
  { name: "Xing4.0-29B-A4B", init: 100, value: 99.9994, unit: "百万Tokens", paid: null },
  { name: "Xing4.1-Preview", init: 100, value: 99.9952, unit: "百万Tokens", paid: { init: 1000, value: 1000 } },
]
const EMPTY_PACK = [
  { name: "Xing4.0-29B-A4B", init: 100, value: 0, unit: "百万Tokens", paid: null },
]

/** 插件的 auth.usage() 结果 */
async function usageOf(input = {}, options = {}) {
  const made = await teleai(input, options)
  return made.auth.usage(async () => ({ type: "api", key: KEY }))
}

/** 换掉全局 fetch 后调 loader.fetch；fake 是替身上游 */
async function fetchWith(options, fake, init) {
  const made = await teleai({}, options)
  const loader = await made.auth.loader(async () => ({ type: "api", key: KEY }))
  const real = globalThis.fetch
  globalThis.fetch = fake
  try {
    return await loader.fetch(
      "https://example.invalid/chat/completions",
      init ?? {
        method: "POST",
        body: JSON.stringify({ model: "xing4.1-preview", messages: [{ role: "user", content: "hi" }] }),
      },
    )
  } finally {
    globalThis.fetch = real
  }
}

const ok = () => new Response(JSON.stringify({ id: "x" }), { status: 200, headers: { "content-type": "application/json" } })

test("config：声明供应商与 3 个对话 + 2 个生成 + 3 个视觉/OCR 模型", async () => {
  const made = await teleai()
  const cfg = {}
  await made.config(cfg)
  const p = cfg.provider["teleai-maas"]
  assert.equal(p.api, "https://api-maas.teleai.com.cn/v1")
  assert.equal(Object.keys(p.models).length, 8)
  assert.ok(p.models["xing4.1-preview"], "对话模型还在")
  assert.equal(p.models["Xing-Image2.0"].capabilities.output.image, true)
  assert.equal(p.models["Xing-Video2.1"].capabilities.output.video, true)
  // config 形态：OpenCode 只从 modalities 推输入/输出模态，缺了它生成模型会被当纯文本
  assert.deepEqual(p.models["Xing-Image2.0"].modalities.output, ["image"])
  assert.deepEqual(p.models["Xing-Video2.1"].modalities.output, ["video"])
  assert.deepEqual(p.models["Xing-Video2.1"].modalities.input, ["text", "image"])
})

test("provider.models：回一份带 capabilities 的完整目录（宿主据此认模态）", async () => {
  const made = await teleai()
  const listed = await made.provider.models({}, {})
  assert.equal(Object.keys(listed).length, 8)
  assert.equal(listed["Xing-Image2.0"].capabilities.output.image, true)
  assert.equal(listed["Xing-Video2.1"].capabilities.output.video, true)
  assert.equal(listed["Xing-Video2.1"].capabilities.input.image, true)
  assert.equal(listed["xing4.1-preview"].capabilities.input.text, true)
  assert.equal(listed["Xing-VL2.0"].capabilities.input.image, true, "视觉模型声明图片输入")
  assert.equal(listed["TeleOCR-Parse"].capabilities.output.text, true, "OCR 是 image→text 的伪对话模型")
  assert.equal(listed["TeleOCR-KIE"].capabilities.input.image, true)
})

test("config：模型声明会合并进已有 provider，不丢生成模型", async () => {
  const made = await teleai()
  const cfg = { provider: { "teleai-maas": { name: "旧名", models: { "xing4.1-preview": { id: "xing4.1-preview" } } } } }
  await made.config(cfg)
  const p = cfg.provider["teleai-maas"]
  assert.equal(p.name, "旧名", "已有字段不覆盖")
  assert.equal(p.models["xing4.1-preview"].id, "xing4.1-preview", "宿主已有的模型条目保留")
  assert.ok(p.models["Xing-Video2.1"], "新模型合并进来")
})

test("loader：换上 Bearer，模型名不动（已规范）", async () => {
  let seen
  const res = await fetchWith({}, async (url, init) => {
    seen = { url, auth: new Headers(init.headers).get("authorization"), model: JSON.parse(init.body).model }
    return ok()
  })
  assert.equal(res.status, 200)
  assert.equal(seen.auth, "Bearer " + KEY)
  assert.equal(seen.model, "Xing4.1-Preview", "改写上游认识的模型名")
  assert.equal(seen.url, "https://example.invalid/chat/completions")
})

test("loader：不认识模型直接 404，不打上游", async () => {
  let called = 0
  const res = await fetchWith(
    {},
    async () => {
      called += 1
      return ok()
    },
    { method: "POST", body: JSON.stringify({ model: "gpt-4o", messages: [] }) },
  )
  assert.equal(res.status, 404)
  assert.equal(called, 0)
  const body = await res.json()
  assert.match(body.error.message, /没有对话模型 gpt-4o/)
})

test("loader：上游 401 标成登录失效", async () => {
  const res = await fetchWith({}, async () => new Response("{}", { status: 401 }))
  assert.equal(res.status, 401)
  assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
})

test("额度：控制台还有余量时照常转发", async () => {
  seedQuota(FULL_PACK)
  const res = await fetchWith({}, async () => ok())
  assert.equal(res.status, 200)
})

test("额度：控制台显示用完了就 429，不打上游", async () => {
  seedQuota(EMPTY_PACK)
  let called = 0
  const res = await fetchWith({}, async () => {
    called += 1
    return ok()
  })
  assert.equal(res.status, 429)
  assert.equal(called, 0)
  const body = await res.json()
  assert.equal(body.error.code, "free_pack_exhausted")
})

test("额度：allowOverage 放行", async () => {
  seedQuota(EMPTY_PACK)
  const res = await fetchWith({ allowOverage: true }, async () => ok())
  assert.equal(res.status, 200)
})

test("额度：免费包用完但付费包还有 → 照常转发，不误判用完", async () => {
  seedQuota([{ name: "Xing4.1-Preview", init: 100, value: 0, unit: "百万Tokens", paid: { init: 1000, value: 977.0882 } }])
  const res = await fetchWith({}, async () => ok())
  assert.equal(res.status, 200)
})

test("usage：免费包见底但付费包有余量时不显示用完", async () => {
  seedQuota([{ name: "Xing4.1-Preview", init: 100, value: 0, unit: "百万Tokens", paid: { init: 1000, value: 977.0882 } }])
  seedAccount({ consoleCookie: "a=1", consoleSignedIn: true })
  const out = await usageOf()
  const x41 = out.windows[0]
  assert.ok(x41.remaining > 0, "付费包还有 977.0882，不该显示 0")
  assert.ok(x41.used < 100, "不该显示 100% 用完")
  assert.match(x41.display, /合计剩余 977\.0882 \/ 1,100/)
  clearConfigFile()
})

test("额度：读数过期就不拦（宁可放行也不误伤）", async () => {
  seedQuota(EMPTY_PACK, Date.now() - 10 * 60 * 1000)
  const res = await fetchWith({}, async () => ok())
  assert.equal(res.status, 200)
})

test("usage：没有 Cookie 时不编数，提示去登录", async () => {
  rmSync(join(DATA, "console-quota.json"), { force: true })
  clearConfigFile()
  const out = await usageOf()
  assert.deepEqual(out.windows, [])
  assert.match(out.plan, /只填了 API Key/, "提示补登控制台")
})

test("usage：有 Cookie 时报控制台每个模型的余量", async () => {
  seedQuota(FULL_PACK)
  seedAccount({ consoleCookie: "a=1", consoleSignedIn: true })
  const out = await usageOf()
  assert.equal(out.windows.length, 2)
  const x40 = out.windows.find((w) => w.name === "Xing4.0-29B-A4B")
  const x41 = out.windows.find((w) => w.name === "Xing4.1-Preview")
  assert.match(x40.display, /99\.9994 \/ 100 百万Tokens/)
  assert.match(x41.display, /付费 1,000 \/ 1,000/)
  assert.equal(x41.used, 0, "0.0048% 四舍五入到两位就是 0")
  assert.equal(x40.remaining, 100, "0.0006% 用掉的量四舍五入后余量仍是 100")
  assert.equal(out.windows[0].name, "Xing4.1-Preview", "用得多的窗口排前面，客户端只显示前几行时也看得见")
  clearConfigFile()
})

test("usage：生成模型的免费包（秒 / 张）也进面板，按原单位显示", async () => {
  seedQuota([
    { name: "Xing4.1-Preview", init: 100, value: 99.9, unit: "百万Tokens", paid: null },
    { name: "Xing-Video2.0", init: 1200, value: 1195, unit: "秒", paid: null },
    { name: "Xing-Image2.0", init: 1000, value: 983, unit: "张", paid: null },
  ])
  seedAccount({ consoleCookie: "a=1", consoleSignedIn: true })
  const out = await usageOf()
  assert.equal(out.windows.length, 3)
  const video = out.windows.find((w) => w.name === "Xing-Video2.0")
  const image = out.windows.find((w) => w.name === "Xing-Image2.0")
  assert.match(video.display, /1,195 \/ 1,200 秒/)
  assert.match(image.display, /983 \/ 1,000 张/)
  assert.equal(video.unit, "秒", "秒不是 token 口径，不能被换算成 tokens")
  assert.equal(video.limit, 1200)
  assert.equal(video.amount, 5, "已用量 = 总量 - 余量")
  assert.equal(image.amount, 17)
  clearConfigFile()
})

test("额度：生成模型的秒 / 张包用光不影响对话（token 闸不认这两个单位）", async () => {
  seedQuota([
    { name: "Xing-Video2.0", init: 1200, value: 0, unit: "秒", paid: null },
    { name: "Xing-Image2.0", init: 1000, value: 0, unit: "张", paid: null },
  ])
  const res = await fetchWith({}, async () => ok())
  assert.equal(res.status, 200, "秒 / 张见底不等于 tokens 见底，别误拦对话")
})

test("usage：API key only 登录（consoleSignedIn=false）不显示控制台额度", async () => {
  seedQuota(FULL_PACK)
  seedAccount({ consoleCookie: "a=1", consoleSignedIn: false })
  const out = await usageOf()
  assert.deepEqual(out.windows, [], "只填了 Key 就不该有控制台数据")
  assert.match(out.plan, /只填了 API Key/)
  clearConfigFile()
})

test("选项：第二个参数优先于 input.magpie 上的旧写法", async () => {
  seedQuota(FULL_PACK)
  seedAccount({ consoleCookie: "a=1", consoleSignedIn: true })
  const out = await usageOf({ magpie: { option: async (p, name) => (name === "consoleCookie" ? "from-magpie=1" : false) } })
  assert.equal(out.windows.length, 2, "有缓存就显示控制台读数")
  clearConfigFile()
})

test("选项：magpie.option 对没设的选项返回 false，不算设置过", async () => {
  rmSync(join(DATA, "console-quota.json"), { force: true })
  const out = await usageOf({ magpie: { option: async () => false } })
  assert.deepEqual(out.windows, [])
})

/** 直接调 loader，用 options.fetch 注入上游，命中生成路由 */
async function fetchGen(url, init, fake, options = {}) {
  // 图像接口需要 consoleAppId：默认给测试种一份；seedAppId:false 模拟手动贴 key 的登录
  if (options.seedAppId !== false) seedAccount({ consoleAppId: options.consoleAppId ?? "app-test" })
  const made = await teleai({}, { fetch: fake })
  const loader = await made.auth.loader(async () => ({ type: "api", key: KEY }))
  try {
    return await loader.fetch(url, init)
  } finally {
    if (options.seedAppId !== false) clearConfigFile()
  }
}

test("路由：/images/generations 走图像生成，不按对话模型 404", async () => {
  const fake = async (u, m) => {
    if (String(m.method).toUpperCase() === "POST" && u.includes("/aipaas/mllm/v1/aiGeneratedImage/multimodal")) {
      return new Response(
        JSON.stringify({ code: "10000", flag: 1, data: { status: 2, task_result: { out_image: ["/aipaas/lm/v1/f/a.png"] } } }),
        { headers: { "content-type": "application/json" } },
      )
    }
    return new Response("x", { status: 404 })
  }
  const res = await fetchGen(
    "https://api-maas.teleai.com.cn/v1/images/generations",
    { method: "POST", body: JSON.stringify({ model: "Xing-Image2.0", prompt: "猫", response_format: "url" }) },
    fake,
  )
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.data[0].url, "https://api-maas.teleai.com.cn/aipaas-file/lm/aipaas/lm/v1/f/a.png")
})

test("路由：/images/edits 明确报不支持", async () => {
  const res = await fetchGen(
    "https://api-maas.teleai.com.cn/v1/images/edits",
    { method: "POST", body: JSON.stringify({ prompt: "猫" }) },
    async () => new Response("x"),
  )
  assert.equal(res.status, 400)
  assert.equal((await res.json()).error.code, "unsupported_operation")
})

test("路由：POST /videos 建任务", async () => {
  const fake = async (u, m) => {
    if (String(m.method).toUpperCase() === "POST" && u.endsWith("/v1/services/aigc/video-generation/video-synthesis")) {
      return new Response(JSON.stringify({ output: { task_id: "t9", task_status: "PENDING" } }), {
        headers: { "content-type": "application/json" },
      })
    }
    return new Response("x", { status: 404 })
  }
  const res = await fetchGen(
    "https://api-maas.teleai.com.cn/v1/videos",
    { method: "POST", body: JSON.stringify({ model: "Xing-Video2.1", prompt: "海浪" }) },
    fake,
  )
  assert.equal(res.status, 200)
  assert.equal((await res.json()).id, "t9")
})

test("路由：生成路径 401 也要带 X-Magpie-Sign-In，宿主才会提示重新登录", async () => {
  const fake = async () => new Response(JSON.stringify({ message: "invalid token" }), { status: 401 })
  const res = await fetchGen(
    "https://api-maas.teleai.com.cn/v1/images/generations",
    { method: "POST", body: JSON.stringify({ model: "Xing-Image2.0", prompt: "猫" }) },
    fake,
  )
  assert.equal(res.status, 401)
  assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
})

/** 生成/理解类请求的公共 init：chat 形状 */
const chatInit = (model, messages = [{ role: "user", content: "hi" }]) => ({
  method: "POST",
  body: JSON.stringify({ model, messages }),
})

test("路由：Xing-VL2.0 改写到 telemm30b 端点，带 X-APP-ID，响应原样回", async () => {
  let seen = null
  const fake = async (u, m) => {
    seen = { url: String(u), method: String(m.method).toUpperCase(), headers: m.headers, body: JSON.parse(m.body) }
    return new Response(JSON.stringify({ object: "chat.completion", choices: [{ message: { role: "assistant", content: "是一只猫" } }] }), {
      headers: { "content-type": "application/json" },
    })
  }
  const res = await fetchGen("https://api-maas.teleai.com.cn/v1/chat/completions", chatInit("xing-vl2.0"), fake)
  assert.equal(res.status, 200)
  assert.equal((await res.json()).choices[0].message.content, "是一只猫")
  assert.equal(seen.url, "https://api-maas.teleai.com.cn/aipaas/mllm/v1/telemm30b/completions", "URL 换到 telemm30b")
  assert.equal(hdr(seen.headers, "x-app-id"), "app-test", "带上控制台的应用 ID")
  assert.equal(seen.body.model, "TeleAI/TeleMM", "上游认的模型名")
})

test("路由：TeleOCR-Parse 提交+轮询，结果包成 chat.completion", async () => {
  const fake = async (u, m) => {
    const method = String(m.method).toUpperCase()
    if (method === "POST" && String(u).endsWith("/aipaas/ocr/v1/xingchenOcr/multimodal")) {
      return new Response(JSON.stringify({ code: "10000", data: { requestId: "rq-9" } }), { headers: { "content-type": "application/json" } })
    }
    if (method === "GET" && String(u).includes("/aipaas/lm/v1/asyncResult/query")) {
      return new Response(JSON.stringify({ code: "10000", data: { status: 2, task_result: { words_result: [{ markdown: "# 发票" }] } } }), {
        headers: { "content-type": "application/json" },
      })
    }
    return new Response("x", { status: 404 })
  }
  const messages = [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,QUJD" } }] }]
  const res = await fetchGen("https://api-maas.teleai.com.cn/v1/chat/completions", chatInit("TeleOCR-Parse", messages), fake)
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.object, "chat.completion")
  assert.equal(body.model, "TeleOCR-Parse")
  assert.equal(body.choices[0].message.content, "# 发票")
})

test("路由：TeleOCR-KIE 同步返回字段，包成 chat.completion", async () => {
  const fake = async (u, m) => {
    if (String(m.method).toUpperCase() === "POST" && String(u).endsWith("/aipaas/ocr/v1/kie/ocr")) {
      return new Response(JSON.stringify({ code: "10000", data: { words_result: { 姓名: "李四" } } }), { headers: { "content-type": "application/json" } })
    }
    return new Response("x", { status: 404 })
  }
  const messages = [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://a/b.png" } }] }]
  const res = await fetchGen("https://api-maas.teleai.com.cn/v1/chat/completions", chatInit("TeleOCR-KIE", messages), fake)
  assert.equal(res.status, 200)
  assert.match((await res.json()).choices[0].message.content, /姓名：李四/)
})

test("路由：OCR 消息里没图就 400，不打上游", async () => {
  let called = 0
  const res = await fetchGen("https://api-maas.teleai.com.cn/v1/chat/completions", chatInit("TeleOCR-Parse"), async () => {
    called += 1
    return new Response("x")
  })
  assert.equal(res.status, 400)
  assert.equal((await res.json()).error.code, "missing_image")
  assert.equal(called, 0)
})

test("路由：没有 consoleAppId 时 VL / OCR 快速失败，不打上游", async () => {
  let called = 0
  const fake = async () => {
    called += 1
    return new Response("x")
  }
  const vl = await fetchGen("https://api-maas.teleai.com.cn/v1/chat/completions", chatInit("xing-vl2.0"), fake, { seedAppId: false })
  assert.equal(vl.status, 400)
  assert.equal((await vl.json()).error.code, "missing_app_id")
  assert.equal(called, 0)
})

test("额度：VL 的 token 包进求和——对话包空了但 VL 还有量时不误拦，VL 照常放行", async () => {
  seedQuota([
    { name: "Xing4.1-Preview", init: 100, value: 0, unit: "百万Tokens", paid: null },
    { name: "Xing-VL2.0", init: 100, value: 99, unit: "百万Tokens", paid: null },
  ])
  const fake = async () => new Response(JSON.stringify({ object: "chat.completion", choices: [] }), { headers: { "content-type": "application/json" } })
  const chat = await fetchWith({}, fake, chatInit("xing4.1-preview"))
  assert.equal(chat.status, 200, "VL 包还有量，token 求和不为 0，不误拦对话")
  const vl = await fetchGen("https://api-maas.teleai.com.cn/v1/chat/completions", chatInit("xing-vl2.0"), fake)
  assert.equal(vl.status, 200)
  rmSync(join(DATA, "console-quota.json"), { force: true })
})

test("额度：页/次单位的包不进 token 求和，OCR 包不会把对话误放行", async () => {
  // 文本包已用光，OCR 还剩 5000 页：token 求和只看文本包，该拦
  seedQuota([
    { name: "Xing4.1-Preview", init: 100, value: 0, unit: "百万Tokens", paid: null },
    { name: "TeleOCR-Parse", init: 5000, value: 5000, unit: "页", paid: null },
  ])
  const res = await fetchGen("https://api-maas.teleai.com.cn/v1/chat/completions", chatInit("xing4.1-preview"), async () =>
    new Response(JSON.stringify({ id: "x" }), { headers: { "content-type": "application/json" } }),
  )
  assert.equal(res.status, 429, "文本包 0、OCR 还有页，token 求和仍为 0，对话该拦")
  rmSync(join(DATA, "console-quota.json"), { force: true })
})

test("路由：config 里没有 consoleAppId 时图像请求快速失败，并给修复指引", async () => {
  let called = 0
  const res = await fetchGen(
    "https://api-maas.teleai.com.cn/v1/images/generations",
    { method: "POST", body: JSON.stringify({ model: "Xing-Image2.0", prompt: "猫" }) },
    async () => {
      called += 1
      return new Response("x")
    },
    { seedAppId: false },
  )
  assert.equal(res.status, 400)
  const body = await res.json()
  assert.equal(body.error.code, "missing_app_id")
  assert.match(body.error.message, /consoleAppId/)
  assert.match(body.error.message, /控制台登录/)
  assert.equal(called, 0, "缺 appId 就不该打上游")
})

test("路由：上游 403 code=10011013 映射成补 consoleAppId 的可操作报错", async () => {
  const fake = async () =>
    new Response(JSON.stringify({ code: "10011013", message: "该appid无访问权限", errorType: "REQUEST_REJECTED" }), { status: 403 })
  const res = await fetchGen(
    "https://api-maas.teleai.com.cn/v1/images/generations",
    { method: "POST", body: JSON.stringify({ model: "Xing-Image2.0", prompt: "猫" }) },
    fake,
  )
  assert.equal(res.status, 403)
  const body = await res.json()
  assert.equal(body.error.code, "missing_app_id")
  assert.match(body.error.message, /consoleAppId/)
  assert.match(body.error.message, /该appid无访问权限/)
})

test("路由：上游 401 code=10011008（key 与 appId 不匹配）给指引，且仍标重登头", async () => {
  const fake = async () =>
    new Response(JSON.stringify({ code: "10011008", message: "header [Authorization] appId 与 header appId 不一致" }), { status: 401 })
  const res = await fetchGen(
    "https://api-maas.teleai.com.cn/v1/images/generations",
    { method: "POST", body: JSON.stringify({ model: "Xing-Image2.0", prompt: "猫" }) },
    fake,
  )
  assert.equal(res.status, 401)
  const body = await res.json()
  assert.equal(body.error.code, "app_id_mismatch")
  assert.match(body.error.message, /consoleAppId/)
  assert.equal(res.headers.get("x-magpie-sign-in"), "expired", "重新登录正是修法之一，重登提示要保留")
})

test("登录：仅 API Key + 应用 ID 时两个都写进 config", async () => {
  clearConfigFile()
  const made = await teleai({}, { fetch: async () => new Response("{}", { status: 200 }) })
  const method = made.auth.methods.find((m) => String(m.label).startsWith("API key only"))
  assert.ok(method, "仅 API Key 的方法要还在")
  assert.ok(Array.isArray(method.prompts), "必须能填 Key（以及可选的应用 ID）")
  const out = await method.authorize({ apiKey: "k-live", appId: "app-123" })
  assert.equal(out.type, "success")
  const cfg = accountOf("k-live")
  assert.equal(cfg.consoleApiKey, "k-live")
  assert.equal(cfg.consoleAppId, "app-123")
  assert.equal(cfg.consoleSignedIn, false, "只填 Key 就是没登录控制台")
  clearConfigFile()
})

test("登录：仅 API Key 不填应用 ID 也能成功，且不写脏 appId", async () => {
  clearConfigFile()
  // 先给这个账号种一份 appId：同一个 Key 才算同一个账号
  seedAccount({ consoleAppId: "keep-me" }, "k-live")
  const made = await teleai({}, { fetch: async () => new Response("{}", { status: 200 }) })
  const method = made.auth.methods.find((m) => String(m.label).startsWith("API key only"))
  const out = await method.authorize({ apiKey: "k-live" })
  assert.equal(out.type, "success")
  const cfg = accountOf("k-live")
  assert.equal(cfg.consoleApiKey, "k-live")
  assert.equal(cfg.consoleAppId, "keep-me", "没填就保留原值，别清空也别乱写")
  assert.match(out.message, /应用 ID/, "要告诉用户生图还需要应用 ID")
  clearConfigFile()
})

test("登录：仅 API Key 的 Key 探不通就失败，不落盘", async () => {
  clearConfigFile()
  const made = await teleai({}, { fetch: async () => new Response("{}", { status: 401 }) })
  const method = made.auth.methods.find((m) => String(m.label).startsWith("API key only"))
  const out = await method.authorize({ apiKey: "k-dead" })
  assert.equal(out.type, "failed")
  assert.match(out.error, /401|403/)
  assert.equal(accountOf("k-dead").consoleApiKey, undefined, "校验失败不能存进去")
  clearConfigFile()
})

test("登录：仅 API Key 不给 Key 直接失败", async () => {
  const made = await teleai({}, {})
  const method = made.auth.methods.find((m) => String(m.label).startsWith("API key only"))
  const out = await method.authorize({})
  assert.equal(out.type, "failed")
  assert.match(out.error, /必填/)
})

test("登录：粘贴 Cookie 方法自己用 password 问 Key，宿主不会再补第三个输入框", async () => {
  const made = await teleai({}, {})
  const method = made.auth.methods.find((m) => String(m.label).includes("paste cookie"))
  assert.ok(method, "粘贴 Cookie 的登录方式要存在")
  assert.deepEqual(method.prompts.map((p) => p.key), ["network", "apiKey", "cookie"])
  assert.equal(method.prompts.find((p) => p.key === "apiKey").type, "password")
  assert.equal(typeof method.authorize, "function")
})

test("登录：仅 API Key 选直连会保存网络，校验和后续对话请求都绕过代理", async () => {
  clearConfigFile()
  const seen = []
  const made = await teleai({}, {
    fetch: async (url, init) => {
      seen.push({ url: String(url), init })
      return new Response("{}", { status: 200 })
    },
  })
  const method = made.auth.methods.find((m) => String(m.label).startsWith("API key only"))
  const out = await method.authorize({ apiKey: KEY, network: "direct" })
  assert.equal(out.type, "success")
  assert.equal(out.metadata.network, "direct")
  assert.equal(accountOf(KEY).network, "direct")
  assert.equal(seen[0].init.proxy, "", "登录校验要直连")

  const loader = await made.auth.loader(async () => ({ type: "api", key: KEY }))
  await loader.fetch("https://example.invalid/chat/completions", chatInit("xing4.1-preview"))
  assert.equal(seen.at(-1).init.proxy, "", "后续对话请求也要直连")
  clearConfigFile()
})

test("loader：旧账号没有 network 时保持 Magpie 代理，不写 proxy 字段", async () => {
  clearConfigFile()
  seedAccount({ consoleApiKey: KEY })
  const seen = []
  const made = await teleai({}, {
    fetch: async (url, init) => {
      seen.push({ url: String(url), init })
      return ok()
    },
  })
  const loader = await made.auth.loader(async () => ({ type: "api", key: KEY }))
  await loader.fetch("https://example.invalid/chat/completions", chatInit("xing4.1-preview"))
  assert.equal("proxy" in seen[0].init, false)
  clearConfigFile()
})

test("loader：直连账号的生成请求也绕过代理", async () => {
  clearConfigFile()
  seedAccount({ consoleAppId: "app-test", network: "direct" })
  let seen = null
  const fake = async (u, m) => {
    seen = m
    return new Response(
      JSON.stringify({ code: "10000", flag: 1, data: { status: 2, task_result: { out_image: ["/aipaas/lm/v1/f/a.png"] } } }),
      { headers: { "content-type": "application/json" } },
    )
  }
  const made = await teleai({}, { fetch: fake })
  const loader = await made.auth.loader(async () => ({ type: "api", key: KEY }))
  const res = await loader.fetch("https://api-maas.teleai.com.cn/v1/images/generations", {
    method: "POST",
    body: JSON.stringify({ model: "Xing-Image2.0", prompt: "猫", response_format: "url" }),
  })
  assert.equal(res.status, 200)
  assert.equal(seen.proxy, "")
  clearConfigFile()
})

test("usage：直连账号查控制台额度也绕过代理", async () => {
  clearConfigFile()
  seedAccount({ consoleCookie: "operToken=x", consoleSignedIn: true, network: "direct" })
  const seen = []
  const made = await teleai({}, {
    fetch: async (url, init) => {
      seen.push(init)
      return new Response(
        JSON.stringify({
          code: 200,
          data: { list: [{ websiteProdName: "Xing4.1-Preview", yuLiangList: [{ isFree: true, balanceInit: 10, balanceValue: 9, unitName: "百万Tokens" }] }] },
        }),
        { status: 200 },
      )
    },
  })
  await made.auth.usage(async () => ({ type: "api", key: KEY }))
  assert.equal(seen.length, 3)
  assert.ok(seen.every((init) => init.proxy === ""), "三个额度目录都要直连")
  clearConfigFile()
})
