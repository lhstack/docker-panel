/**
 * 生成 README 用的页面截图。
 *
 * 与 `shots.mjs` 的区别：那个是「逐页整页截图供人工核对排布」（fullPage，图很高），
 * 这个是「README 展示图」—— 固定视口、统一尺寸、JPEG 压缩，控制仓库体积。
 *
 * 运行：node web/e2e/readme_shots.mjs <base-url> <admin-password> [outdir]
 * 默认输出到 docs/screenshots/
 */
import { chromium } from 'playwright-core';
import { mkdirSync } from 'node:fs';

const BASE = process.argv[2] ?? 'http://127.0.0.1:8787';
const PASSWORD = process.argv[3] ?? 'admin12345';
const OUT = process.argv[4] ?? new URL('../../docs/screenshots/', import.meta.url).pathname;

mkdirSync(OUT, { recursive: true });

const DESKTOP = { width: 1280, height: 800 };
const MOBILE = { width: 390, height: 844 };
const JPEG = { type: 'jpeg', quality: 82 };

const browser = await chromium.launch({
  executablePath: '/usr/bin/chromium',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
});

// 登录一次拿 storageState，后续每个 context 复用，避免反复登录被限流
const loginCtx = await browser.newContext({ viewport: DESKTOP });
const loginPage = await loginCtx.newPage();
await loginPage.goto(BASE, { waitUntil: 'networkidle' });
await loginPage.getByLabel('用户名').fill('admin');
await loginPage.getByLabel('密码').fill(PASSWORD);
await loginPage.getByRole('button', { name: /登\s*录/ }).click();
await loginPage.waitForSelector('.ant-layout', { timeout: 20000 });
await loginPage.waitForTimeout(1500);
const storage = await loginCtx.storageState();
await loginCtx.close();

async function newPage(viewport, mobile = false) {
  const ctx = await browser.newContext({
    viewport,
    storageState: storage,
    isMobile: mobile,
    hasTouch: mobile,
    deviceScaleFactor: 1,
    userAgent: mobile
      ? 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'
      : undefined,
  });
  const page = await ctx.newPage();
  page.on('console', (m) => {
    if (m.type() === 'error') console.log(`  [console.error] ${m.text().slice(0, 120)}`);
  });
  return { ctx, page };
}

async function shot(page, name) {
  await page.screenshot({ path: `${OUT}${name}.jpg`, ...JPEG });
  console.log(`${name}.jpg`);
}

// ---------------- 桌面端 ----------------
{
  const { ctx, page } = await newPage(DESKTOP);

  // 概览：CPU / 内存 / 网络趋势 + 主机状态
  await page.goto(`${BASE}/`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(2600); // 等 2 秒采样的图表画出趋势
  await shot(page, 'overview');

  // 容器列表（状态筛选 + IP 列）
  await page.goto(`${BASE}/containers`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(1500);
  await shot(page, 'containers');

  // 容器详情：实时资源趋势 + 网卡 / 端口 / 挂载
  await page.goto(`${BASE}/containers/a1b2c3d4e5f6a7b8c9d0e1f2`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(2600);
  await shot(page, 'container-detail');

  // 新建容器弹窗的「网络与端口」分区：多网卡 + 网段提示（本轮修复的重点）
  await page.goto(`${BASE}/containers`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(1200);
  await page.getByRole('button', { name: /新建容器|创建容器/ }).first().click();
  await page.waitForTimeout(900);
  const modal = page.locator('.ant-modal-content').filter({ hasText: '新建容器' }).first();
  await modal.getByRole('tab', { name: /网络与端口/ }).first().click();
  await page.waitForTimeout(600);
  await modal.getByRole('button', { name: /添加网卡/ }).click();
  await page.waitForTimeout(400);
  await modal.locator('.cf-row-fields.cf-net .ant-select').nth(0).click();
  await page.waitForTimeout(500);
  await page.locator('.ant-select-item-option-content').filter({ hasText: 'app-net' }).first().click();
  await page.waitForTimeout(800);
  await shot(page, 'container-create-network');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(600);

  // 镜像详情：逐层构建历史 + 反解析 Dockerfile
  await page.goto(`${BASE}/images`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(1400);
  await shot(page, 'images');

  await page.goto(`${BASE}/images/sha256%3Aaaa111`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(1600);
  await shot(page, 'image-detail');

  // Dockerfile 反解析弹窗（问题 3 的成果）。
  // 弹窗内容比常规视口高，单独用高一点的视口拍，否则「复制内容」按钮会被裁掉。
  {
    const tall = await newPage({ width: 1280, height: 1000 });
    await tall.page.goto(`${BASE}/images/sha256%3Aaaa111`, { waitUntil: 'networkidle' });
    await tall.page.waitForTimeout(1600);
    const preview = tall.page.getByRole('button', { name: /预览 Dockerfile/ }).first();
    if (await preview.count()) {
      await preview.click();
      await tall.page.waitForTimeout(900);
      await shot(tall.page, 'dockerfile-preview');
    }
    await tall.ctx.close();
  }

  // 构建（Dockerfile 编辑 + 构建历史）
  await page.goto(`${BASE}/build`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(1600);
  await shot(page, 'build');

  // 网络列表 / 详情
  await page.goto(`${BASE}/networks`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(1400);
  await shot(page, 'networks');

  await page.goto(`${BASE}/networks/net-app-002`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(1400);
  await shot(page, 'network-detail');

  // 存储卷（新建表单按类型给模板）
  await page.goto(`${BASE}/volumes`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(1400);
  await shot(page, 'volumes');

  // 守护进程参数：生效值 vs 草稿
  await page.goto(`${BASE}/system`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(1600);
  await shot(page, 'system');

  // 编排
  await page.goto(`${BASE}/compose`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(1500);
  await shot(page, 'compose');

  await ctx.close();
}

// ---------------- 移动端 (H5) ----------------
{
  const { ctx, page } = await newPage(MOBILE, true);

  await page.goto(`${BASE}/containers`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(1600);
  await shot(page, 'mobile-containers');

  await page.goto(`${BASE}/`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(2400);
  await shot(page, 'mobile-overview');

  await ctx.close();
}

await browser.close();
console.log(`\n输出目录: ${OUT}`);
