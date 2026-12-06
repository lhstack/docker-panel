/**
 * 第五轮：三个线上反馈的修复。
 *
 *  1. 网卡行选中网络后要能看到网段 / 网关 / 可用 IP 范围（设置静态 IP 不用先去别处查）
 *  2. 编辑容器保存重建后容器必须正常跑起来（而不是无限重启）
 *     —— 根因是 `Cmd` 数组与输入框字符串的往返：`["nginx","-g","daemon off;"]`
 *        拼成 `nginx -g daemon off;` 再按空格拆开就变成 4 段，nginx 报 invalid option
 *  3. Dockerfile 反解析要把所有层按「旧 → 新」拼出来，而不是只剩一条 RUN
 *
 * 运行：node web/e2e/_verify_round5.mjs [base-url]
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
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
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
check('有可用集群', Boolean(host), `${host?.name} (${host?.id})`);

// ---------- 1. 网卡 IP 段提示 ----------
await page.goto(`${BASE}/containers`, { waitUntil: 'networkidle' });
await page.waitForTimeout(1200);
await page.getByRole('button', { name: /新建容器|创建容器/ }).first().click();
await page.waitForTimeout(900);
const modal = page.locator('.ant-modal-content').filter({ hasText: '新建容器' }).first();
await modal.getByRole('tab', { name: /网络与端口/ }).first().click();
await page.waitForTimeout(600);

// 网络下拉本身就要带网段，用户不用先查
const nets = (await api('/api/networks')).body;
const withSubnet = (nets ?? []).find((n) => (n.subnets ?? []).some((s) => s.subnet && !s.subnet.includes(':')));
check('集群有带 IPv4 网段的网络', Boolean(withSubnet), withSubnet?.name ?? '无');

await modal.getByRole('button', { name: /添加网卡/ }).click();
await page.waitForTimeout(400);
await modal.locator('.cf-row-fields.cf-net .ant-select').nth(0).click();
await page.waitForTimeout(500);
const optTexts = await page.locator('.ant-select-item-option-content').allInnerTexts();
check(
  '网络下拉选项直接带网段',
  optTexts.some((t) => /\/\d+/.test(t)),
  optTexts.slice(0, 4).join(' | '),
);

if (withSubnet) {
  await page.locator('.ant-select-item-option-content').filter({ hasText: withSubnet.name }).first().click();
  await page.waitForTimeout(600);

  const hint = modal.locator('[data-testid="net-hint-0"]');
  check('选中网络后出现网段提示', (await hint.count()) === 1);
  const hintText = await hint.innerText();
  const subnet = withSubnet.subnets.find((s) => s.subnet && !s.subnet.includes(':')).subnet;
  check('提示里包含该网络的网段', hintText.includes(subnet), hintText.replace(/\n/g, ' ').slice(0, 90));
  check('提示里包含网关', !withSubnet.subnets[0].gateway || hintText.includes(withSubnet.subnets[0].gateway), hintText.slice(0, 90));
  check('提示里给出可填的地址范围', hintText.includes('可填'), hintText.replace(/\n/g, ' ').slice(0, 90));

  // 「填入建议地址」按钮要真的把值写进静态 IPv4
  const fillBtn = hint.getByRole('button', { name: /填入建议地址/ });
  check('有「填入建议地址」按钮', (await fillBtn.count()) === 1);
  await fillBtn.click();
  await page.waitForTimeout(400);
  const v4 = await modal.locator('input[aria-label="静态 IPv4"]').first().inputValue();
  check('建议地址被写入静态 IPv4', /^\d+\.\d+\.\d+\.\d+$/.test(v4), v4);
  // 不能等于网关（那是 Docker 自己占用的）
  const gw = withSubnet.subnets.find((s) => s.subnet && !s.subnet.includes(':')).gateway;
  check('建议地址不等于网关', !gw || v4 !== gw, `v4=${v4} gw=${gw}`);
}
await modal.getByRole('button', { name: /取\s*消/ }).first().click().catch(() => {});
await page.waitForTimeout(400);

// ---------- 3. Dockerfile 反解析 ----------
const images = (await api('/api/images')).body;
const external = (images ?? []).find((i) => i.tags.some((t) => t.includes('nginx')));
check('有可用于反解析的镜像', Boolean(external), external?.tags?.[0] ?? '');

if (external) {
  const detail = await api(`/api/images/${encodeURIComponent(external.id)}`);
  const rf = detail.body?.reconstructed;
  check('详情接口带反解析结果', Boolean(rf?.dockerfile));

  const lines = (rf?.dockerfile ?? '').split('\n').filter((l) => l && !l.startsWith('#'));
  check('反解析不是只剩一两条指令', lines.length >= 8, `${lines.length} 条指令`);

  // 断言来自「该镜像的历史里真实存在的指令」，而不是写死一组关键字 ——
  // 否则换个镜像（例如永远只有 FROM + CMD 的 distroless）就会假失败。
  const expected = new Set(
    (detail.body?.layers ?? [])
      .flatMap((l) => {
        const raw = String(l.created_by ?? '').trim();
        const m = /^(RUN|CMD|COPY|ADD|ENV|ARG|LABEL|EXPOSE|VOLUME|USER|WORKDIR|ENTRYPOINT|SHELL|HEALTHCHECK|STOPSIGNAL)\b/.exec(raw);
        if (m) return [m[1]];
        const nop = /^\/bin\/sh -c #\(nop\)\s+(\w+)/.exec(raw);
        if (nop) return [nop[1]];
        if (raw.startsWith('/bin/sh -c ') || raw.startsWith('RUN ')) return ['RUN'];
        return [];
      })
      .map((k) => (k === 'MAINTAINER' ? 'LABEL' : k)),
  );
  const keywords = lines.map((l) => l.split(' ')[0]);
  // 有一处例外：最底下那条「铺发行版 rootfs」的 ADD 会被还原成 FROM，
  // 正文里就不再重复出现（否则等于 FROM alpine 之后又铺一遍 alpine）
  const foldedIntoFrom = lines[0] !== 'FROM <base-image>';
  for (const kw of [...expected]) {
    if (kw === 'ADD' && foldedIntoFrom) {
      check('ADD <rootfs>.tar.gz 被折叠进 FROM（不重复铺 rootfs）', !(rf?.dockerfile ?? '').includes('minirootfs'), lines[0]);
      continue;
    }
    check(`反解析包含 ${kw}（该镜像历史里确实有）`, keywords.includes(kw), keywords.join(','));
  }

  check(
    'FROM 不是引用镜像自身（否则是循环）',
    !lines[0].includes(external.tags[0]) || lines[0].startsWith('FROM <base-image>'),
    lines[0],
  );

  // Docker 的 history 是新层在前；反解析必须把最旧的 ADD/ENV 放在前面、CMD 放在最后
  const idxEnv = lines.findIndex((l) => l.startsWith('ENV NGINX_VERSION'));
  const idxRun = lines.findIndex((l) => l.startsWith('RUN '));
  const idxCmd = lines.findIndex((l) => l.startsWith('CMD [') && l.includes('daemon off'));
  check('层顺序反转正确（旧层在前）', idxEnv >= 0 && idxRun > idxEnv && idxCmd > idxRun, `env=${idxEnv} run=${idxRun} cmd=${idxCmd}`);

  check(
    '不含 BuildKit 内部标记',
    !(rf?.dockerfile ?? '').includes('# buildkit'),
    (rf?.dockerfile ?? '').match(/# buildkit/g)?.length ?? 0,
  );
  check(
    '不含 Go map 形式的 EXPOSE',
    !(rf?.dockerfile ?? '').includes('map['),
    lines.find((l) => l.startsWith('EXPOSE')) ?? '-',
  );
  check(
    'exec 形式指令是合法 JSON 数组',
    lines.filter((l) => /^(CMD|ENTRYPOINT) /.test(l)).every((l) => {
      const body = l.slice(l.indexOf(' ') + 1);
      if (!body.startsWith('[')) return true;
      try {
        JSON.parse(body);
        return true;
      } catch {
        return false;
      }
    }),
    lines.filter((l) => /^(CMD|ENTRYPOINT) /.test(l)).join(' / '),
  );

  // 界面上要能复制到这份反解析结果
  await page.goto(`${BASE}/images/${encodeURIComponent(external.id)}`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(1500);
  await page.getByRole('button', { name: /预览 Dockerfile/ }).first().click();
  await page.waitForTimeout(800);
  const m = page.locator('.ant-modal-content').filter({ hasText: 'Dockerfile' }).last();
  const shown = await m.locator('pre').innerText();
  check('预览弹窗展示同样的反解析结果', shown.includes('FROM '), shown.slice(0, 40).replace(/\n/g, ' '));
  await m.getByRole('button', { name: /关\s*闭/ }).click();
  await page.waitForTimeout(300);
}

// ---------- 2. 编辑重建后容器必须能稳定运行 ----------
const probeName = `e2e-rebuild-${Date.now() % 100000}`;
const created = await api('/api/containers', {
  method: 'POST',
  body: JSON.stringify({
    name: probeName,
    image: external?.tags?.[0] ?? 'nginx:1.25-alpine',
    // 带空格的参数是这次 bug 的关键：'daemon off;' 必须保持成一段
    cmd: ['nginx', '-g', 'daemon off;'],
    restart_policy: 'no',
  }),
});
check('创建带多段参数的容器', created.status === 200 || created.status === 201, `status=${created.status}`);
const probeId = created.body?.id ?? '';

if (probeId) {
  await api(`/api/containers/${encodeURIComponent(probeId)}/action`, {
    method: 'POST',
    body: JSON.stringify({ action: 'start' }),
  });
  await page.waitForTimeout(4000);

  const info = await api(`/api/containers/${encodeURIComponent(probeId)}`);
  check('容器启动后不是 restarting', !info.body?.State?.Restarting, JSON.stringify(info.body?.State?.Status));
  check('容器保持 running', info.body?.State?.Running === true, String(info.body?.State?.Status));
  check(
    'Cmd 保持成 3 段而不是被空格拆坏',
    JSON.stringify(info.body?.Config?.Cmd) === JSON.stringify(['nginx', '-g', 'daemon off;']),
    JSON.stringify(info.body?.Config?.Cmd),
  );

  // 现在走 UI 的「编辑 → 保存重建」：回填必须能原样还原带空格的参数
  await page.goto(`${BASE}/containers/${encodeURIComponent(probeId)}`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(1500);
  await page.getByRole('button', { name: /编\s*辑/ }).first().click();
  await page.waitForTimeout(1200);
  const editModal = page.locator('.ant-modal-content').filter({ hasText: /编辑容器/ }).first();
  check('编辑弹窗打开', (await editModal.count()) === 1);
  const cmdValue = await editModal.locator('input[id="cmd"]').inputValue();
  check('CMD 回填时保留 quoted 形式', cmdValue.includes('"daemon off;"') || cmdValue.includes("'daemon off;'"), cmdValue);

  // 直接保存（不修改任何字段），重建后仍必须跑得起来
  await editModal.getByRole('button', { name: /保\s*存/ }).first().click();
  await page.waitForTimeout(8000);

  const after = await api('/api/containers');
  const rebuilt = (after.body ?? []).find((c) => c.name === probeName);
  check('重建后容器仍存在', Boolean(rebuilt), rebuilt?.state ?? '未找到');
  if (rebuilt) {
    const detail = await api(`/api/containers/${encodeURIComponent(rebuilt.id)}`);
    check(
      '重建后 Cmd 仍是 3 段（daemon off; 未被拆开）',
      JSON.stringify(detail.body?.Config?.Cmd) === JSON.stringify(['nginx', '-g', 'daemon off;']),
      JSON.stringify(detail.body?.Config?.Cmd),
    );
    check('重建后容器稳定 running（不是 restarting）', detail.body?.State?.Running === true && !detail.body?.State?.Restarting, JSON.stringify(detail.body?.State?.Status));
    await api(`/api/containers/${encodeURIComponent(rebuilt.id)}?force=true`, { method: 'DELETE' });
  }
}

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
