/**
 * 容器创建 / 编辑弹窗重构的端到端验证。
 *
 * 关注点：
 *  1. 弹窗是横向宽弹窗，字段按 Tabs 分区（基础 / 网络与端口 / 存储 / 环境变量 / 系统与资源）
 *  2. 端口 / 挂载 / 环境变量 / sysctl / ulimit 都是行编辑器（可增删），不再是 TextArea
 *  3. 新增的系统参数（privileged / sysctl / cap / 静态 IP …）能真正提交并回填
 *  4. 编辑 = 重建：保存后配置真的生效
 */
import { chromium } from 'playwright-core';

const BASE = process.argv[2] ?? 'http://127.0.0.1:8787';
const PASSWORD = 'admin12345';
const CHROME = '/usr/bin/chromium';

const results = [];
function check(name, ok, extra = '') {
  results.push({ name, ok, extra });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra && !ok ? ` :: ${extra}` : ''}`);
}

const browser = await chromium.launch({
  executablePath: CHROME,
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
});
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await ctx.newPage();

await page.goto(`${BASE}/login`, { waitUntil: 'networkidle' });
await page.getByLabel('用户名').fill('admin');
await page.getByLabel('密码').fill(PASSWORD);
await page.getByRole('button', { name: /登\s*录/ }).click();
await page.waitForTimeout(1500);

// 选一台在线主机（不硬编码 id，regress.mjs 会重建集群）
const token = await page.evaluate(() => localStorage.getItem('dp_token'));
const hosts = await (
  await fetch(`${BASE}/api/hosts`, { headers: { authorization: `Bearer ${token}` } })
).json();
const host = hosts.find((h) => h.is_default) ?? hosts.find((h) => h.online) ?? hosts[0];
check('有可用集群', Boolean(host), JSON.stringify(hosts.map((h) => h.id)));

await page.goto(`${BASE}/containers`, { waitUntil: 'networkidle' });
await page.waitForTimeout(1200);

// ---------- 1. 打开新建弹窗 ----------
await page.getByRole('button', { name: /新建容器|创建容器/ }).first().click();
await page.waitForTimeout(900);

const modal = page.locator('.ant-modal-content').filter({ hasText: '新建容器' }).first();
check('新建容器弹窗打开', await modal.isVisible());

const box = await modal.boundingBox();
check('弹窗是横向宽弹窗（≥880px）', (box?.width ?? 0) >= 880, `width=${box?.width}`);
check(
  '弹窗高度不纵向拉长（≤ 780px）',
  (box?.height ?? 9999) <= 780,
  `height=${box?.height}`,
);

const tabText = await modal.locator('.ant-tabs-tab').allInnerTexts();
check(
  '表单按主题分区（Tabs）',
  ['基础', '网络与端口', '存储', '环境变量', '系统与资源', '高级'].every((t) =>
    tabText.some((x) => x.includes(t)),
  ),
  tabText.join('|'),
);
check('不再有「每行一条」的端口 TextArea', (await modal.locator('textarea').count()) === 0, `textarea=${await modal.locator('textarea').count()}`);

// ---------- 2. 基础字段 ----------
await modal.getByLabel('镜像').fill('nginx:1.25-alpine');
await modal.getByLabel('容器名称').fill('e2e-form-demo');
await modal.getByLabel('主机名').fill('form-host');
await modal.getByLabel('工作目录').fill('/usr/share/nginx/html');

// ---------- 3. 端口：行编辑器 ----------
await modal.getByRole('tab', { name: /网络与端口/ }).click();
await page.waitForTimeout(400);
await modal.getByRole('button', { name: /添加端口映射/ }).click();
await page.waitForTimeout(250);
const activePane = () => modal.locator('.ant-tabs-tabpane-active');
const paneRow = (i = 0) => activePane().locator('.cf-row').nth(i);

const portRow = paneRow(0);
const portInputs = portRow.locator('input');
check('端口行有宿主/容器/协议三个控件', (await portInputs.count()) === 3, `${await portInputs.count()}`);
await portInputs.nth(0).fill('18081');
await portInputs.nth(1).fill('80');
check(
  '端口行默认协议 tcp',
  (await portRow.locator('.ant-select-selection-item').first().innerText()) === 'TCP',
  await portRow.locator('.ant-select-selection-item').first().innerText(),
);

// 多网卡：每行一张网卡，各自配静态 IP / 别名
check('网络区块说明多网卡', (await modal.innerText()).includes('多网卡'));
await modal.getByRole('button', { name: /添加网卡/ }).click();
await page.waitForTimeout(400);
// 一张网卡 = 4 个控件（网络 / IPv4 / IPv6 / 别名），按顺序取最稳
const nicInputs = () => activePane().locator('.cf-row-fields.cf-net input');
// Select 的选中项 span 会吃掉 input 上的点击，这里点选择器容器本身
const nicSelect = () => activePane().locator('.cf-row-fields.cf-net .ant-select').nth(0);
await nicSelect().click();
await page.waitForTimeout(400);
const netOptions = await page.locator('.ant-select-item-option-content').allInnerTexts();
check('网络下拉来自 /api/networks（含默认项）', netOptions.some((t) => t.includes('bridge')), netOptions.join('|'));
await page.locator('.ant-select-item-option-content').filter({ hasText: 'app-net' }).first().click();
await page.waitForTimeout(400);
check(
  '网卡行已选中 app-net',
  (await activePane().locator('.cf-row-fields.cf-net').first().innerText()).includes('app-net'),
  await activePane().locator('.cf-row-fields.cf-net').first().innerText(),
);
await nicInputs().nth(1).fill('172.20.0.77');
check('第一张网卡的静态 IPv4 可填', (await nicInputs().nth(1).inputValue()) === '172.20.0.77');
await activePane().locator('.cf-row-fields.cf-net .ant-select').nth(1).click();
await page.keyboard.type('web');
await page.keyboard.press('Enter');
await page.waitForTimeout(200);

// 第二张网卡：证明「多网卡」真的能加多行
await modal.getByRole('button', { name: /添加网卡/ }).click();
await page.waitForTimeout(400);
check('可以添加多张网卡', (await nicInputs().count()) >= 8, `网卡输入框数=${await nicInputs().count()}`);

// ---------- 4. 存储：挂载行编辑器 ----------
await modal.getByRole('tab', { name: /存储/ }).click();
await page.waitForTimeout(400);
await modal.getByRole('button', { name: /添加挂载/ }).click();
await page.waitForTimeout(250);
const volRow = paneRow(0);
const volInputs = volRow.locator('input');
await volInputs.nth(0).fill('/tmp/e2e-form');
await volInputs.nth(1).fill('/usr/share/nginx/html');
await page.waitForTimeout(200);
const modeSelect = volRow.locator('.ant-select');
await modeSelect.click();
await page.waitForTimeout(300);
await page.locator('.ant-select-item-option-content').filter({ hasText: 'ro（只读）' }).first().click();
check('挂载行可选 ro 模式', (await modeSelect.innerText()).includes('ro'));

// tmpfs 行
await modal.getByRole('button', { name: /添加 tmpfs/ }).click();
await page.waitForTimeout(250);
const tmpfsRow = paneRow(1);
await tmpfsRow.locator('input').nth(0).fill('/run');
await tmpfsRow.locator('input').nth(1).fill('size=64m');
check('tmpfs 行可编辑', (await tmpfsRow.locator('input').nth(1).inputValue()) === 'size=64m');

// ---------- 5. 环境变量：行编辑器 + 快捷添加 ----------
await modal.getByRole('tab', { name: /环境变量/ }).click();
await page.waitForTimeout(400);
await modal.getByRole('button', { name: /添加环境变量/ }).click();
await page.waitForTimeout(250);
const envRow = paneRow(0);
await envRow.locator('input').nth(0).fill('TZ');
await envRow.locator('input').nth(1).fill('Asia/Shanghai');
check('环境变量 KEY/VALUE 分开编辑', (await envRow.locator('input').nth(1).inputValue()) === 'Asia/Shanghai');
const presetTags = await modal.locator('.ant-tag').allInnerTexts();
check('环境变量有快捷添加标签', presetTags.some((t) => t.includes('LANG')), presetTags.join('|'));

// ---------- 6. 系统与资源 ----------
await modal.getByRole('tab', { name: /系统与资源/ }).click();
await page.waitForTimeout(500);
const sysText = await modal.innerText();
check('存在特权模式开关', sysText.includes('特权模式'), sysText.slice(0, 200));
check('存在只读根文件系统开关', sysText.includes('只读根文件系统'));
check('存在 sysctl 区块', sysText.includes('sysctl'));
check('存在 ulimit 区块', sysText.includes('ulimit'));


// 打开特权模式 → 出警告条
const privSwitch = modal.locator('.ant-form-item').filter({ hasText: '特权模式' }).locator('.ant-switch').first();
await privSwitch.click();
await page.waitForTimeout(400);
check('开启特权模式后出现风险提示', (await modal.innerText()).includes('已开启特权模式'));

// sysctl 行
await modal.getByRole('button', { name: /添加 sysctl/ }).click();
await page.waitForTimeout(300);
const sysctlRow = paneRow(0);
await sysctlRow.locator('input').nth(0).fill('net.core.somaxconn');
await sysctlRow.locator('input').nth(1).fill('2048');
check('sysctl 行可编辑', (await sysctlRow.locator('input').nth(1).inputValue()) === '2048');

// ulimit 行
await modal.getByRole('button', { name: /添加 ulimit/ }).click();
await page.waitForTimeout(300);
const ulimitRow = paneRow(1);
await ulimitRow.locator('input').nth(0).fill('nofile');
await ulimitRow.locator('input').nth(1).fill('1024');
await ulimitRow.locator('input').nth(2).fill('2048');
check('ulimit soft/hard 分开填', (await ulimitRow.locator('input').nth(2).inputValue()) === '2048');

// capabilities（在「高级」分区）
await modal.getByRole('tab', { name: /高级/ }).click();
await page.waitForTimeout(500);
const advText = await modal.innerText();
check('高级分区有 capabilities', advText.includes('capabilities'), advText.slice(0, 120));
check('高级分区有 DNS / hosts', advText.includes('DNS 服务器') && advText.includes('hosts'));
check('高级分区有日志配置', advText.includes('日志驱动'));

await modal.getByLabel('增加 capabilities').click();
await page.keyboard.type('NET_ADMIN');
await page.keyboard.press('Enter');
// 收起下拉：点标题区域（不能用 Esc —— 现在 Esc 已不再关闭弹窗，但仍会先收起 Select，
// 这里点空白处更贴近真实用户操作）
await modal.locator('.ant-modal-title').click();
await page.waitForTimeout(300);
const capText = await modal
  .locator('.ant-form-item')
  .filter({ hasText: '增加 capabilities' })
  .locator('.ant-select-selection-item')
  .first()
  .innerText()
  .catch(() => '');
check('capabilities 可添加', capText.includes('NET_ADMIN'), capText);

// ---------- 7. 提交 ----------
await page.locator('.ant-modal-footer').getByRole('button', { name: /创\s*建/ }).click();
await page.waitForTimeout(2500);

const created = await (
  await fetch(`${BASE}/api/containers?all=true&host_id=${host.id}`, {
    headers: { authorization: `Bearer ${token}` },
  })
).json();
const demo = created.find((c) => c.name === 'e2e-form-demo');
check('容器创建成功', Boolean(demo), JSON.stringify(created.map((c) => c.name)));

if (demo) {
  const insp = await (
    await fetch(`${BASE}/api/containers/${demo.id}?host_id=${host.id}`, {
      headers: { authorization: `Bearer ${token}` },
    })
  ).json();
  const hc = insp.HostConfig ?? {};
  check('privileged 真的提交到后端', hc.Privileged === true, JSON.stringify(hc.Privileged));
  check(
    'sysctl 真的提交到后端',
    hc.Sysctls?.['net.core.somaxconn'] === '2048',
    JSON.stringify(hc.Sysctls),
  );
  check(
    'ulimit 真的提交到后端',
    (hc.Ulimits ?? []).some((u) => u.Name === 'nofile' && u.Soft === 1024 && u.Hard === 2048),
    JSON.stringify(hc.Ulimits),
  );
  check('cap_add 真的提交到后端', (hc.CapAdd ?? []).includes('NET_ADMIN'), JSON.stringify(hc.CapAdd));
  check('tmpfs 真的提交到后端', Object.keys(hc.Tmpfs ?? {}).includes('/run'), JSON.stringify(hc.Tmpfs));
  check('端口映射真的提交到后端', !!hc.PortBindings?.['80/tcp'], JSON.stringify(hc.PortBindings));
  check(
    '挂载以 ro 落地',
    (hc.Binds ?? []).some((b) => b.includes('/tmp/e2e-form:/usr/share/nginx/html:ro')),
    JSON.stringify(hc.Binds),
  );
  check(
    'hostname 落地',
    insp.Config?.Hostname === 'form-host',
    JSON.stringify(insp.Config?.Hostname),
  );

  // ---------- 8. 编辑弹窗回填 ----------
  await page.goto(`${BASE}/containers/${demo.id}`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(1500);
  const editBtn = page.getByRole('button', { name: /编辑/ }).first();
  if (await editBtn.count()) {
    await editBtn.click();
  } else {
    await page.goto(`${BASE}/containers`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(1200);
    const row = page.locator('tr').filter({ hasText: 'e2e-form-demo' }).first();
    await row.getByRole('button', { name: /编辑/ }).first().click();
  }
  await page.waitForTimeout(2000);

  const editModal = page.locator('.ant-modal-content').filter({ hasText: '编辑容器' }).first();
  check('编辑弹窗打开', await editModal.isVisible());
  const editBox = await editModal.boundingBox();
  check('编辑弹窗同样是横向宽弹窗', (editBox?.width ?? 0) >= 880, `width=${editBox?.width}`);
  // 镜像栏是 Select mode="tags"：选中的值渲染成 .ant-select-selection-item，
  // 不再是 input 的 value（input 只是搜索框，选中后为空）。
  const editImageItem = editModal
    .locator('.ant-form-item')
    .filter({ hasText: '镜像' })
    .first()
    .locator('.ant-select-selection-item')
    .first();
  check(
    '编辑回填镜像',
    (await editImageItem.innerText()).trim() === 'nginx:1.25-alpine',
    await editImageItem.innerText(),
  );
  check(
    '编辑回填 hostname',
    (await editModal.getByLabel('主机名').inputValue()) === 'form-host',
    await editModal.getByLabel('主机名').inputValue(),
  );

  await editModal.getByRole('tab', { name: /网络与端口/ }).click();
  await page.waitForTimeout(500);
  const editPane = editModal.locator('.ant-tabs-tabpane-active');
  const editPortInputs = editPane.locator('.cf-row').first().locator('input');
  check(
    '编辑回填端口行',
    (await editPortInputs.nth(0).inputValue()) === '18081' &&
      (await editPortInputs.nth(1).inputValue()) === '80',
    `${await editPortInputs.nth(0).inputValue()} -> ${await editPortInputs.nth(1).inputValue()}`,
  );

  // 多网卡回填：inspect 的 Networks 有几个就应回填几行，静态 IP 不能丢
  const editNicInputs = editPane.locator('.cf-row-fields.cf-net input');
  check(
    '编辑回填网卡行',
    (await editNicInputs.count()) >= 4,
    `网卡输入框数=${await editNicInputs.count()}`,
  );
  check(
    '编辑回填静态 IPv4（不丢失用户配置）',
    (await editNicInputs.nth(1).inputValue()) === '172.20.0.77',
    await editNicInputs.nth(1).inputValue().catch(() => ''),
  );

  await editModal.getByRole('tab', { name: /存储/ }).click();
  await page.waitForTimeout(400);
  const editVol = editPane.locator('.cf-row').first().locator('input');
  check(
    '编辑回填挂载',
    (await editVol.nth(0).inputValue()) === '/tmp/e2e-form',
    await editVol.nth(0).inputValue(),
  );

  await editModal.getByRole('tab', { name: /系统与资源/ }).click();
  await page.waitForTimeout(500);
  const privOn = await editModal
    .locator('.ant-form-item')
    .filter({ hasText: '特权模式' })
    .locator('.ant-switch')
    .first()
    .getAttribute('aria-checked');
  check('编辑回填 privileged 状态', privOn === 'true', String(privOn));

  const editSysctlInputs = editPane.locator('#sysctls_0_key');
  check(
    '编辑回填 sysctl 行',
    (await editSysctlInputs.inputValue().catch(() => '')) === 'net.core.somaxconn',
    await editSysctlInputs.inputValue().catch(() => ''),
  );
  const editUlimit = editPane.locator('#ulimits_0_name');
  check(
    '编辑回填 ulimit 行',
    (await editUlimit.inputValue().catch(() => '')) === 'nofile',
    await editUlimit.inputValue().catch(() => ''),
  );

  await page.locator('.ant-modal-footer').getByRole('button', { name: /取\s*消/ }).click();
  await page.waitForTimeout(600);

  // 清理
  await fetch(`${BASE}/api/containers/${demo.id}?host_id=${host.id}&force=true`, {
    method: 'DELETE',
    headers: { authorization: `Bearer ${token}` },
  });
}

// ---------- 9. 校验规则仍然生效 ----------
await page.goto(`${BASE}/containers`, { waitUntil: 'networkidle' });
await page.waitForTimeout(1200);
await page.getByRole('button', { name: /新建容器|创建容器/ }).first().click();
await page.waitForTimeout(800);
const m2 = page.locator('.ant-modal-content').filter({ hasText: '新建容器' }).first();
await m2.getByLabel('镜像').fill('nginx:1.25-alpine');
await m2.getByRole('tab', { name: /网络与端口/ }).click();
await page.waitForTimeout(400);
await m2.getByRole('button', { name: /添加端口映射/ }).click();
await page.waitForTimeout(300);
const m2Pane = m2.locator('.ant-tabs-tabpane-active');
const badPort = m2Pane.locator('.cf-row').first().locator('input');
await badPort.nth(0).fill('18082');
// 容器端口留空 → 提交时应被拦
await page.locator('.ant-modal-footer').getByRole('button', { name: /创\s*建/ }).click();
await page.waitForTimeout(900);
check('容器端口留空被拦截', (await page.locator('.ant-modal-content').filter({ hasText: '新建容器' }).count()) === 1);

// 挂载目标非绝对路径 → 拦截
const badPort2 = m2Pane.locator('.cf-row').first().locator('input');
await badPort2.nth(1).fill('80');
await m2.getByRole('tab', { name: /存储/ }).click();
await page.waitForTimeout(400);
await m2.getByRole('button', { name: /添加挂载/ }).click();
await page.waitForTimeout(300);
const badVol = m2Pane.locator('.cf-row').first().locator('input');
await badVol.nth(0).fill('/tmp/x');
await badVol.nth(1).fill('relative/path');
await page.locator('.ant-modal-footer').getByRole('button', { name: /创\s*建/ }).click();
await page.waitForTimeout(900);
const toastText = await page.locator('.ant-message').innerText().catch(() => '');
const fieldErr = await page.locator('.ant-form-item-explain-error').allInnerTexts();
check(
  '非绝对路径挂载被拦截并提示',
  toastText.includes('绝对路径') || fieldErr.some((t) => t.includes('绝对路径')),
  `toast=${toastText} fields=${fieldErr.join('|')}`,
);

await page.locator('.ant-modal-footer').getByRole('button', { name: /取\s*消/ }).click();

await page.screenshot({ path: '/tmp/shots/form-modal.png', fullPage: false });

await browser.close();

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) {
  console.log('失败项：');
  for (const f of failed) console.log(` - ${f.name} ${f.extra}`);
  process.exit(1);
}
