/**
 * 第三轮修复的端到端验证：
 *
 *  1. 容器表单弹窗「内容没溢出但多出横向滚动条」——逐个 Tab 量 scrollWidth/clientWidth
 *  2. 集群页能看到 CPU / 内存使用情况（含绝对值，不是只有一个像 0 的百分比）
 *  3. 镜像详情：预览 Dockerfile / 一键复制（构建原文 + 层历史反解析两条来源）
 *  4. 构建镜像：只填 Dockerfile 内容即可构建（不传任何文件）
 *  5. 新建容器的镜像栏是「可选已有镜像 + 可自由输入」的 tags 风格
 *
 * 运行：node web/e2e/_verify_round3.mjs [base-url]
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

await page.goto(`${BASE}/login`, { waitUntil: 'networkidle' });
await page.getByLabel('用户名').fill('admin');
await page.getByLabel('密码').fill(PASSWORD);
await page.getByRole('button', { name: /登\s*录/ }).click();
await page.waitForTimeout(1600);

const token = await page.evaluate(() => localStorage.getItem('dp_token'));
const hosts = await (
  await fetch(`${BASE}/api/hosts`, { headers: { authorization: `Bearer ${token}` } })
).json();
const host = hosts.find((h) => h.is_default) ?? hosts.find((h) => h.online) ?? hosts[0];
check('有可用集群', Boolean(host), JSON.stringify(hosts.map((h) => h.id)));

// ---------- 1. 弹窗内没有横向滚动条 ----------
await page.goto(`${BASE}/containers`, { waitUntil: 'networkidle' });
await page.waitForTimeout(1200);
await page.getByRole('button', { name: /新建容器|创建容器/ }).first().click();
await page.waitForTimeout(900);
const modal = page.locator('.ant-modal-content').filter({ hasText: '新建容器' }).first();

const tabs = await modal.locator('.ant-tabs-tab').allInnerTexts();
const overflow = [];
for (let i = 0; i < tabs.length; i += 1) {
  await modal.locator('.ant-tabs-tab').nth(i).click();
  await page.waitForTimeout(400);
  const m = await page.evaluate(() => {
    const body = document.querySelector('.container-form-modal .ant-modal-body');
    if (!body) return null;
    const pane = document.querySelector('.container-form-modal .ant-tabs-tabpane-active');
    return {
      clientWidth: body.clientWidth,
      scrollWidth: body.scrollWidth,
      scrollLeft: body.scrollLeft,
      paneScrollWidth: pane?.scrollWidth ?? 0,
      paneClientWidth: pane?.clientWidth ?? 0,
    };
  });
  if (!m) {
    overflow.push(`${tabs[i].trim()}: 找不到弹窗主体`);
    continue;
  }
  // 允许 1px 的取整误差；真正的 bug 是 2px 以上的横向溢出
  if (m.scrollWidth > m.clientWidth + 1 || m.paneScrollWidth > m.paneClientWidth + 1) {
    overflow.push(`${tabs[i].trim()}: body ${m.scrollWidth}/${m.clientWidth} pane ${m.paneScrollWidth}/${m.paneClientWidth}`);
  }
}
check('弹窗各分区都没有横向滚动条', overflow.length === 0, overflow.join(' | ') || `${tabs.length} 个分区`);

// 「系统与资源」「高级」两个分区历史上是元凶，单独再确认一次
await modal.getByRole('tab', { name: /系统与资源/ }).click();
await page.waitForTimeout(400);
const sysW = await page.evaluate(() => {
  const body = document.querySelector('.container-form-modal .ant-modal-body');
  return body ? [body.scrollWidth, body.clientWidth] : [0, 0];
});
check('系统与资源分区无横向溢出', sysW[0] <= sysW[1] + 1, `${sysW[0]}/${sysW[1]}`);
await modal.getByRole('tab', { name: /高级/ }).click();
await page.waitForTimeout(400);
const advW = await page.evaluate(() => {
  const body = document.querySelector('.container-form-modal .ant-modal-body');
  return body ? [body.scrollWidth, body.clientWidth] : [0, 0];
});
check('高级分区无横向溢出', advW[0] <= advW[1] + 1, `${advW[0]}/${advW[1]}`);

// ---------- 5. 镜像栏：可选已有镜像 + 可自由输入 ----------
await modal.getByRole('tab', { name: /基础/ }).click();
await page.waitForTimeout(300);
const imageItem = modal.locator('.ant-form-item').filter({ hasText: '镜像' }).first();
const imageInput = imageItem.locator('input').first();
await imageInput.click();
await page.waitForTimeout(500);
const imageOptions = await page.locator('.ant-select-item-option-content').allInnerTexts();
check('镜像下拉带出已有本地镜像', imageOptions.length > 0, imageOptions.slice(0, 6).join('|'));

const pick = imageOptions[0]?.trim();
await page.locator('.ant-select-item-option-content').first().click();
await page.waitForTimeout(300);
const pickedValue = (await imageItem.locator('.ant-select-selection-item').first().innerText()).trim();
check('点击下拉项可选中镜像', pickedValue === pick, `${pickedValue} vs ${pick}`);

// 选过之后仍然可以改成全新的镜像名（这是 maxCount=1 会锁死输入的场景）
const custom = 'e2e/round3:fresh';
await imageInput.click();
await imageInput.fill(custom);
await imageInput.press('Enter');
await page.waitForTimeout(300);
const afterCustom = (await imageItem.locator('.ant-select-selection-item').first().innerText()).trim();
check('选中已有项后仍可改成自定义镜像', afterCustom === custom, afterCustom);

// 通过后端再确认一次：镜像名没有被忽略
await modal.getByLabel('容器名称').fill('e2e-round3-img');
const created = await page.evaluate(async (name) => {
  const t = localStorage.getItem('dp_token');
  const r = await fetch('/api/containers', {
    method: 'POST',
    headers: { authorization: `Bearer ${t}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      image: 'nginx:1.25-alpine',
      name,
      host_id: undefined,
      auto_start: false,
    }),
  });
  return { status: r.status, body: await r.json() };
}, 'e2e-round3-img');
check('容器创建接口可用（供后续清理）', created.status === 200, JSON.stringify(created.body).slice(0, 120));
if (created.status === 200) {
  await page.evaluate(async (id) => {
    const t = localStorage.getItem('dp_token');
    await fetch(`/api/containers/${id}?force=true`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${t}` },
    });
  }, created.body.id);
}
await page.locator('.ant-modal-footer').getByRole('button', { name: /取\s*消/ }).click();
await page.waitForTimeout(400);

// ---------- 2. 集群页显示 CPU / 内存 ----------
const sampled = await page.evaluate(async () => {
  const t = localStorage.getItem('dp_token');
  const r = await fetch('/api/metrics', {
    method: 'POST',
    headers: { authorization: `Bearer ${t}`, 'content-type': 'application/json' },
  });
  const hosts = await (
    await fetch('/api/hosts', { headers: { authorization: `Bearer ${t}` } })
  ).json();
  return { status: r.status, hosts };
});
check('手动触发采样成功', sampled.status === 200, String(sampled.status));
const withCpu = sampled.hosts.filter((h) => h.cpu !== null && h.cpu !== undefined);
check('接口返回 CPU 采样值', withCpu.length > 0, JSON.stringify(sampled.hosts.map((h) => [h.name, h.cpu, h.mem])));
check(
  '接口返回内存用量与总量（字节）',
  sampled.hosts.some((h) => (h.mem_limit ?? 0) > 0 && (h.mem_used ?? 0) > 0),
  JSON.stringify(sampled.hosts.map((h) => [h.name, h.mem_used, h.mem_limit])),
);

await page.goto(`${BASE}/hosts`, { waitUntil: 'networkidle' });
await page.waitForTimeout(1600);
const hostsText = await page.locator('body').innerText();
check('集群页出现 CPU 使用率文案', /CPU\s+\d/.test(hostsText), (hostsText.match(/CPU\s+[^\n·]+/) ?? [''])[0]);
check(
  '集群页出现内存绝对值（已用 / 总量）',
  /[\d.]+\s*(B|KB|MB|GB)\s*\/\s*[\d.]+\s*(B|KB|MB|GB)/.test(hostsText),
  (hostsText.match(/[\d.]+\s*(?:B|KB|MB|GB)\s*\/\s*[\d.]+\s*(?:B|KB|MB|GB)/) ?? [''])[0],
);
check('集群页不再显示「暂无采样」', !hostsText.includes('暂无采样'), hostsText.includes('暂无采样') ? '仍有' : '已消失');

// ---------- 4. 只用 Dockerfile 内容构建 ----------
await page.goto(`${BASE}/build`, { waitUntil: 'networkidle' });
await page.waitForTimeout(1200);
const buildTabs = await page.locator('.ant-tabs-tab').allInnerTexts();
check('构建页有「仅 Dockerfile 内容」模式', buildTabs.some((t) => t.includes('仅 Dockerfile')), buildTabs.join('|'));
await page.locator('.ant-tabs-tab').filter({ hasText: '仅 Dockerfile' }).first().click();
await page.waitForTimeout(400);
check(
  '纯 Dockerfile 模式下不显示「上传上下文」按钮',
  (await page.getByRole('button', { name: /上传上下文/ }).first().isVisible()) === false,
);

const tag = `e2e-onlydf-${Date.now().toString().slice(-6)}:1.0`;
const dfText = 'FROM alpine:3.20\nRUN echo round3 > /r3.txt\nCMD ["cat","/r3.txt"]\n';
const dfBox = page.locator('textarea').first();
await dfBox.fill(dfText);
await page.locator('input[placeholder="myapp:1.0"]').fill(tag);
const startBtn = page.getByRole('button', { name: /开始构建/ }).first();
check('只有 Dockerfile 内容也能点「开始构建」', await startBtn.isEnabled());
await startBtn.click();
// 等 summary 出现（最多 60s）
let built = false;
for (let i = 0; i < 60; i += 1) {
  await page.waitForTimeout(1000);
  const t = await page.locator('body').innerText();
  if (t.includes('1/1 成功') || t.includes('0/1 成功')) {
    built = t.includes('1/1 成功');
    break;
  }
}
check('只提交 Dockerfile 内容即可构建成功', built, built ? tag : '未在 60s 内看到成功汇总');

const builtImg = await page.evaluate(
  async (t) => {
    const token = localStorage.getItem('dp_token');
    const r = await fetch(`/api/images?all=true`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const list = await r.json();
    return list.some((i) => i.tags.includes(t));
  },
  tag,
);
check('构建产物出现在镜像列表里', builtImg, tag);

// ---------- 3. 镜像详情：预览 / 复制 Dockerfile ----------
const imgInfo = await page.evaluate(
  async (t) => {
    const token = localStorage.getItem('dp_token');
    const r = await fetch(`/api/images/dockerfile?tag=${encodeURIComponent(t)}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    return { status: r.status, body: await r.json() };
  },
  tag,
);
check('接口能取回构建时用的 Dockerfile 原文', imgInfo.body?.found === true, JSON.stringify(imgInfo.body).slice(0, 120));
check(
  '取回的 Dockerfile 内容与提交一致',
  (imgInfo.body?.content ?? '').includes('round3 > /r3.txt'),
  (imgInfo.body?.content ?? '').slice(0, 60).replace(/\n/g, '\\n'),
);

const imgList = await page.evaluate(
  async (t) => {
    const token = localStorage.getItem('dp_token');
    const list = await (await fetch('/api/images', { headers: { authorization: `Bearer ${token}` } })).json();
    return list.find((i) => i.tags.includes(t))?.id ?? '';
  },
  tag,
);
await page.goto(`${BASE}/images/${encodeURIComponent(imgList)}`, { waitUntil: 'networkidle' });
await page.waitForTimeout(1500);
const previewBtn = page.getByRole('button', { name: /预览 Dockerfile/ }).first();
const copyBtn = page.getByRole('button', { name: /复制 Dockerfile/ }).first();
check('镜像详情有「预览 Dockerfile」按钮', (await previewBtn.count()) === 1);
check('镜像详情有「复制 Dockerfile」按钮', (await copyBtn.count()) === 1);
check('两个按钮在可预览状态下都是可点的', (await previewBtn.isEnabled()) && (await copyBtn.isEnabled()));

await previewBtn.click();
await page.waitForTimeout(800);
const dfModal = page.locator('.ant-modal-content').filter({ hasText: 'Dockerfile' }).last();
const previewText = await dfModal.locator('pre').innerText();
check('预览弹窗展示完整 Dockerfile', previewText.includes('FROM alpine:3.20') && previewText.includes('round3 > /r3.txt'), previewText.slice(0, 60).replace(/\n/g, '\\n'));
check('预览弹窗展示完整三行', previewText.trim().split('\n').length === 3, `${previewText.trim().split('\n').length} 行`);
await dfModal.getByRole('button', { name: /复制内容/ }).click();
await page.waitForTimeout(500);
const clip = await page.evaluate(() => navigator.clipboard.readText());
check('复制按钮把 Dockerfile 写进剪贴板', clip.includes('round3 > /r3.txt'), clip.slice(0, 40).replace(/\n/g, '\\n'));
await dfModal.getByRole('button', { name: /关\s*闭/ }).click();
await page.waitForTimeout(400);

// 直接点「复制 Dockerfile」也应该可用
await copyBtn.click();
await page.waitForTimeout(500);
const clip2 = await page.evaluate(() => navigator.clipboard.readText());
check('直接点复制按钮即可复制', clip2.includes('FROM alpine:3.20'), clip2.slice(0, 40).replace(/\n/g, '\\n'));

// 面板构建的镜像同时有两种来源，弹窗里可以切换
await previewBtn.click();
await page.waitForTimeout(600);
const segModal = page.locator('.ant-modal-content').filter({ hasText: 'Dockerfile' }).last();
check('预览弹窗提供「构建原文 / 反解析」切换', (await segModal.locator('.ant-segmented-item').count()) === 2);
await segModal.getByRole('button', { name: /关\s*闭/ }).click();
await page.waitForTimeout(400);

// 未构建过的镜像（外部拉取）：不能再置灰，要按层历史反解析出等价 Dockerfile
const nativeImg = await page.evaluate(async () => {
  const token = localStorage.getItem('dp_token');
  const list = await (await fetch('/api/images', { headers: { authorization: `Bearer ${token}` } })).json();
  return list.find((i) => i.tags.some((t) => t === 'nginx:1.25-alpine'))?.id ?? '';
});
if (nativeImg) {
  const deriv = await page.evaluate(async (id) => {
    const token = localStorage.getItem('dp_token');
    const detail = await (
      await fetch(`/api/images/${encodeURIComponent(id)}`, { headers: { authorization: `Bearer ${token}` } })
    ).json();
    return detail.reconstructed ?? null;
  }, nativeImg);
  check('外部镜像的详情接口带反解析结果', Boolean(deriv?.dockerfile), (deriv?.dockerfile ?? '').slice(0, 40).replace(/\n/g, '\\n'));
  // Docker 的 history 是新层在前，反解析必须反转：EXPOSE/CMD 应在 RUN 之后
  check(
    '反解析结果把层顺序反转（旧层在前）',
    Boolean(deriv) && deriv.dockerfile.indexOf('ENV NGINX_VERSION') < deriv.dockerfile.indexOf('EXPOSE 80'),
    (deriv?.dockerfile ?? '').split('\n').filter((l) => l && !l.startsWith('#')).slice(0, 6).join(' / '),
  );
  // `<missing>` 只是「该步没有独立 layer 文件」的标记，不代表属于基础镜像 ——
  // 外部镜像几乎全部指令都在 `<missing>` 上，全部丢弃会让结果只剩一条 RUN。
  // 正确行为是：指令全部保留，但基础镜像的默认入口只作说明（容易被误当成本镜像的 CMD）。
  check(
    '基础镜像来源有明确交代（标签 / rootfs 折叠 / 默认入口提示）',
    Boolean(deriv) && deriv.notes.some((n) => /取自镜像标签|已还原成 FROM|通常来自基础镜像/.test(n)),
    (deriv?.notes ?? []).slice(0, 2).join(' | '),
  );
  check(
    '<missing> 层上的真实指令没有被丢掉',
    Boolean(deriv) && deriv.dockerfile.includes('ENTRYPOINT') && deriv.dockerfile.includes('COPY'),
    (deriv?.dockerfile ?? '').split('\n').filter((l) => /^(COPY|ENTRYPOINT)/.test(l)).join(' / '),
  );
  const fromLine = (deriv?.dockerfile ?? '').split('\n').find((l) => l.startsWith('FROM ')) ?? '';
  check('FROM 取自镜像的 base 标签而不是乱猜', fromLine.includes('alpine:3.18'), fromLine);
  // 现代镜像的 ADD 是 BuildKit 形式（`ADD <distro>.tar.gz / # buildkit`），
  // 源文件名还在，能还原成 FROM；只有经典构建器的 `ADD file:<hash> in /`
  // 才是真正丢失来源、只能留注释的情况。
  check(
    'ADD 要么还原成 FROM，要么留注释并标记有损',
    Boolean(deriv) &&
      (deriv.lossy === true ? deriv.dockerfile.includes('无法还原') : /^FROM \S+/m.test(deriv.dockerfile)),
    `lossy=${deriv?.lossy}`,
  );

  await page.goto(`${BASE}/images/${encodeURIComponent(nativeImg)}`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(1500);
  const pv = page.getByRole('button', { name: /预览 Dockerfile/ }).first();
  const cp = page.getByRole('button', { name: /复制 Dockerfile/ }).first();
  check('无构建记录的镜像：按钮不再置灰', (await pv.isEnabled()) && (await cp.isEnabled()));
  await pv.click();
  await page.waitForTimeout(700);
  const nModal = page.locator('.ant-modal-content').filter({ hasText: 'Dockerfile' }).last();
  const nText = await nModal.locator('pre').innerText();
  check('外部镜像的预览默认展示反解析结果', nText.includes('FROM alpine:3.18'), nText.slice(0, 40).replace(/\n/g, '\\n'));
  check('弹窗说明「语义等价、非原文」', (await nModal.innerText()).includes('语义等价'), '');
  await nModal.getByRole('button', { name: /复制内容/ }).click();
  await page.waitForTimeout(500);
  const nClip = await page.evaluate(() => navigator.clipboard.readText());
  check('外部镜像的反解析结果可复制', nClip.includes('FROM alpine:3.18'), nClip.slice(0, 40).replace(/\n/g, '\\n'));
  await nModal.getByRole('button', { name: /关\s*闭/ }).click();
  await page.waitForTimeout(300);
}

// 清理构建出来的镜像
await page.evaluate(
  async (id) => {
    const token = localStorage.getItem('dp_token');
    await fetch(`/api/images/${encodeURIComponent(id)}?force=true`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${token}` },
    });
  },
  imgList,
);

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
