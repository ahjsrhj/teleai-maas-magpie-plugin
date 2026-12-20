// 浏览器代理参数的单测：归一化、校验、Chromium 启动参数。

import assert from "node:assert/strict"
import { test } from "node:test"

import {
  maskProxy,
  networkLabel,
  normalizeNetwork,
  normalizeProxy,
  proxyArgs,
  proxyLabel,
  proxyProblem,
  withNetwork,
} from "../lib/proxy.mjs"

// ---------- 归一化 ----------

test("normalizeProxy：空与空白都是跟随系统", () => {
  assert.equal(normalizeProxy(""), "")
  assert.equal(normalizeProxy("   "), "")
  assert.equal(normalizeProxy(null), "")
  assert.equal(normalizeProxy(undefined), "")
})

test("normalizeProxy：direct 的几种写法", () => {
  for (const v of ["direct", "DIRECT", "none", "off", "直连", " direct "]) {
    assert.equal(normalizeProxy(v), "direct", v + " 应当归一成 direct")
  }
})

test("normalizeProxy：跟随系统的几种写法", () => {
  for (const v of ["system", "auto", "跟随系统", "系统代理"]) {
    assert.equal(normalizeProxy(v), "", v + " 应当归一成空")
  }
})

test("normalizeProxy：地址原样返回", () => {
  assert.equal(normalizeProxy("http://127.0.0.1:7890"), "http://127.0.0.1:7890")
  assert.equal(normalizeProxy("socks5://127.0.0.1:7890"), "socks5://127.0.0.1:7890")
  assert.equal(normalizeProxy("  http://a:1  "), "http://a:1")
})

// ---------- 校验 ----------

test("proxyProblem：空和 direct 都没问题", () => {
  assert.equal(proxyProblem(""), "")
  assert.equal(proxyProblem("direct"), "")
})

test("proxyProblem：三种合法 scheme", () => {
  assert.equal(proxyProblem("http://127.0.0.1:7890"), "")
  assert.equal(proxyProblem("https://127.0.0.1:7890"), "")
  assert.equal(proxyProblem("socks5://127.0.0.1:7890"), "")
  assert.equal(proxyProblem("socks5h://127.0.0.1:7890"), "")
})

test("proxyProblem：认不出的地址给一句人话", () => {
  assert.match(proxyProblem("garbage"), /http:\/\/host:port/)
  assert.match(proxyProblem("127.0.0.1:7890"), /读不出来/)
})

test("proxyProblem：不支持的 scheme 明确说", () => {
  assert.match(proxyProblem("socks4://127.0.0.1:1080"), /只支持 http/)
  assert.match(proxyProblem("ftp://127.0.0.1:21"), /只支持 http/)
})

test("proxyProblem：缺主机或端口都说清楚", () => {
  assert.match(proxyProblem("http://"), /没有主机名|读不出来/)
  assert.match(proxyProblem("http://127.0.0.1"), /没有端口/)
})

test("proxyProblem：带用户名密码也合法", () => {
  assert.equal(proxyProblem("http://user:pass@127.0.0.1:7890"), "")
})

// ---------- Chromium 参数 ----------

test("proxyArgs：跟随系统不加参数", () => {
  assert.deepEqual(proxyArgs(""), [])
  assert.deepEqual(proxyArgs("system"), [])
})

test("proxyArgs：direct 加 --no-proxy-server", () => {
  assert.deepEqual(proxyArgs("direct"), ["--no-proxy-server"])
})

test("proxyArgs：地址加 --proxy-server=", () => {
  assert.deepEqual(proxyArgs("http://127.0.0.1:7890"), ["--proxy-server=http://127.0.0.1:7890"])
  assert.deepEqual(proxyArgs("socks5://127.0.0.1:7890"), ["--proxy-server=socks5://127.0.0.1:7890"])
})

test("proxyArgs：写错的值不传，让浏览器正常起来", () => {
  assert.deepEqual(proxyArgs("garbage"), [])
  assert.deepEqual(proxyArgs("socks4://a:1"), [])
})

// ---------- 显示 ----------

test("proxyLabel：三种状态都有人话", () => {
  assert.equal(proxyLabel(""), "跟随系统代理")
  assert.equal(proxyLabel("direct"), "直连（不走代理）")
  assert.equal(proxyLabel("socks5://127.0.0.1:7890"), "socks5://127.0.0.1:7890")
})

test("maskProxy：有用户名密码就掩掉", () => {
  const masked = maskProxy("http://user:secret@127.0.0.1:7890")
  assert.ok(!masked.includes("secret"), "密码不该出现在日志里")
  assert.ok(masked.includes("127.0.0.1:7890"))
})

test("maskProxy：没有用户名密码就原样", () => {
  assert.equal(maskProxy("http://127.0.0.1:7890"), "http://127.0.0.1:7890")
  assert.equal(maskProxy("direct"), "direct")
  assert.equal(maskProxy(""), "")
})

test("normalizeNetwork：直连与走代理，缺省沿用走代理", () => {
  assert.equal(normalizeNetwork("direct"), "direct")
  assert.equal(normalizeNetwork("直连"), "direct")
  assert.equal(normalizeNetwork("proxy"), "proxy")
  assert.equal(normalizeNetwork("走代理"), "proxy")
  assert.equal(normalizeNetwork(""), "proxy")
  assert.equal(normalizeNetwork(undefined), "proxy")
})

test("networkLabel：两种网络都有人话", () => {
  assert.equal(networkLabel("direct"), "直连（不走代理）")
  assert.match(networkLabel("proxy"), /走代理/)
})

test("withNetwork：直连显式绕过代理，走代理保持 Magpie 原有行为", async () => {
  const seen = []
  const fake = async (url, init) => {
    seen.push({ url, init })
    return new Response("{}")
  }
  assert.equal(withNetwork("proxy", fake), fake)
  await withNetwork("direct", fake)("https://example.invalid", { method: "POST", headers: { a: "b" } })
  assert.equal(seen[0].init.proxy, "")
  assert.equal(seen[0].init.method, "POST")
  assert.equal(seen[0].init.headers.a, "b")
})
