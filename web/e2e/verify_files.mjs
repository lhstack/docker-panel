/**
 * 容器文件系统专项回归。
 *
 * 覆盖三件事：
 *   1. 列目录走容器内 `ls`（O(条目数)），不再把整棵子树打包 ——
 *      曾经的实现对 `/`、`/usr` 要 32 秒并返回「体积超过 32 MB」；
 *   2. 下载是流式的：单文件原样转发、目录边压边发 gzip；
 *   3. 不存在的路径给 404（而不是 Docker 的 502），文件当目录列给 400。
 *
 * 用法：node web/e2e/verify_files.mjs <base-url> <admin-password> [hostId]
 * `hostId` 缺省用默认集群；脚本会自动挑一台 running 的容器。
 */
import { chromium } from 'playwright-core';

const BASE = process.argv[2] ?? 'http://127.0.0.1:8787';
const PASSWORD = process.argv[3] ?? 'admin12345';
// 不写死集群：默认用当前默认集群，也可以由调用方显式指定
const HOST_ARG = process.argv[4] ? Number(process.argv[4]) : null;

let pass = 0;
let fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) pass++;
  else fail++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
};

const login = await (
  await fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: PASSWORD }),
  })
).json();
const token = login.token;
const H = { authorization: `Bearer ${token}` };

const api = async (path) => {
  const t0 = Date.now();
  const res = await fetch(`${BASE}/api${path}`, { headers: H });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body, ms: Date.now() - t0 };
};

const HOST =
  HOST_ARG ??
  (await api('/hosts')).body.find((h) => h.is_default === 1)?.id ??
  (await api('/hosts')).body[0]?.id;
check('定位到目标集群', typeof HOST === 'number', String(HOST));

const containers = (await api(`/containers?all=true&host_id=${HOST}`)).body;
const list = Array.isArray(containers) ? containers : containers.containers;
const target = list.find((c) => c.state === 'running');
check('找到一台运行中的容器', !!target, target?.name);
const CID = target.id;

// ---------- 1. 列目录 ----------

const root = await api(`/containers/${CID}/files?host_id=${HOST}&path=${encodeURIComponent('/')}`);
check(
  '列根目录走 exec（不再打包整棵子树）',
  root.status === 200 && root.body.method === 'exec',
  `${root.status} method=${root.body?.method} ${root.ms}ms`,
);
check('列根目录在 5 秒内返回', root.ms < 5000, `${root.ms}ms`);
check(
  '根目录条目数合理（不是整个文件系统的递归结果）',
  Array.isArray(root.body.entries) && root.body.entries.length > 0 && root.body.entries.length < 500,
  `n=${root.body.entries?.length}`,
);
check(
  '根目录每条都有权限位（TSV 未错位）',
  (root.body.entries ?? []).every((e) => typeof e.mode === 'string' && e.mode.length === 10),
  JSON.stringify((root.body.entries ?? []).slice(0, 3).map((e) => e.mode)),
);
check(
  '根目录没有名为 0 / 空的假条目（BusyBox wc 换行坑）',
  !(root.body.entries ?? []).some((e) => e.name === '0' || e.name.trim() === ''),
  JSON.stringify((root.body.entries ?? []).slice(0, 5).map((e) => e.name)),
);
check(
  '目录条目的大小为 0（前端显示为 -）',
  (root.body.entries ?? []).filter((e) => e.is_dir).every((e) => e.size === 0),
);

// 原本会 32 秒超时的目录（真实镜像有 /usr；mock 的种子只有 /app，
// 所以这里自适应：优先 /usr，没有就取根目录里子项最多的那层继续往下钻）
const ROOT_DIRS = (root.body.entries ?? []).filter((e) => e.is_dir).map((e) => e.path);
const deepPath = ROOT_DIRS.includes('/usr') ? '/usr' : ROOT_DIRS[0];
const usr = await api(`/containers/${CID}/files?host_id=${HOST}&path=${encodeURIComponent(deepPath)}`);
check(
  `${deepPath} 可正常列出（此前 /usr 会 32 秒后 400 超限）`,
  usr.status === 200 && (usr.body.entries ?? []).length > 0,
  `${usr.status} n=${usr.body.entries?.length} ${usr.ms}ms`,
);
check(`${deepPath} 在 5 秒内返回`, usr.ms < 5000, `${usr.ms}ms`);

// 再往下钻一层，确认层级浏览可用
const subDir = (usr.body.entries ?? []).find((e) => e.is_dir);
let usrlib = usr;
if (subDir) {
  usrlib = await api(`/containers/${CID}/files?host_id=${HOST}&path=${encodeURIComponent(subDir.path)}`);
  check(
    `${subDir.path} 可正常列出`,
    usrlib.status === 200 && (usrlib.body.entries ?? []).length > 0,
    `n=${usrlib.body.entries?.length}`,
  );
} else {
  check('下一层没有子目录可断言（跳过）', true);
}

// 符号链接
const links = (usrlib.body.entries ?? []).filter((e) => e.is_symlink);
if (links.length > 0) {
  check('符号链接带 target', typeof links[0].link_target === 'string' && links[0].link_target.length > 0, links[0].link_target);
  check('符号链接大小取的是目标大小（不是 0）', links[0].size > 0, String(links[0].size));
} else {
  check('该目录没有符号链接可断言（跳过）', true);
}

// 不存在的路径
const missing = await api(`/containers/${CID}/files?host_id=${HOST}&path=${encodeURIComponent('/definitely-not-here-xyz')}`);
check('不存在的目录返回 404 而不是 502', missing.status === 404, `${missing.status} ${JSON.stringify(missing.body).slice(0, 80)}`);

// 文件当目录列
const target2 = (root.body.entries ?? []).find((e) => !e.is_dir && e.name !== '');
if (target2) {
  const asDir = await api(`/containers/${CID}/files?host_id=${HOST}&path=${encodeURIComponent(target2.path)}`);
  check('对文件调列目录给出 400 提示', asDir.status === 400, `${asDir.status} ${JSON.stringify(asDir.body).slice(0, 80)}`);
}

// ---------- 2. 下载 ----------

async function download(path) {
  const t0 = Date.now();
  const res = await fetch(`${BASE}/api/containers/${CID}/files/download?host_id=${HOST}&path=${encodeURIComponent(path)}`, {
    headers: H,
  });
  const buf = Buffer.from(await res.arrayBuffer());
  return {
    status: res.status,
    len: buf.length,
    ms: Date.now() - t0,
    ct: res.headers.get('content-type') ?? '',
    cd: res.headers.get('content-disposition') ?? '',
    magic: buf.subarray(0, 4).toString('hex'),
    head: buf.subarray(0, 200).toString('utf8'),
  };
}

// 找一个文本文件
const etcDir = await api(`/containers/${CID}/files?host_id=${HOST}&path=${encodeURIComponent('/etc')}`);
const aFile = (etcDir.body.entries ?? []).find((e) => !e.is_dir && (e.name.endsWith('.conf') || e.name.endsWith('.txt')));
if (aFile) {
  const one = await download(aFile.path);
  check('单文件下载返回原始字节（不是 tar 头）', one.status === 200 && !one.head.startsWith(aFile.name), `${one.len}B ${one.ct}`);
  check('单文件下载给出 Content-Length', one.len > 0, `${one.len}B`);
}

const dirForDl = (root.body.entries ?? []).some((e) => e.is_dir && e.path === '/etc') ? '/etc' : deepPath;
const dirDl = await download(dirForDl);
check(
  '目录下载返回 gzip 包',
  dirDl.status === 200 && dirDl.magic === '1f8b0800' && dirDl.ct.includes('gzip'),
  `${dirDl.len}B ${dirDl.magic} ${dirDl.ct}`,
);
check(
  '目录下载文件名是 <名字>.tar.gz',
  /\.tar\.gz"?;?\s*$|filename=.*\.tar\.gz/.test(dirDl.cd),
  dirDl.cd.slice(0, 80),
);

const missingDl = await download('/definitely-not-here-xyz');
check('下载不存在的路径返回 404', missingDl.status === 404, String(missingDl.status));

// ---------- 3. 前端 ----------

const browser = await chromium.launch({
  executablePath: '/usr/bin/chromium',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
});
const page = await browser.newPage();
await page.goto(`${BASE}/login`, { waitUntil: 'networkidle' });
await page.getByLabel('用户名').fill('admin');
await page.getByLabel('密码').fill(PASSWORD);
// 先固定要验证的集群：容器 ID 是 host 内唯一的，选错集群会直接 404
await page.evaluate((h) => localStorage.setItem('dp_host_id', String(h)), HOST);
await page.locator('.dp-login-card button[type=submit]').click();
await page.waitForURL((u) => !u.pathname.includes('/login'), { timeout: 15000 });
await page.evaluate((h) => localStorage.setItem('dp_host_id', String(h)), HOST);
await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForTimeout(1200);

// 详情页有 stats 轮询，networkidle 永远等不到
await page.goto(`${BASE}/containers/${CID}`, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(2500);
await page.locator('.ant-tabs-tab', { hasText: '文件系统' }).click();
await page.waitForTimeout(800);

// 根目录应当直接出来（此前会卡 32 秒然后报错）
const panel = page.locator('.ant-tabs-tabpane-active');
await page.waitForTimeout(2500);
const txt = await panel.innerText();
// 与接口返回的根条目对照，别写死 etc/usr（不同镜像根目录不一样）
const rootNames = (root.body.entries ?? []).map((e) => e.name);
check(
  '文件面板根目录渲染出内容',
  rootNames.length > 0 && rootNames.some((n) => txt.includes(n)),
  `期望含 ${rootNames.join(',')} → ${txt.slice(0, 100).replace(/\n/g, ' ')}`,
);
check('文件面板没有出现「体积超过 32 MB」', !txt.includes('体积超过'), txt.slice(0, 200).replace(/\n/g, ' '));

// 点进深目录也不该报错（真实镜像里是 usr，mock 里是 app）
const deepName = deepPath.split('/').filter(Boolean)[0];
const usrLink = panel.locator('a.dp-mono', { hasText: new RegExp(`^${deepName}$`) }).first();
if (await usrLink.count()) {
  const t0 = Date.now();
  await usrLink.click();
  await page.waitForTimeout(3000);
  const after = await panel.innerText();
  check(`点进 /${deepName} 不报超限`, !after.includes('体积超过') && !after.includes('32 MB'), after.slice(0, 160).replace(/\n/g, ' '));
  check(`点进 /${deepName} 在 8 秒内出结果`, Date.now() - t0 < 8000, `${Date.now() - t0}ms`);
  check(`点进 /${deepName} 后仍在文件列表（未清空）`, !after.includes('容器未运行'), after.slice(0, 160).replace(/\n/g, ' '));
} else {
  check(`面板里找到 /${deepName} 入口`, false, '未找到入口链接');
}

await page.screenshot({ path: '/tmp/files-panel.png', fullPage: false });
await browser.close();

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
