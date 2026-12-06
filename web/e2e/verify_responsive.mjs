/**
 * 响应式改造的端到端验证：在窄屏下确认每页的「表格 → 卡片」真的成立，
 * 而不是靠横向滚动把列藏起来。
 *
 * 运行：node web/e2e/verify_responsive.mjs <base-url> <admin-password>
 */
import { chromium } from 'playwright-core';

const BASE = process.argv[2] ?? 'http://127.0.0.1:8787';
const PASSWORD = process.argv[3] ?? 'admin12345';

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
};

const browser = await chromium.launch({
  executablePath: '/usr/bin/chromium',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
});

const desktopCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const dp = await desktopCtx.newPage();
await dp.goto(BASE, { waitUntil: 'networkidle' });
await dp.getByLabel('用户名').fill('admin');
await dp.getByLabel('密码').fill(PASSWORD);
await dp.getByRole('button', { name: /登\s*录/ }).click();
await dp.waitForSelector('.ant-layout', { timeout: 20000 });
await dp.waitForTimeout(1200);
const storage = await desktopCtx.storageState();

// 造一个 compose 项目，让「解析结果」「编排项目」都有内容
const yaml = `services:
  web:
    image: nginx:1.25-alpine
    ports: ["18080:80"]
  db:
    image: postgres:16
    environment:
      POSTGRES_PASSWORD: secret
    depends_on: [web]
`;
const up = await dp.evaluate(async (y) => {
  const token = localStorage.getItem('dp_token');
  const r = await fetch('/api/compose/up', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ project: 'resp-e2e', yaml: y }),
  });
  return { status: r.status, body: await r.json() };
}, yaml);
check('准备数据：compose 项目部署成功', up.status === 200, JSON.stringify(up.body).slice(0, 100));

await desktopCtx.close();

const W = 375;
const mobileCtx = await browser.newContext({
  viewport: { width: W, height: 844 },
  storageState: storage,
  isMobile: true,
  hasTouch: true,
  userAgent:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
});
const page = await mobileCtx.newPage();
const errors = [];
page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
page.on('pageerror', (e) => errors.push(String(e)));

/** 页面里是否还有「需要横向滚动才能看全」的表格 */
const scrollTables = () =>
  page.evaluate(() => {
    const out = [];
    for (const t of document.querySelectorAll('.ant-table')) {
      const wrap = t.closest('.ant-table-content, .ant-table-body') ?? t;
      if (wrap.scrollWidth - wrap.clientWidth > 4) {
        out.push({ need: wrap.scrollWidth, have: wrap.clientWidth });
      }
    }
    return out;
  });

// ---------- 审计日志 ----------
await page.goto(`${BASE}/audit`, { waitUntil: 'networkidle' });
await page.waitForTimeout(1500);
let st = await scrollTables();
check('审计日志：窄屏无横向滚动表格', st.length === 0, JSON.stringify(st));
const auditText = await page.locator('.ant-tabs-tabpane-active, body').first().innerText();
check(
  '审计日志：卡片里能看到目标与结果',
  auditText.includes('目标') && auditText.includes('成功'),
  auditText.slice(0, 100).replace(/\n/g, ' '),
);
const auditPager = await page.locator('.ant-pagination').count();
check('审计日志：卡片列表带分页', auditPager > 0, `${auditPager} 个分页器`);

// ---------- 用户 ----------
await page.goto(`${BASE}/users`, { waitUntil: 'networkidle' });
await page.waitForTimeout(1200);
st = await scrollTables();
check('用户：窄屏无横向滚动表格', st.length === 0, JSON.stringify(st));
const usersText = await page.locator('body').innerText();
check('用户：卡片显示角色与最后登录', usersText.includes('管理员') && usersText.includes('最后登录'), usersText.slice(0, 80).replace(/\n/g, ' '));

// ---------- 容器详情：网卡 / 端口 / 挂载 ----------
//
// 别写死容器 ID：脚本可能跑在真实集群或 mock 上，容器 ID 是集群内唯一的。
// 这里按接口给出的实际数据来断言 —— 页面展示的东西必须与 inspect 一致，
// 至于这份数据是 mock 造的（带 MAC/别名）还是真实容器（只有 IP）都不重要。
// 用 node 直接调接口取数据（desktopCtx 在造完 compose 数据后已经关闭）
const tokenValue = (() => {
  const origin = storage.origins?.find((o) => o.origin === new URL(BASE).origin);
  const item = origin?.localStorage?.find((e) => e.name === 'dp_token');
  return item?.value;
})();
const apiFetch = async (path) => {
  const r = await fetch(`${BASE}${path}`, { headers: { authorization: `Bearer ${tokenValue}` } });
  return r.json();
};
const detailTarget = await (async () => {
  const list = await apiFetch('/api/containers?all=true');
  const arr = Array.isArray(list) ? list : (list.containers ?? []);
  for (const c of arr.filter((x) => x.state === 'running')) {
    const full = await apiFetch(`/api/containers/${c.id}`);
    const nets = Object.entries(full?.NetworkSettings?.Networks ?? {});
    if (!nets.length) continue;
    const [name, ep] = nets[0];
    const ports = full?.NetworkSettings?.Ports ?? {};
    const hostIp =
      Object.values(ports)
        .flat()
        .map((b) => b?.HostIp)
        .filter(Boolean)[0] ?? '';
    return {
      id: c.id,
      name: c.name,
      netName: name,
      mac: ep?.MacAddress ?? '',
      aliases: ep?.Aliases ?? [],
      hostIp,
      mounts: (full?.Mounts ?? []).length,
    };
  }
  return null;
})();
check('准备数据：找到带网络的运行中容器', !!detailTarget, detailTarget ? `${detailTarget.name}` : '无');

await page.goto(`${BASE}/containers/${detailTarget.id}`, { waitUntil: 'networkidle' });
await page.waitForTimeout(1800);
st = await scrollTables();
check('容器详情：窄屏无横向滚动表格', st.length === 0, JSON.stringify(st));
let body = await page.locator('body').innerText();
// 真实 Docker 对 bridge 网络不一定返回 Aliases，所以别名按实际数据分支：
// 有就必须渲染出每个别名，没有就应显示占位符而不是空白。
if (detailTarget.mac) {
  check(
    '容器详情：网卡显示 MAC',
    body.includes('MAC') && body.includes(detailTarget.mac),
    body.slice(0, 80).replace(/\n/g, ' '),
  );
} else {
  check('容器详情：该容器没有 MAC 可断言（跳过）', true);
}
if (detailTarget.aliases.length) {
  check(
    '容器详情：别名全部渲染',
    body.includes('别名') && detailTarget.aliases.every((a) => body.includes(a)),
    detailTarget.aliases.join(','),
  );
} else {
  // 窄屏卡片只在有别名时才显示这一行（无别名时隐藏整个字段是正确的），
  // 所以这里只断言「没有别名时不该渲染出空的别名行」。
  check('容器详情：无别名时不渲染空别名行', !body.includes('别名'), body.slice(0, 100).replace(/\n/g, ' '));
}
if (detailTarget.hostIp) {
  check(
    '容器详情：端口映射显示宿主 IP',
    body.includes('宿主 IP') && body.includes(detailTarget.hostIp),
    body.slice(0, 80).replace(/\n/g, ' '),
  );
} else {
  check('容器详情：该容器没有端口映射可断言（跳过）', true);
}

// 挂载 tab
const mountsTab = page.locator('.ant-tabs-tab', { hasText: '挂载' }).first();
if (await mountsTab.count()) {
  await mountsTab.click();
  await page.waitForTimeout(1200);
  st = await scrollTables();
  check('容器详情-挂载：窄屏无横向滚动表格', st.length === 0, JSON.stringify(st));
  body = await page.locator('body').innerText();
  // 有挂载点就要列出宿主/容器路径，没有则给明确空态
  check(
    '容器详情-挂载：空状态或宿主/容器路径',
    detailTarget.mounts > 0
      ? body.includes('宿主路径') && body.includes('容器路径')
      : body.includes('无挂载点'),
    body.slice(0, 80).replace(/\n/g, ' '),
  );
}

// 进程 tab
const procTab = page.locator('.ant-tabs-tab', { hasText: '进程' }).first();
if (await procTab.count()) {
  await procTab.click();
  await page.waitForTimeout(1500);
  st = await scrollTables();
  check('容器详情-进程：窄屏无横向滚动表格', st.length === 0, JSON.stringify(st));
}

// ---------- 编排页：解析结果 + 项目服务 ----------
await page.goto(`${BASE}/compose`, { waitUntil: 'networkidle' });
await page.waitForTimeout(1500);
await page.getByRole('button', { name: /校\s*验/ }).click();
await page.waitForTimeout(1800);
st = await scrollTables();
check('编排-解析结果：窄屏无横向滚动表格', st.length === 0, JSON.stringify(st));
body = await page.locator('body').innerText();
check(
  '编排-解析结果：卡片显示服务与依赖',
  body.includes('web') && body.includes('db') && body.includes('依赖'),
  body.slice(0, 100).replace(/\n/g, ' '),
);
// 展开 resp-e2e 项目看服务卡片
const collapse = page.locator('.ant-collapse-header', { hasText: 'resp-e2e' }).first();
if (await collapse.count()) {
  await collapse.click();
  await page.waitForTimeout(1200);
  st = await scrollTables();
  check('编排-项目服务：窄屏无横向滚动表格', st.length === 0, JSON.stringify(st));
  body = await page.locator('.ant-collapse-content-active').innerText();
  check('编排-项目服务：显示服务名与镜像', body.includes('web') && body.includes('nginx'), body.slice(0, 100).replace(/\n/g, ' '));
}

// ---------- 告警事件 ----------
await page.goto(`${BASE}/alerts`, { waitUntil: 'networkidle' });
await page.waitForTimeout(1200);
await page.locator('.ant-tabs-tab', { hasText: '告警事件' }).click();
await page.waitForTimeout(1200);
st = await scrollTables();
check('告警事件：窄屏无横向滚动表格', st.length === 0, JSON.stringify(st));

// ---------- 概览：资源占用排行 ----------
await page.goto(`${BASE}/`, { waitUntil: 'networkidle' });
await page.waitForTimeout(1800);
st = await scrollTables();
check('概览：窄屏无横向滚动表格', st.length === 0, JSON.stringify(st));

// ---------- 触摸目标尺寸 ----------
const tiny = await page.evaluate(() => {
  const out = [];
  for (const el of document.querySelectorAll('button, .ant-btn')) {
    if (el.offsetParent === null) continue;
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0 && r.height < 30) out.push(Math.round(r.height));
  }
  return out;
});
// 概览页本身按钮少；这里只作为回归记录，不强制
check('概览：没有高度 < 30px 的按钮', tiny.length === 0, tiny.slice(0, 5).join(','));

// 审计页按钮高度（关键回归点）
await page.goto(`${BASE}/audit`, { waitUntil: 'networkidle' });
await page.waitForTimeout(1200);
// 只量真正可点的元素：分页的 li 只是外层容器（里面 button 已是 32px），不参与判定
const heights = await page.evaluate(() =>
  [
    ...document.querySelectorAll(
      '.ant-pagination-item, .ant-pagination-item-link, button.ant-btn',
    ),
  ]
    .filter((el) => el.offsetParent !== null)
    .map((el) => Math.round(el.getBoundingClientRect().height)),
);
const tooSmall = heights.filter((h) => h > 0 && h < 30);
check('审计页：分页与按钮高度 >= 30px', tooSmall.length === 0, `偏小 ${tooSmall.join(',')}`);

check(
  '窄屏无意外控制台错误',
  errors.filter((t) => !/status of 40[014]|Failed to load resource/.test(t)).length === 0,
  errors.slice(0, 3).join(' | '),
);

// 清理
await page.evaluate(async () => {
  const token = localStorage.getItem('dp_token');
  await fetch('/api/compose/down', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ project: 'resp-e2e' }),
  });
});

await browser.close();

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 项通过`);
if (failed.length) {
  console.log('失败项：' + failed.map((f) => f.name).join(', '));
  process.exit(1);
}
