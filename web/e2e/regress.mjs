/**
 * 回归 E2E：覆盖本轮修复的行为（登录限流、设置项、终端白名单、主机校验）
 * 以及桌面/移动双布局的基本可用性。
 *
 * 运行：node web/e2e/regress.mjs <base-url> <admin-password>
 */
import { chromium } from 'playwright-core';
import http from 'node:http';

/** 发一次真实的 WebSocket 握手请求，返回状态码与前 1KB 响应体 */
function rawWsProbe(url) {
  return new Promise((resolve) => {
    const req = http.request(url, {
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
      },
    });

    // 101 走 upgrade 事件，不会进 response 回调
    req.on('upgrade', (res) => {
      resolve({ status: res.statusCode, body: null });
      req.destroy();
    });

    req.on('response', (res) => {
      let raw = '';
      res.on('data', (c) => {
        raw += c;
      });
      res.on('end', () => {
        let body = null;
        try {
          body = JSON.parse(raw);
        } catch {
          /* 无 JSON 体 */
        }
        resolve({ status: res.statusCode, body });
      });
    });

    req.on('error', () => resolve({ status: 0, body: null }));
    req.setTimeout(5000, () => {
      req.destroy();
      resolve({ status: 0, body: null });
    });
    req.end();
  });
}

const BASE = process.argv[2] ?? 'http://127.0.0.1:8787';
const PASSWORD = process.argv[3] ?? '';

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
}

const browser = await chromium.launch({
  executablePath: '/usr/bin/chromium',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
});

// ---------- 桌面端 ----------
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await ctx.newPage();
const consoleErrors = [];
page.on('console', (m) => {
  if (m.type() === 'error') consoleErrors.push(m.text());
});
page.on('pageerror', (e) => consoleErrors.push(String(e)));

await page.goto(BASE, { waitUntil: 'networkidle' });
check('登录页可加载', await page.locator('.dp-login-card').isVisible());

// 错误密码 → 401 文案
await page.getByLabel('用户名').fill('admin');
await page.getByLabel('密码').fill('wrong-password-xyz');
await page.locator('.dp-login-card button[type=submit]').click();
await page.waitForSelector('.ant-alert-error', { timeout: 10000 });
check('错误密码提示正确', (await page.locator('.ant-alert-error').innerText()).includes('用户名或密码错误'));

// 正确登录
await page.getByLabel('密码').fill(PASSWORD);
await page.locator('.dp-login-card button[type=submit]').click();
await page.waitForSelector('.ant-layout-sider, .dp-tabbar', { timeout: 15000 });
check('登录成功进入控制台', true);

// 概览页关键区块
await page.waitForTimeout(1500);
const bodyText = await page.locator('body').innerText();
check('概览页渲染主机信息', /本机 Docker|Mock/.test(bodyText), bodyText.slice(0, 40).replace(/\n/g, ' '));

// 设置页：Docker 超时项应存在并生效（位于「系统设置」Tab 内）
await page.goto(`${BASE}/settings`, { waitUntil: 'networkidle' });
await page.waitForTimeout(1200);
await page.getByRole('tab', { name: '系统设置' }).click();
await page.waitForTimeout(900);
const hasTimeoutField = await page.getByText('请求超时（秒）').count();
check('设置页出现 Docker 超时项', hasTimeoutField > 0);

const timeoutInput = page.locator('.ant-form-item').filter({ hasText: '请求超时（秒）' }).locator('input');
const before = await timeoutInput.inputValue();
// 每次跑 E2E 都换一个新值，避免「值未变 → 保存按钮 disabled」的重跑失败
const target = before === '45' ? '50' : '45';
await timeoutInput.fill(target);
await page.waitForTimeout(300);
await page.locator('button:has-text("保存设置")').click();
await page.waitForTimeout(1500);
const savedMsg = await page.locator('.ant-message').innerText().catch(() => '');
check('保存 Docker 超时成功', savedMsg.includes('设置已保存'), savedMsg.trim());

// 刷新后仍保持新值，证明真的落库
await page.reload({ waitUntil: 'networkidle' });
await page.waitForTimeout(1200);
await page.getByRole('tab', { name: '系统设置' }).click();
await page.waitForTimeout(900);
const after = await page.locator('.ant-form-item').filter({ hasText: '请求超时（秒）' }).locator('input').inputValue();
check('Docker 超时设置持久化', after === target, `before=${before} target=${target} after=${after}`);

// ---------- 外观主题：三档可切换且真正生效 ----------
// 另外两处历史问题一并锁住：
// 1) 入口曾只有图标、无文字 —— 断言按钮上必须有主题文案
// 2) 切换后只改了 antd 主题，data-theme 与 theme-color 没跟上
const themeBtn = page.locator('.dp-header button').filter({ hasText: /^(浅色|深色|跟随系统)$/ }).first();
check('桌面端主题入口带文字标签', await themeBtn.isVisible());
const themeLabel = (await themeBtn.innerText()).trim();
check('主题入口标签在预期集合内', ['浅色', '深色', '跟随系统'].includes(themeLabel), themeLabel);

// 切到深色：antd 令牌、data-theme、theme-color 三者必须同时变
if (themeLabel !== '深色') {
  await themeBtn.click();
  await page.waitForTimeout(400);
  await page.locator('.ant-dropdown-menu-item:has-text("深色")').click();
  await page.waitForTimeout(800);
} else {
  await page.locator('.ant-dropdown-menu-item').first().waitFor({ state: 'detached' }).catch(() => {});
}
const darkState = await page.evaluate(() => ({
  attr: document.documentElement.dataset.theme,
  scheme: document.documentElement.style.colorScheme,
  themeColor: document.querySelector('meta[name=theme-color]')?.getAttribute('content'),
  bodyBg: getComputedStyle(document.body).backgroundColor,
  stored: localStorage.getItem('dp_theme'),
}));
check('切深色后 data-theme 与配色同步', darkState.attr === 'dark' && darkState.scheme === 'dark', JSON.stringify(darkState));
check('切深色后 theme-color 变深', darkState.themeColor === '#14161a', String(darkState.themeColor));
check('切深色后页面背景变深', darkState.bodyBg === 'rgb(20, 22, 26)', darkState.bodyBg);
check('主题选择已持久化', darkState.stored === 'dark', String(darkState.stored));

// 切回浅色
await page.locator('.dp-header button:has-text("深色")').first().click();
await page.waitForTimeout(400);
await page.locator('.ant-dropdown-menu-item:has-text("浅色")').click();
await page.waitForTimeout(800);
const lightState = await page.evaluate(() => ({
  attr: document.documentElement.dataset.theme,
  themeColor: document.querySelector('meta[name=theme-color]')?.getAttribute('content'),
  bodyBg: getComputedStyle(document.body).backgroundColor,
}));
check('切浅色后恢复亮色配色', lightState.attr === 'light' && lightState.bodyBg === 'rgb(245, 247, 250)', JSON.stringify(lightState));
check('切浅色后 theme-color 变浅', lightState.themeColor === '#f5f7fa', String(lightState.themeColor));

// 「跟随系统」：模拟系统深色偏好，界面应随之变深
await page.emulateMedia({ colorScheme: 'dark' });
await page.locator('.dp-header button:has-text("浅色")').first().click();
await page.waitForTimeout(400);
await page.locator('.ant-dropdown-menu-item:has-text("跟随系统")').click();
await page.waitForTimeout(800);
const sysDark = await page.evaluate(() => document.documentElement.dataset.theme);
check('跟随系统时按系统深色偏好渲染', sysDark === 'dark', String(sysDark));
await page.emulateMedia({ colorScheme: 'light' });
await page.waitForTimeout(800);
const sysLight = await page.evaluate(() => document.documentElement.dataset.theme);
check('系统切回浅色后界面跟随', sysLight === 'light', String(sysLight));
// 恢复默认，避免影响后续用例与截图
await page.locator('.dp-header button:has-text("跟随系统")').first().click();
await page.waitForTimeout(300);
await page.locator('.ant-dropdown-menu-item:has-text("浅色")').click();
await page.waitForTimeout(600);

// 设置页应有「默认主题」项，且服务端 public/config 一并下发
check('设置页出现默认主题项', (await page.getByText('默认主题').count()) > 0);
const pubCfg = await page.evaluate(async () => {
  const r = await fetch('/api/public/config');
  return r.ok ? r.json() : null;
});
check('公开配置含 default_theme 字段', pubCfg !== null && 'default_theme' in pubCfg, JSON.stringify(pubCfg));
check('公开配置含 login_notice 字段', pubCfg !== null && 'login_notice' in pubCfg, JSON.stringify(pubCfg));

// 未知 /api 路径必须是 JSON 404，而不是回退成 SPA 的 index.html。
// 注：这个探测本身会在控制台留下一条 404，因此放到「无意外控制台错误」
// 断言之后执行，避免自己污染自己。
const unknownApiProbe = async () => {
  const r = await page.evaluate(async () => {
    const res = await fetch('/api/__definitely_not_a_route__');
    return { status: res.status, type: res.headers.get('content-type') || '' };
  });
  check(
    '未知 API 返回 JSON 404',
    r.status === 404 && r.type.includes('json'),
    JSON.stringify(r),
  );
};


// 集群管理页：集群是数据库一等公民，验证真实的新增/删除与标签
await page.goto(`${BASE}/hosts`, { waitUntil: 'networkidle' });
await page.waitForTimeout(1200);
const hostRows = await page.locator('.ant-table-tbody tr.ant-table-row').count();
check('集群列表渲染', hostRows > 0, `${hostRows} 行`);
check('集群页标题正确', (await page.locator('body').innerText()).includes('集群管理'));

// 新增一台集群（走真实表单提交）
await page.getByRole('button', { name: '添加集群' }).first().click();
await page.waitForSelector('.ant-modal-content', { timeout: 8000 });
await page.getByLabel('名称').fill('E2E 远程集群');
await page.locator('.ant-form-item').filter({ hasText: '连接方式' }).locator('.ant-select').click();
await page.locator('.ant-select-item-option', { hasText: 'TCP' }).click();
await page.getByLabel('地址').fill('127.0.0.1:2375');
await page.getByLabel('标签').fill('e2e,测试');
await page.locator('.ant-modal-footer button.ant-btn-primary').click();
await page.waitForTimeout(1500);
const afterCreate = await page.locator('.ant-table-tbody tr.ant-table-row').count();
check('新增集群后列表增加', afterCreate === hostRows + 1, `${hostRows} → ${afterCreate}`);
const createdRow = page.locator('.ant-table-row', { hasText: 'E2E 远程集群' });
check('新集群显示标签', (await createdRow.innerText()).includes('e2e'), await createdRow.innerText());

// 通过接口确认集群真的落库到 SQLite（而不是只在界面上）
const clusterApi = await page.evaluate(async (base) => {
  const token = localStorage.getItem('dp_token');
  const r = await fetch(`${base}/api/hosts`, { headers: { authorization: `Bearer ${token}` } });
  return await r.json();
}, BASE);
const persisted = clusterApi.find((h) => h.name === 'E2E 远程集群');
check(
  '集群连接信息持久化并带监控字段',
  !!persisted && persisted.address === '127.0.0.1:2375' && 'cpu' in persisted && 'last_seen_at' in persisted,
  JSON.stringify(persisted ?? null).slice(0, 120),
);

// 删除刚建的集群（桌面端操作列已精简为「更多」下拉，先展开再选删除）
await createdRow.locator('button').last().click();
await page.waitForSelector('.ant-dropdown-menu', { timeout: 8000 });
await page.locator('.ant-dropdown-menu-item', { hasText: '删除集群' }).click();
await page.waitForSelector('.ant-modal-confirm', { timeout: 8000 });
await page.locator('.ant-modal-confirm .ant-btn-primary').click();
await page.waitForTimeout(1500);
const afterDelete = await page.locator('.ant-table-tbody tr.ant-table-row').count();
check('删除集群后列表减少', afterDelete === hostRows, `${afterCreate} → ${afterDelete}`);

// 容器详情页的 shell 选项应在白名单内
const api = await page.evaluate(async (base) => {
  const token = localStorage.getItem('dp_token');
  const r = await fetch(`${base}/api/settings`, { headers: { authorization: `Bearer ${token}` } });
  return { status: r.status, body: await r.json() };
}, BASE);
check('设置接口返回 docker_timeout_s', !!api.body.docker_timeout_s, JSON.stringify(api.body).slice(0, 80));

// Shell 选择已改为「后端在容器内探测 → 前端只传 shellId」。
// 浏览器 fetch 会剥离 Connection/Upgrade 等禁止头，所以这里用 node 原生 http 发真实握手。
const tokenForProbe = await page.evaluate(() => localStorage.getItem('dp_token'));

// 1) 探测接口：alpine 镜像（nginx）应探测出 ash/sh，且默认不是 bash
const shells = await page.evaluate(async (base) => {
  const token = localStorage.getItem('dp_token');
  const r = await fetch(`${base}/api/containers/web-frontend/shells`, {
    headers: { authorization: `Bearer ${token}` },
  });
  return { status: r.status, body: await r.json() };
}, BASE);
const shellKinds = (shells.body?.shells ?? []).map((x) => x.kind);
check(
  '容器内探测出可用 Shell',
  shells.status === 200 && shellKinds.length > 0,
  `${shells.status} ${JSON.stringify(shellKinds)}`,
);
check(
  '探测结果随镜像变化（alpine 无 bash）',
  shellKinds.includes('sh') && !shellKinds.includes('bash'),
  JSON.stringify(shellKinds),
);
check(
  '默认 Shell 在探测结果内',
  shellKinds.includes(
    (shells.body?.shells ?? []).find((x) => x.id === shells.body?.default_shell_id)?.kind,
  ),
  `default=${shells.body?.default_shell_id}`,
);

// 2) 非白名单/未知 shellId 必须在握手前被拒（探测结果之外的东西一律拒绝）
const badId = await rawWsProbe(
  `${BASE}/api/containers/web-frontend/exec?token=${tokenForProbe}&shell_id=/bin/cat`,
);
check(
  '未知 shellId 在握手前被 400 拒绝',
  badId.status === 400 && badId.body?.error?.code === 'bad_request',
  `status=${badId.status} code=${badId.body?.error?.code}`,
);

// 3) 路径注入也必须被拒（前端永远不该能指定可执行路径）
const inject = await rawWsProbe(
  `${BASE}/api/containers/web-frontend/exec?token=${tokenForProbe}&shell_id=${encodeURIComponent('/bin/sh;rm -rf /')}`,
);
check(
  '路径注入在握手前被 400 拒绝',
  inject.status === 400,
  `status=${inject.status}`,
);

// 4) 探测结果里的合法 shellId 应能完成握手（101）
const okProbe = await rawWsProbe(
  `${BASE}/api/containers/web-frontend/exec?token=${tokenForProbe}&shell_id=${shells.body?.default_shell_id}`,
);
check('合法 shellId 可正常升级 WebSocket', okProbe.status === 101, `status=${okProbe.status}`);

// 集群可以删到 0 台：删空后依赖集群的页面应进入「去添加集群」空态
const emptyFlow = await page.evaluate(async (base) => {
  const token = localStorage.getItem('dp_token');
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const list = await (await fetch(`${base}/api/hosts`, { headers })).json();
  for (const h of list) {
    await fetch(`${base}/api/hosts/${h.id}`, { method: 'DELETE', headers });
  }
  const after = await (await fetch(`${base}/api/hosts`, { headers })).json();
  const containers = await fetch(`${base}/api/containers`, { headers });
  const err = await containers.json();
  return { remaining: after.length, status: containers.status, message: err?.error?.message ?? '' };
}, BASE);
check(
  '集群可删至 0 台并给出明确错误',
  emptyFlow.remaining === 0 && emptyFlow.status === 400 && /集群/.test(emptyFlow.message),
  JSON.stringify(emptyFlow),
);

await page.goto(BASE, { waitUntil: 'networkidle' });
await page.waitForTimeout(1200);
check('无集群时概览页展示添加引导', (await page.locator('body').innerText()).includes('还没有可用的 Docker 集群'));

// 恢复一台集群，保证脚本可重复运行
await page.evaluate(async (base) => {
  const token = localStorage.getItem('dp_token');
  await fetch(`${base}/api/hosts`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      name: '本机 Docker',
      kind: 'tcp',
      address: '127.0.0.1:2375',
      enabled: true,
      is_default: true,
      tags: 'local',
    }),
  });
}, BASE);
await page.reload({ waitUntil: 'networkidle' });
await page.waitForTimeout(1500);
check('重新添加集群后概览恢复', !(await page.locator('body').innerText()).includes('还没有可用的 Docker 集群'));

// ---------- 容器 IP / 详情网卡 / 网络创建 / compose 编排 ----------

// 3) 容器列表带 IP 列（后端字段与前端渲染都要有）
await page.goto(`${BASE}/containers`, { waitUntil: 'networkidle' });
await page.waitForTimeout(1800);
const containerHeaders = await page.locator('.ant-table-thead th').allInnerTexts();
check('容器列表有 IP 列', containerHeaders.includes('IP'), JSON.stringify(containerHeaders));
const firstContainer = await page.locator('.ant-table-tbody tr.ant-table-row').first().innerText();
check('容器行显示 IP 地址', /\d+\.\d+\.\d+\.\d+/.test(firstContainer), firstContainer.slice(0, 80));

// 列宽不能被 .dp-hide-mobile 的 display 影响（曾实测 IP 列表头被压到 30px）
const ipHeaderWidth = await page.evaluate(() => {
  const th = [...document.querySelectorAll('.ant-table-thead th')].find(
    (e) => e.innerText.trim() === 'IP',
  );
  return th ? Math.round(th.getBoundingClientRect().width) : 0;
});
check('IP 列宽未被压缩', ipHeaderWidth >= 80, `width=${ipHeaderWidth}`);

// 2) 容器详情：名称 / IP / 网卡 / 端口映射
await page.goto(`${BASE}/containers/web-frontend`, { waitUntil: 'networkidle' });
await page.waitForTimeout(1800);
const detailText = await page.locator('.ant-card').first().innerText();
check('详情含容器名称行', detailText.includes('容器名称'));
check('详情含 IP 地址行', detailText.includes('IP 地址') && /\d+\.\d+\.\d+\.\d+/.test(detailText));
check('详情含网卡信息表', detailText.includes('网卡信息') && detailText.includes('MAC'));
check('详情含端口映射表', detailText.includes('端口映射') && detailText.includes('宿主端口'));

// 4) 网络创建：驱动 + 网段 + 网关都要能落库
await page.goto(`${BASE}/networks`, { waitUntil: 'networkidle' });
await page.waitForTimeout(1200);
await page.getByRole('button', { name: /新建网络/ }).click();
await page.waitForSelector('.ant-modal-content');
await page.getByLabel('网络名称').fill('e2e-net');
await page.getByPlaceholder('172.28.0.0/16').fill('172.30.0.0/16');
await page.getByPlaceholder('172.28.0.1').fill('172.30.0.1');
const netSwitches = page.locator('.ant-modal-content .ant-switch');
const switchCount = await netSwitches.count();
check('网络弹窗有三个开关', switchCount === 3, `count=${switchCount}`);
// 三个开关不能重叠（曾出现「可附加」「IPv6」压在同一行）
const switchOverlap = await page.evaluate(() => {
  const boxes = [...document.querySelectorAll('.ant-modal-content .ant-switch')].map((e) =>
    e.getBoundingClientRect(),
  );
  for (let i = 1; i < boxes.length; i += 1) {
    if (boxes[i].top < boxes[i - 1].bottom - 1) return true;
  }
  return false;
});
check('网络开关不重叠', switchOverlap === false);
await page.locator('.ant-modal-footer button.ant-btn-primary').click();
await page.waitForTimeout(2200);
const createdNet = await page.evaluate(async (base) => {
  const token = localStorage.getItem('dp_token');
  const r = await fetch(`${base}/api/networks`, { headers: { authorization: `Bearer ${token}` } });
  return (await r.json()).find((n) => n.name === 'e2e-net');
}, BASE);
check(
  '网络按指定驱动/网段/网关创建',
  createdNet?.subnet === '172.30.0.0/16' && createdNet?.gateway === '172.30.0.1' && createdNet?.driver === 'bridge',
  JSON.stringify(createdNet ?? null),
);

// 非法网段必须 400，且给出可读原因
const badNet = await page.evaluate(async (base) => {
  const token = localStorage.getItem('dp_token');
  const r = await fetch(`${base}/api/networks`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'bad-net', subnet: '172.30.0.0/99' }),
  });
  const b = await r.json();
  return { status: r.status, message: b?.error?.message ?? '' };
}, BASE);
check(
  '非法网段被拒绝',
  badNet.status === 400 && /子网/.test(badNet.message),
  JSON.stringify(badNet),
);

// 4b) 网络详情：列表行可点开，详情展示多段子网/网关/接入容器
await page.goto(`${BASE}/networks`, { waitUntil: 'networkidle' });
await page.waitForSelector('.ant-table-tbody tr.ant-table-row', { timeout: 10000 });
const appNetRow = page.locator('.ant-table-tbody tr.ant-table-row', { hasText: 'app-net' }).first();
await appNetRow.click();
await page.waitForURL(/\/networks\/.+/, { timeout: 8000 });
await page.locator('.ant-card', { hasText: '基本信息' }).first().waitFor({ timeout: 10000 });
const netDetailText = await page.locator('body').innerText();
check('点击网络进入详情页', /\/networks\//.test(page.url()), `url=${page.url()}`);
check(
  '网络详情含网关与子网',
  netDetailText.includes('网关') && netDetailText.includes('172.20.0.0/16'),
  netDetailText.slice(0, 60).replace(/\n/g, ' '),
);
check(
  '网络详情含接入容器表',
  netDetailText.includes('接入的容器'),
  'section 命中',
);
check(
  '网络详情含网络选项',
  netDetailText.includes('网络选项') || netDetailText.includes('标签'),
  '选项/标签区块命中',
);
// 详情页多段子网（app-net 有 IPv4 + IPv6 两段）
const subnetSegments = (netDetailText.match(/subnet:/g) ?? []).length;
check('网络详情渲染多段 IPAM', subnetSegments >= 2, `${subnetSegments} 段`);

// 4c) 存储卷详情 + 创建带 driver_opts 的 NFS 卷
await page.goto(`${BASE}/volumes`, { waitUntil: 'networkidle' });
await page.waitForSelector('.ant-table-tbody tr.ant-table-row', { timeout: 10000 });
const nfsRow = page.locator('.ant-table-tbody tr.ant-table-row', { hasText: 'nfs-share' }).first();
await nfsRow.click();
await page.waitForURL(/\/volumes\/.+/, { timeout: 8000 });
await page.locator('.ant-card', { hasText: '基本信息' }).first().waitFor({ timeout: 10000 });
const volDetailText = await page.locator('body').innerText();
check('点击存储卷进入详情页', /\/volumes\//.test(page.url()), `url=${page.url()}`);
check(
  '卷详情含挂载点与驱动选项',
  volDetailText.includes('/var/lib/docker/volumes/nfs-share/_data') &&
    volDetailText.includes('driver_opts'),
  '挂载点 + driver_opts 命中',
);
check(
  '卷详情解释 NFS 远端含义',
  /NFS/.test(volDetailText) && volDetailText.includes('10.0.0.10'),
  'NFS 提示命中',
);

// 新建 NFS 卷：模板 -> driver_opts 预览 -> 创建后详情可查
await page.goto(`${BASE}/volumes`, { waitUntil: 'networkidle' });
await page.waitForTimeout(800);
await page.getByRole('button', { name: /新建存储卷/ }).click();
await page.waitForSelector('.ant-modal-content');
await page.getByLabel('卷名称').fill('e2e-nfs-vol');
await page.locator('.ant-modal-content .ant-select').first().click();
await page.waitForSelector('.ant-select-dropdown', { timeout: 5000 });
await page.locator('.ant-select-dropdown .ant-select-item-option', { hasText: 'NFS' }).click();
await page.waitForTimeout(400);
await page.getByLabel('NFS 服务器').fill('10.9.9.9');
await page.getByLabel('导出路径').fill('/export/e2e');
await page.waitForTimeout(500);
const previewText = await page.locator('.ant-modal-content').innerText();
check(
  '创建弹窗预览 driver_opts',
  previewText.includes('driver_opts') &&
    previewText.includes('addr=10.9.9.9') &&
    previewText.includes('device = :/export/e2e'),
  previewText.slice(-160).replace(/\n/g, ' '),
);
await page.locator('.ant-modal-footer button.ant-btn-primary').click();
await page.waitForTimeout(2200);
const createdVol = await page.evaluate(async (base) => {
  const token = localStorage.getItem('dp_token');
  const r = await fetch(`${base}/api/volumes/e2e-nfs-vol`, {
    headers: { authorization: `Bearer ${token}` },
  });
  return { status: r.status, body: await r.json() };
}, BASE);
check(
  'NFS 卷按 driver_opts 创建并可通过详情查回',
  createdVol.status === 200 &&
    createdVol.body?.driver_opts?.type === 'nfs' &&
    createdVol.body?.driver_opts?.device === ':/export/e2e' &&
    /addr=10\.9\.9\.9/.test(createdVol.body?.driver_opts?.o ?? ''),
  JSON.stringify(createdVol.body?.driver_opts ?? null),
);
// 清理，避免重复跑积累同名卷
await page.evaluate(async (base) => {
  const token = localStorage.getItem('dp_token');
  await fetch(`${base}/api/volumes/e2e-nfs-vol?force=true`, {
    method: 'DELETE',
    headers: { authorization: `Bearer ${token}` },
  });
}, BASE);

// 5) compose 编排：校验 -> 部署 -> 项目出现 -> 停止
await page.goto(`${BASE}/compose`, { waitUntil: 'networkidle' });
await page.waitForTimeout(1200);
check('compose 页面可访问', (await page.locator('body').innerText()).includes('compose 文件'));
await page.getByRole('button', { name: '校验' }).click();
await page.waitForTimeout(1800);
const composeValidated = await page.locator('body').innerText();
check(
  'compose 校验按依赖排出服务',
  composeValidated.includes('demo-db-1') && composeValidated.includes('demo-web-1'),
);

const composeUp = await page.evaluate(async (base) => {
  const token = localStorage.getItem('dp_token');
  const yaml = `name: e2e-proj
services:
  db:
    image: postgres:16
  web:
    image: nginx:1.25-alpine
    depends_on: [db]
    ports:
      - "8081:80"
`;
  const up = await fetch(`${base}/api/compose/up`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ yaml }),
  });
  const upBody = await up.json();
  const projects = await (
    await fetch(`${base}/api/compose/projects`, { headers: { authorization: `Bearer ${token}` } })
  ).json();
  const proj = projects.find((p) => p.project === 'e2e-proj');
  const down = await fetch(`${base}/api/compose/down`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ project: 'e2e-proj' }),
  });
  const downBody = await down.json();
  const after = await (
    await fetch(`${base}/api/compose/projects`, { headers: { authorization: `Bearer ${token}` } })
  ).json();
  return {
    upStatus: up.status,
    services: upBody.services?.map((s) => s.service) ?? [],
    projectTotal: proj?.total ?? 0,
    projectRunning: proj?.running ?? 0,
    downRemoved: downBody.removed ?? 0,
    leftProjects: after.filter((p) => p.project === 'e2e-proj').length,
  };
}, BASE);
check(
  'compose 部署按依赖创建并启动',
  composeUp.upStatus === 200 &&
    composeUp.services[0] === 'db' &&
    composeUp.services[1] === 'web' &&
    composeUp.projectTotal === 2 &&
    composeUp.projectRunning === 2,
  JSON.stringify(composeUp),
);
check(
  'compose 停止后项目清空',
  composeUp.downRemoved === 2 && composeUp.leftProjects === 0,
  JSON.stringify(composeUp),
);

// 镜像详情：点击镜像应进入详情页，并展示每层执行的命令与时间
await page.goto(`${BASE}/images`, { waitUntil: 'networkidle' });
await page.waitForSelector('.ant-table-tbody tr.ant-table-row', { timeout: 10000 });
// 选层数最多的镜像：构建产物可能只有 2 层，用它断言会误报
const richest = await page.evaluate(async () => {
  const token = localStorage.getItem('dp_token');
  const imgs = await (
    await fetch('/api/images', { headers: { authorization: `Bearer ${token}` } })
  ).json();
  let best = null;
  for (const im of imgs) {
    const ref = im.id;
    const d = await (
      await fetch(`/api/images/${encodeURIComponent(ref)}`, {
        headers: { authorization: `Bearer ${token}` },
      })
    ).json();
    const n = Array.isArray(d?.layers) ? d.layers.length : 0;
    if (!best || n > best.n) best = { label: im.tags?.[0] ?? im.id, n };
  }
  return best;
});
const imageLabel = richest?.label ?? '';
// 用搜索框定位到该镜像行，再点进详情
await page.locator('input[placeholder*="搜索"], input[placeholder*="镜像"]').first().fill(imageLabel);
await page.waitForTimeout(900);
await page.locator('.ant-table-tbody tr.ant-table-row', { hasText: imageLabel }).first().click();
await page.waitForURL(/\/images\/.+/, { timeout: 8000 });
// 详情页数据是异步拉的：必须等到摘要区真正出现，否则断言会读到骨架屏
await page.waitForSelector('.ant-card', { timeout: 8000 });
await page
  .locator('.ant-card', { hasText: '架构' })
  .first()
  .waitFor({ timeout: 10000 });
const imageDetailText = await page.locator('body').innerText();
check('点击镜像进入详情页', /\/images\//.test(page.url()), `url=${page.url()}`);
check('详情页显示镜像名', imageDetailText.includes(imageLabel), imageLabel);

// 分层历史表：命令 + 时间 + 层大小三列都要在
const layerRows = await page.locator('.ant-table-tbody tr.ant-table-row').count();
check('详情页展示构建历史分层', layerRows >= 3, `${layerRows} 层`);
const historyText = await page.locator('.ant-table').first().innerText();
check(
  '每层展示执行的命令',
  /RUN|CMD|ENV|EXPOSE|ADD/.test(historyText),
  historyText.slice(0, 80).replace(/\n/g, ' '),
);
check(
  '每层展示时间',
  /\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(historyText),
  '时间格式命中',
);
check(
  '详情页展示镜像摘要信息',
  imageDetailText.includes('架构') && imageDetailText.includes('大小'),
  '关键字命中',
);

// 终端 Shell 下拉：应来自探测结果，而不是写死的 sh/bash/ash
await page.goto(`${BASE}/containers/web-frontend`, { waitUntil: 'networkidle' });
await page.waitForSelector('.ant-tabs', { timeout: 10000 });
await page.locator('.ant-tabs-tab', { hasText: '终端' }).click();
await page.waitForSelector('.ant-select', { timeout: 10000 });
await page.waitForTimeout(1200);
const terminalText = await page.locator('body').innerText();
check(
  '终端显示连接状态',
  /已连接|连接中|未连接|切换中/.test(terminalText),
  '状态标签命中',
);
const shellSelect = page.locator('.ant-select').last();
await shellSelect.click();
await page.waitForSelector('.ant-select-dropdown', { timeout: 5000 });
const shellOptions = await page.locator('.ant-select-dropdown .ant-select-item-option').allInnerTexts();
check(
  'Shell 下拉来自容器内探测',
  shellOptions.length > 0 && shellOptions.every((o) => /sh|bash|ash|dash|zsh|fish/i.test(o)),
  JSON.stringify(shellOptions),
);
await page.keyboard.press('Escape');

// 终端内实际执行命令
await page.locator('.xterm-helper-textarea').click({ force: true });
await page.keyboard.type('pwd');
// 回车之前就必须看到字符回显（用户报告：敲字没反应，按回车才出结果）
await page.waitForTimeout(700);
const echoBeforeEnter = await page.locator('.xterm-screen').innerText();
check(
  '终端逐字符即时回显（未回车即显示）',
  echoBeforeEnter.includes('pwd'),
  echoBeforeEnter.slice(-40).replace(/\n/g, ' '),
);
await page.keyboard.press('Enter');
await page.waitForTimeout(900);
const termScreen = await page.locator('.xterm-screen').innerText();
check('终端内命令返回结果', /\/app/.test(termScreen), termScreen.slice(-60).replace(/\n/g, ' '));
// 退格删字符；Ctrl+C 中断后应回到提示符
await page.keyboard.type('xyz');
await page.waitForTimeout(300);
await page.keyboard.press('Backspace');
await page.keyboard.press('Backspace');
await page.keyboard.press('Backspace');
await page.waitForTimeout(400);
const afterBackspace = (await page.locator('.xterm-screen').innerText()).slice(-40);
check('终端退格能删除已输入字符', !/xyz/.test(afterBackspace), afterBackspace.replace(/\n/g, ' '));
await page.keyboard.press('Control+c');
await page.waitForTimeout(600);
const afterCtrlC = (await page.locator('.xterm-screen').innerText()).slice(-30);
check('Ctrl+C 后回到提示符', /[$#]/.test(afterCtrlC), afterCtrlC.replace(/\n/g, ' '));

// 过滤预期内的网络错误：
// - 401：故意输入错密码 / 页面初加载时旧 token 校验
// - 400：故意用非法 shell 探测
// 真正需要盯的是渲染层的 JS 异常与意外接口错误。
const unexpectedErrors = consoleErrors.filter(
  (t) => !/status of 401|status of 400/.test(t),
);
check('桌面端无意外控制台错误', unexpectedErrors.length === 0, unexpectedErrors.slice(0, 3).join(' | '));

// 放到控制台错误断言之后：401/404 探测请求本身会写一条 console error
await unknownApiProbe();


// ---------- 本轮新增：网络→容器返回、文件系统、compose YAML、镜像构建 ----------

const CID = 'a1b2c3d4e5f6a7b8c9d0e1f2'; // mock 里的 web-frontend
const fileCall = (method, path, body) =>
  page.evaluate(
    async ([m, p, b]) => {
      const token = localStorage.getItem('dp_token');
      const r = await fetch(`/api${p}`, {
        method: m,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: b ? JSON.stringify(b) : undefined,
      });
      const t = await r.text();
      try {
        return { status: r.status, body: JSON.parse(t) };
      } catch {
        return { status: r.status, body: t.slice(0, 200) };
      }
    },
    [method, path, body],
  );

// 1. 从网络详情进入容器，返回按钮应回到该网络
await page.goto(`${BASE}/networks/net-app-002`, { waitUntil: 'networkidle' });
await page.waitForTimeout(1200);
// 接入容器是表格行，点击整行进入详情
const netContainer = page.locator('tbody tr').filter({ hasText: 'web-frontend' }).first();
await netContainer.click();
await page.waitForURL(/\/containers\/[0-9a-f]+/, { timeout: 10000 });
await page.waitForTimeout(1200);
const backBtn = page.getByRole('button', { name: /返回/ }).first();
const backText = (await backBtn.innerText()).trim();
check('网络进入容器后返回按钮文案为「返回网络」', backText.includes('返回网络'), backText);
await backBtn.click();
await page.waitForURL(/\/networks\/net-app-002/, { timeout: 10000 });
check('返回后回到网络详情', page.url().endsWith('/networks/net-app-002'), page.url());

// 从容器列表进入时返回按钮是「返回」
await page.goto(`${BASE}/containers`, { waitUntil: 'networkidle' });
await page.waitForTimeout(1200);
await page.locator('a', { hasText: /^web-frontend$/ }).first().click();
await page.waitForURL(/\/containers\/[0-9a-f]+/, { timeout: 10000 });
await page.waitForTimeout(1000);
const back2 = (await page.getByRole('button', { name: /返回/ }).first().innerText()).trim();
check('列表进入容器后返回按钮为「返回」', back2 === '返回', back2);

// 2. compose 容器展示原始 YAML（部署真实项目 → 进容器详情 → compose 栏目）
const regYaml = [
  'services:',
  '  web:',
  '    image: nginx:1.25-alpine',
  '    command: ["sh", "-c", "echo e2e-reg"]',
  '',
].join('\n');
const compUp = await page.evaluate(async (yaml) => {
  const token = localStorage.getItem('dp_token');
  const r = await fetch('/api/compose/up', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ project: 'e2e-reg', yaml }),
  });
  return { status: r.status, body: await r.json() };
}, regYaml);
check('compose 项目部署成功（供 YAML 用例）', compUp.status === 200, JSON.stringify(compUp.body).slice(0, 120));
const regService = compUp.body.services?.[0];
check('compose 返回服务容器 ID', !!regService?.id, JSON.stringify(regService ?? null));

await page.goto(`${BASE}/containers/${regService?.id}`, { waitUntil: 'networkidle' });
await page.waitForTimeout(1500);
const composeTab = page.locator('.ant-tabs-tab', { hasText: 'compose' }).first();
const hasComposeTab = await composeTab.count();
check('compose 容器详情出现 compose 栏目', hasComposeTab > 0, hasComposeTab ? '有' : '无');
if (hasComposeTab) {
  await composeTab.click();
  await page.waitForTimeout(1500);
  const yamlText = await page.locator('.ant-tabs-tabpane-active').innerText();
  check(
    'compose 栏目展示原始 YAML',
    yamlText.includes('services:') && yamlText.includes('nginx:1.25-alpine'),
    yamlText.slice(0, 120).replace(/\n/g, ' '),
  );
}
// 清理该 compose 项目
await page.evaluate(async () => {
  const token = localStorage.getItem('dp_token');
  await fetch('/api/compose/down', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ project: 'e2e-reg' }),
  });
});

// 3. 文件系统写操作：新建目录 → 写入 → 读回 → 改名 → 复制 → 移动 → 删除
let r = await fileCall('POST', `/containers/${CID}/files/mkdir`, { path: '/app/reg-dir' });
check('文件：新建目录', r.status === 200, JSON.stringify(r.body).slice(0, 100));
r = await fileCall('PUT', `/containers/${CID}/files`, { path: '/app/reg-dir/a.txt', content: 'regress\n' });
check('文件：写入文本', r.status === 200, JSON.stringify(r.body).slice(0, 100));
r = await fileCall('GET', `/containers/${CID}/files/content?path=${encodeURIComponent('/app/reg-dir/a.txt')}`);
check('文件：读回内容一致', r.body.content === 'regress\n', JSON.stringify(r.body).slice(0, 100));
r = await fileCall('POST', `/containers/${CID}/files/rename`, { from: '/app/reg-dir/a.txt', to: '/app/reg-dir/b.txt' });
check('文件：改名', r.status === 200, JSON.stringify(r.body).slice(0, 100));
r = await fileCall('GET', `/containers/${CID}/files?path=${encodeURIComponent('/app/reg-dir')}`);
const regNames = (r.body.entries ?? []).map((e) => e.name);
check('文件：改名后列表只出现新名', regNames.includes('b.txt') && !regNames.includes('a.txt'), regNames.join(','));
r = await fileCall('POST', `/containers/${CID}/files/copy-move`, { from: '/app/reg-dir/b.txt', to: '/app/reg-copied.txt', copy: true });
check('文件：复制到新路径（目标不存在也应成功）', r.status === 200 && r.body.path === '/app/reg-copied.txt', JSON.stringify(r.body).slice(0, 120));
r = await fileCall('GET', `/containers/${CID}/files/content?path=${encodeURIComponent('/app/reg-copied.txt')}`);
check('文件：复制内容正确', r.body.content === 'regress\n', JSON.stringify(r.body).slice(0, 80));
r = await fileCall('POST', `/containers/${CID}/files/copy-move`, { from: '/app/reg-copied.txt', to: '/app/reg-dir/moved.txt', copy: false });
check('文件：移动到目录', r.status === 200 && r.body.path === '/app/reg-dir/moved.txt', JSON.stringify(r.body).slice(0, 120));
r = await fileCall('GET', `/containers/${CID}/files?path=${encodeURIComponent('/app/reg-dir')}`);
const movedNames = (r.body.entries ?? []).map((e) => e.name);
check('文件：目标目录出现 moved.txt', movedNames.includes('moved.txt'), movedNames.join(','));

// 目录下载应为 tar.gz
const dl = await page.evaluate(async (cid) => {
  const token = localStorage.getItem('dp_token');
  const res = await fetch(`/api/containers/${cid}/files/download?path=${encodeURIComponent('/app/reg-dir')}`, {
    headers: { authorization: `Bearer ${token}` },
  });
  const buf = new Uint8Array(await res.arrayBuffer());
  return { status: res.status, magic: [buf[0], buf[1]], cd: res.headers.get('content-disposition') };
}, CID);
check('文件：目录下载返回 gzip 包', dl.status === 200 && dl.magic[0] === 0x1f && dl.magic[1] === 0x8b, JSON.stringify(dl));

// 文件面板 UI：列目录 / 预览
await page.goto(`${BASE}/containers/${CID}`, { waitUntil: 'networkidle' });
await page.waitForTimeout(1200);
await page.locator('.ant-tabs-tab', { hasText: '文件系统' }).click();
await page.waitForTimeout(1500);
await page.locator('a.dp-mono', { hasText: /^app$/ }).first().click();
await page.waitForTimeout(1200);
const panelText = await page.locator('.ant-tabs-tabpane-active').innerText();
check('文件面板：/app 下能看到 index.html', panelText.includes('index.html'), panelText.slice(0, 80).replace(/\n/g, ' '));
await page.locator('.ant-table-row', { hasText: 'index.html' }).first().dblclick();
await page.waitForTimeout(1200);
const filePreview = await page.locator('.ant-modal-content').first().innerText();
check('文件面板：双击弹出预览并显示内容', filePreview.includes('hello'), filePreview.slice(0, 80).replace(/\n/g, ' '));
await page.keyboard.press('Escape');
await page.waitForTimeout(400);

// 右键菜单项
await page.locator('a.dp-mono', { hasText: 'index.html' }).first().click({ button: 'right' });
await page.waitForTimeout(600);
const menuText = await page.locator('.ant-dropdown-menu').first().innerText();
check(
  '文件面板：右键菜单含预览/下载/重命名/复制/剪切/移动/删除',
  ['预览', '下载', '重命名', '复制', '剪切', '移动', '粘贴', '删除'].every((k) => menuText.includes(k)),
  menuText.replace(/\n/g, '|'),
);
await page.keyboard.press('Escape');

// 清理
r = await fileCall('POST', `/containers/${CID}/files/delete`, { path: '/app/reg-dir', recursive: true });
check('文件：删除目录（递归）', r.status === 200, JSON.stringify(r.body).slice(0, 80));
// reg-copied.txt 已被移动走，单独建一个文件校验「删除文件」这条路径
await fileCall('PUT', `/containers/${CID}/files`, { path: '/app/reg-tmp.txt', content: 'x' });
r = await fileCall('POST', `/containers/${CID}/files/delete`, { path: '/app/reg-tmp.txt' });
check('文件：删除文件', r.status === 200, JSON.stringify(r.body).slice(0, 80));

// 4. 构建镜像页：上传上下文 → 流式构建 → 历史
await page.goto(`${BASE}/build`, { waitUntil: 'networkidle' });
await page.waitForTimeout(1200);
const buildText = await page.locator('body').innerText();
check('构建页可打开', buildText.includes('构建镜像') && buildText.includes('Dockerfile'), buildText.slice(0, 60).replace(/\n/g, ' '));


// ---------- H5 ----------
const mctx = await browser.newContext({
  viewport: { width: 390, height: 844 },
  isMobile: true,
  hasTouch: true,
  deviceScaleFactor: 3,
});
const mp = await mctx.newPage();
const mErrors = [];
mp.on('console', (m) => {
  if (m.type() === 'error') mErrors.push(m.text());
});
mp.on('pageerror', (e) => mErrors.push(String(e)));

await mp.goto(BASE, { waitUntil: 'networkidle' });
await mp.getByLabel('用户名').fill('admin');
await mp.getByLabel('密码').fill(PASSWORD);
await mp.locator('.dp-login-card button[type=submit]').click();
await mp.waitForSelector('.dp-tabbar', { timeout: 15000 });
check('H5 登录后出现底部 Tab', true);

await mp.goto(`${BASE}/settings`, { waitUntil: 'networkidle' });
await mp.waitForTimeout(1200);
await mp.getByRole('tab', { name: '系统设置' }).click();
await mp.waitForTimeout(900);
const h5Timeout = await mp.getByText('请求超时（秒）').count();
check('H5 设置页含超时项', h5Timeout > 0);

// H5 固定底栏不能压住页面最后一行内容（曾实测重叠 32px）
await mp.goto(`${BASE}/hosts`, { waitUntil: 'networkidle' });
await mp.waitForTimeout(1500);
const tabObstruction = await mp.evaluate(() => {
  window.scrollTo(0, document.body.scrollHeight);
  return new Promise((resolve) =>
    setTimeout(() => {
      const tab = document.querySelector('.dp-tabbar');
      const cards = [...document.querySelectorAll('.ant-space-item .ant-card')];
      if (!tab || !cards.length) return resolve({ ok: false, reason: 'no-tab-or-card' });
      const last = cards[cards.length - 1].getBoundingClientRect();
      const tb = tab.getBoundingClientRect();
      resolve({ ok: last.bottom <= tb.top, gap: Math.round(tb.top - last.bottom) });
    }, 300),
  );
});
check(
  'H5 底栏不遮挡最后一张集群卡片',
  tabObstruction.ok === true,
  JSON.stringify(tabObstruction),
);
// H5 终端：Tabs 吸顶后应能正常切到「终端」，且 Shell 选择来自容器探测
await mp.goto(`${BASE}/containers/web-frontend`, { waitUntil: 'networkidle' });
await mp.waitForSelector('.ant-tabs-nav', { timeout: 12000 });
// 真实用户路径：先切到「终端」，再滚到底，让整块终端进入视口。
// 顺序不能反：终端面板未渲染前页面更矮，先滚到底后切 tab 会因页面变高而停在半途。
await mp.getByRole('tab', { name: '终端' }).click();
await mp.waitForTimeout(2200);
await mp.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
await mp.waitForTimeout(700);
const h5Term = await mp.evaluate(() => {
  const tabbar = document.querySelector('.dp-tabbar').getBoundingClientRect();
  const nav = document.querySelector('.ant-tabs-nav').getBoundingClientRect();
  const term = document.querySelector('.dp-terminal')?.getBoundingClientRect();
  return {
    active: document.querySelector('.ant-tabs-tab-active')?.textContent?.trim(),
    hasSelect: !!document.querySelector('.ant-select'),
    status: /已连接|连接中|切换中|未连接/.test(document.body.innerText),
    navClearOfTabbar: nav.bottom <= tabbar.top,
    termClearOfTabbar: term ? term.bottom <= tabbar.top : null,
    docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
});
check('H5 能切到终端标签', h5Term.active === '终端', JSON.stringify(h5Term));
check('H5 终端有 Shell 下拉与连接状态', h5Term.hasSelect && h5Term.status, JSON.stringify(h5Term));
check('H5 终端不溢出且不被底栏遮挡', h5Term.docOverflow === 0 && h5Term.termClearOfTabbar === true, JSON.stringify(h5Term));

// H5 镜像详情：摘要 + 分层历史
await mp.goto(`${BASE}/images/sha256%3Aaaa111`, { waitUntil: 'networkidle' });
await mp.waitForSelector('.ant-table', { timeout: 12000 });
await mp.waitForTimeout(900);
const h5Img = await mp.evaluate(() => {
  const text = document.body.innerText;
  return {
    hasSummary: text.includes('架构') && text.includes('大小'),
    layers: document.querySelectorAll('.ant-table-tbody tr.ant-table-row').length,
    docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
});
check('H5 镜像详情含摘要与历史', h5Img.hasSummary && h5Img.layers >= 3, JSON.stringify(h5Img));
check('H5 镜像详情无横向溢出', h5Img.docOverflow === 0, `overflow=${h5Img.docOverflow}`);

// H5 网络/卷详情：移动端在卡片上点一下也能进，且不横向溢出
await mp.goto(`${BASE}/networks`, { waitUntil: 'networkidle' });
await mp.waitForTimeout(1200);
await mp.locator('.ant-card', { hasText: 'app-net' }).first().click();
await mp.waitForURL(/\/networks\/.+/, { timeout: 8000 });
await mp.locator('.ant-card', { hasText: '基本信息' }).first().waitFor({ timeout: 10000 });
const h5Net = await mp.evaluate(() => ({
  text: document.body.innerText,
  overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
}));
check(
  'H5 网络详情展示子网与接入容器',
  h5Net.text.includes('172.20.0.0/16') && h5Net.text.includes('接入的容器'),
  h5Net.text.slice(0, 60).replace(/\n/g, ' '),
);
check('H5 网络详情无横向溢出', h5Net.overflow === 0, `overflow=${h5Net.overflow}`);

await mp.goto(`${BASE}/volumes`, { waitUntil: 'networkidle' });
await mp.waitForTimeout(1200);
await mp.locator('.ant-card', { hasText: 'nfs-share' }).first().click();
await mp.waitForURL(/\/volumes\/.+/, { timeout: 8000 });
await mp.locator('.ant-card', { hasText: '基本信息' }).first().waitFor({ timeout: 10000 });
const h5Vol = await mp.evaluate(() => ({
  text: document.body.innerText,
  overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
}));
check(
  'H5 卷详情展示驱动选项',
  h5Vol.text.includes('driver_opts') && h5Vol.text.includes('type'),
  h5Vol.text.slice(0, 60).replace(/\n/g, ' '),
);
check('H5 卷详情无横向溢出', h5Vol.overflow === 0, `overflow=${h5Vol.overflow}`);

// H5/平板：宽表格必须退化成卡片，不能靠横向滚动藏列
// （审计日志的「目标/结果」、容器详情的 MAC/宿主 IP 都曾整列看不见）
const scrollTables = (target) =>
  target.evaluate(() => {
    const out = [];
    for (const t of document.querySelectorAll('.ant-table')) {
      const wrap = t.closest('.ant-table-content, .ant-table-body') ?? t;
      if (wrap.scrollWidth - wrap.clientWidth > 4) {
        out.push({ need: wrap.scrollWidth, have: wrap.clientWidth });
      }
    }
    return out;
  });

for (const [path, name] of [
  ['/audit', '审计日志'],
  ['/users', '用户'],
  ['/containers/a1b2c3d4e5f6a7b8c9d0e1f2', '容器详情'],
  ['/', '概览'],
]) {
  await mp.goto(`${BASE}${path}`, { waitUntil: 'networkidle' });
  await mp.waitForTimeout(1500);
  const st = await scrollTables(mp);
  check(`H5 ${name}：无需要横向滚动的表格`, st.length === 0, JSON.stringify(st));
}

await mp.goto(`${BASE}/audit`, { waitUntil: 'networkidle' });
await mp.waitForTimeout(1400);
const auditCardText = await mp.locator('.ant-tabs-tabpane-active, body').first().innerText();
check(
  'H5 审计日志：卡片含目标与结果',
  auditCardText.includes('目标') && auditCardText.includes('成功'),
  auditCardText.slice(0, 80).replace(/\n/g, ' '),
);
const auditDocOverflow = await mp.evaluate(
  () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
);
check('H5 审计日志：无横向溢出', auditDocOverflow === 0, `overflow=${auditDocOverflow}`);

// 平板宽度（1024）：桌面布局 + Sider 后内容区只有 ~800px，同样不能出现横向滚动的宽表
const tctx = await browser.newContext({ viewport: { width: 1024, height: 900 }, storageState: await mctx.storageState() });
const tp = await tctx.newPage();
for (const [path, name] of [
  ['/audit', '审计日志'],
  ['/containers/a1b2c3d4e5f6a7b8c9d0e1f2', '容器详情'],
]) {
  await tp.goto(`${BASE}${path}`, { waitUntil: 'networkidle' });
  await tp.waitForTimeout(1500);
  const st = await scrollTables(tp);
  check(`平板 ${name}：无需要横向滚动的表格`, st.length === 0, JSON.stringify(st));
}
await tctx.close();

check('H5 无意外控制台错误', mErrors.filter((t) => !/status of 401|status of 400/.test(t)).length === 0, mErrors.slice(0, 3).join(' | '));

await browser.close();

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 项通过`);
if (failed.length) {
  console.log('失败项：' + failed.map((f) => f.name).join(', '));
  process.exit(1);
}
