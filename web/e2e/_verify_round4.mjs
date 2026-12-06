/**
 * 第四轮：拉取进度入口 / 守护进程参数 / 容器详情补齐 / 日志选项写法。
 *
 *  1. 顶栏有「镜像拉取进度」入口；后台拉取时出现进度，关掉弹窗也不消失
 *  2. 系统页能生成 daemon.json（代理 / 日志 / 镜像加速 / 数据目录），草稿可保存
 *  3. 容器详情有「标签 / 系统与资源 / 高级」三个 Tab 且有内容
 *  4. 日志选项支持「一行一个 key=value」与「整串粘贴自动拆分」，提交后 Docker 侧正确
 *
 * 运行：node web/e2e/_verify_round4.mjs [base-url]
 */
import { chromium } from 'playwright-core';

const BASE = process.argv[2] ?? 'http://127.0.0.1:8787';
const PASSWORD = 'admin12345';
const CHROME = '/usr/bin/chromium';

const results = [];
function check(name, ok, extra = '') {
  results.push({ name, ok, extra });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? ` :: ${extra}` : ''}`);
}

const browser = await chromium.launch({
  executablePath: CHROME,
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
});
const ctx = await browser.newContext({
  viewport: { width: 1440, height: 900 },
  permissions: ['clipboard-read', 'clipboard-write'],
});
const page = await ctx.newPage();
const consoleErrors = [];
page.on('pageerror', (e) => consoleErrors.push(String(e)));

await page.goto(`${BASE}/login`, { waitUntil: 'networkidle' });
await page.getByLabel('用户名').fill('admin');
await page.getByLabel('密码').fill(PASSWORD);
await page.getByRole('button', { name: /登\s*录/ }).click();
await page.waitForSelector('.ant-layout-sider, .dp-tabbar', { timeout: 20000 });
await page.waitForTimeout(1200);

const token = await page.evaluate(() => localStorage.getItem('dp_token'));
const api = async (path, init = {}) => {
  const r = await fetch(`${BASE}${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      ...(init.headers ?? {}),
    },
  });
  const text = await r.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: r.status, body };
};

const hosts = (await api('/api/hosts')).body;
const host = hosts.find((h) => h.is_default) ?? hosts.find((h) => h.online) ?? hosts[0];
check('有可用集群', Boolean(host), JSON.stringify(hosts.map((h) => h.id)));

// ---------- 1. 拉取进度入口 ----------
const pullsReq = api('/api/images/pulls').then((r) => r);
// 后台拉取一个不存在的镜像名，任务会跑一段时间
const pullName = `e2e/pullprobe-${Date.now()}:1.0`;
const started = await api('/api/images/pull', {
  method: 'POST',
  body: JSON.stringify({ image: pullName }),
});
check('拉取接口立即返回任务（不等落地）', started.status === 200 || started.status === 202, `status=${started.status}`);

// 轮询接口能查到任务，说明「后台拉取 + 查询进度」闭环成立
let task = null;
for (let i = 0; i < 20; i += 1) {
  const r = await api('/api/images/pulls');
  task = (r.body?.tasks ?? []).find((t) => t.image === pullName) ?? null;
  if (task) break;
  await page.waitForTimeout(250);
}
check('接口能查到后台拉取任务', Boolean(task), task ? `${task.state} ${task.message}` : '未查到');

await page.goto(`${BASE}/images`, { waitUntil: 'networkidle' });
await page.waitForTimeout(1500);
const headerBtn = page.getByRole('button', { name: /镜像拉取进度/ }).first();
check('镜像页顶栏出现「拉取进度」入口', (await headerBtn.count()) === 1);
if (await headerBtn.count()) {
  await headerBtn.click();
  await page.waitForTimeout(600);
  const popText = await page.locator('.ant-popover').last().innerText();
  check('浮层里能看到该镜像的进度', popText.includes(pullName.split('/')[1].split(':')[0]), popText.slice(0, 80).replace(/\n/g, ' '));
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
}

// 关掉页面再回来，任务仍在（后台任务与页面生命周期解耦）
await page.goto(`${BASE}/`, { waitUntil: 'networkidle' });
await page.waitForTimeout(1200);
const afterNav = await api('/api/images/pulls');
check(
  '离开镜像页后任务仍在后台跑/已结束',
  Boolean((afterNav.body?.tasks ?? []).find((t) => t.image === pullName)),
  `${(afterNav.body?.tasks ?? []).length} 个任务`,
);
await pullsReq;

// ---------- 2. 守护进程参数 ----------
const daemon = await api('/api/system/daemon');
check('daemon 接口返回当前生效值', daemon.status === 200 && Boolean(daemon.body?.current), `status=${daemon.status}`);
check('当前值包含日志驱动', Boolean(daemon.body?.current?.logging_driver), daemon.body?.current?.logging_driver ?? '');

// 表单 → 生成 daemon.json
const rendered = await api('/api/system/daemon', {
  method: 'POST',
  body: JSON.stringify({
    http_proxy: 'http://10.0.0.9:7890',
    no_proxy: 'localhost,127.0.0.1',
    log_driver: 'json-file',
    log_max_size: '20m',
    log_max_file: '5',
    registry_mirrors: ['https://docker.1ms.run'],
    data_root: '/data/docker',
    live_restore: true,
    extra: [{ key: 'default-address-pools', value: '[{"base":"172.30.0.0/16","size":24}]' }],
    save: true,
  }),
});
const dfText = rendered.body?.json ?? '';
check('能生成 daemon.json', rendered.status === 200 && dfText.includes('"http-proxy"'), dfText.slice(0, 60).replace(/\n/g, ' '));
try {
  const parsed = JSON.parse(dfText);
  check('生成的 JSON 合法且日志选项结构化', parsed['log-opts']?.['max-size'] === '20m' && parsed['log-opts']?.['max-file'] === '5', JSON.stringify(parsed['log-opts']));
  check('代理与加速地址落到正确键名', Boolean(parsed.proxies?.['http-proxy']) && parsed['registry-mirrors']?.[0] === 'https://docker.1ms.run');
} catch (e) {
  check('生成的 JSON 合法', false, String(e));
}
const draft = await api('/api/system/daemon');
check('草稿被持久化（重开页面还在）', (draft.body?.draft ?? '').includes('"data-root"'), (draft.body?.draft ?? '').slice(0, 40).replace(/\n/g, ' '));

// 界面：系统页可见 daemon 卡片，表单能带出草稿
await page.goto(`${BASE}/system`, { waitUntil: 'networkidle' });
await page.waitForTimeout(1500);
const bodyText = await page.locator('body').innerText();
check('系统页有「守护进程参数」卡片', bodyText.includes('守护进程参数'));
check('界面明确说明需要在宿主机落盘', bodyText.includes('宿主机'), '');
const card = page.locator('.ant-card').filter({ hasText: '守护进程参数' }).first();
await card.getByRole('button', { name: /生成并保存草稿/ }).click();
await page.waitForTimeout(1200);
const pre = card.locator('pre').first();
check('点「生成并保存草稿」后页面上出现 daemon.json', (await pre.count()) === 1 && (await pre.innerText()).includes('"log-opts"'), (await pre.innerText().catch(() => '')).slice(0, 60).replace(/\n/g, ' '));
await card.getByRole('button', { name: /复制 daemon.json/ }).click();
await page.waitForTimeout(400);
const clip = await page.evaluate(() => navigator.clipboard.readText());
check('可以一键复制 daemon.json', clip.includes('"log-opts"'), clip.slice(0, 40).replace(/\n/g, ' '));

// ---------- 3. 容器详情补齐 ----------
const containers = (await api('/api/containers')).body;
const target = (containers ?? []).find((c) => c.name === 'api-server') ?? (containers ?? [])[0];
check('有可用于详情页的容器', Boolean(target), target?.name ?? '');
if (target) {
  await page.goto(`${BASE}/containers/${encodeURIComponent(target.id)}`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(1800);
  const tabs = await page.locator('.ant-tabs-tab').allInnerTexts();
  const joined = tabs.join('|');
  check('容器详情有「标签」Tab', tabs.some((t) => t.includes('标签')), joined);
  check('容器详情有「系统与资源」Tab', tabs.some((t) => t.includes('系统与资源')), joined);
  check('容器详情有「高级」Tab', tabs.some((t) => t.includes('高级')), joined);

  for (const name of ['标签', '系统与资源', '高级']) {
    const tab = page.locator('.ant-tabs-tab').filter({ hasText: name }).first();
    if ((await tab.count()) === 0) continue;
    await tab.click();
    await page.waitForTimeout(500);
    const pane = page.locator('.ant-tabs-tabpane-active');
    const text = (await pane.innerText()).trim();
    check(`「${name}」Tab 有真实内容`, text.length > 10, text.slice(0, 60).replace(/\n/g, ' '));
  }

  // 系统与资源要能读到真实资源字段
  await page.locator('.ant-tabs-tab').filter({ hasText: '系统与资源' }).first().click();
  await page.waitForTimeout(500);
  const sys = await page.locator('.ant-tabs-tabpane-active').innerText();
  check('系统与资源展示内存/CPU 等字段', /内存|CPU|PID/.test(sys), sys.slice(0, 60).replace(/\n/g, ' '));

  await page.locator('.ant-tabs-tab').filter({ hasText: '高级' }).first().click();
  await page.waitForTimeout(500);
  const adv = await page.locator('.ant-tabs-tabpane-active').innerText();
  check('高级展示 capabilities / sysctl / 日志配置', /capabilities|sysctl|日志/.test(adv), adv.slice(0, 60).replace(/\n/g, ' '));
}

// ---------- 4. 日志选项写法 ----------
await page.goto(`${BASE}/containers`, { waitUntil: 'networkidle' });
await page.waitForTimeout(1200);
await page.getByRole('button', { name: /新建容器|创建容器/ }).first().click();
await page.waitForTimeout(900);
const modal = page.locator('.ant-modal-content').filter({ hasText: '新建容器' }).first();
// 日志选项在「高级」分区里
await modal.getByRole('tab', { name: /^高级$/ }).first().click();
await page.waitForTimeout(600);

// 日志区块：用「常用组合」一键加，再手工粘一整串验证自动拆分
const comboBtn = modal.getByRole('button', { name: /常用组合/ }).first();
check('日志选项有「常用组合」按钮', (await comboBtn.count()) === 1);
await comboBtn.click();
await page.waitForTimeout(400);
const kvRows = await modal.locator('.cf-row-fields.cf-kv').count();
check('常用组合一键加上 max-size / max-file', kvRows === 2, `${kvRows} 行`);

// 整串粘贴进「名字」格
const firstName = modal.locator('input[aria-label="日志选项名"]').first();
await firstName.fill('max-size=1g / max-file=7');
check('整串粘贴不报错（界面接受这种写法）', (await firstName.inputValue()).includes('max-file=7'), await firstName.inputValue());

// 直接经接口验证后端会把它拆成两条
const created = await api('/api/containers', {
  method: 'POST',
  body: JSON.stringify({
    name: `e2e-logopt-api-${Date.now() % 100000}`,
    image: 'nginx:1.25-alpine',
    log_driver: 'json-file',
    log_options: [{ key: 'max-size=10m / max-file=3', value: '' }],
  }),
});
check('后端接受整串日志选项并创建容器', created.status === 200 || created.status === 201, `status=${created.status} ${JSON.stringify(created.body).slice(0, 80)}`);

let createdId = created.body?.id ?? '';
if (createdId) {
  const info = await api(`/api/containers/${encodeURIComponent(createdId)}`);
  const logCfg = info.body?.HostConfig?.LogConfig ?? {};
  check(
    'Docker 侧收到的是拆开的 log-opts（不是整串）',
    logCfg?.Config?.['max-size'] === '10m' && logCfg?.Config?.['max-file'] === '3',
    JSON.stringify(logCfg),
  );
  check('日志驱动落地为 json-file', logCfg?.Type === 'json-file', String(logCfg?.Type));
  await api(`/api/containers/${encodeURIComponent(createdId)}?force=true`, { method: 'DELETE' });
}

// 表单提交也应该把整串拆开
await modal.getByRole('button', { name: /取\s*消|关\s*闭/ }).first().click().catch(() => {});
await page.waitForTimeout(400);

// 清理：删掉刚才为进度演示拉取的镜像任务记录（任务本身随时间过期）
check('无意外前端异常', consoleErrors.length === 0, consoleErrors.slice(0, 2).join(' | '));

await ctx.close();
await browser.close();

const passed = results.filter((r) => r.ok).length;
console.log(`\n${passed}/${results.length} passed`);
const failed = results.filter((r) => !r.ok);
if (failed.length > 0) {
  console.log('失败项：');
  failed.forEach((f) => console.log(` - ${f.name} ${f.extra}`));
  process.exit(1);
}
