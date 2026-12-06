/**
 * 批量截图：用于人工检查各页面在窄屏下的实际排布。
 * 运行：node web/e2e/shots.mjs <base-url> <admin-password> <width> <outdir>
 */
import { chromium } from 'playwright-core';

const BASE = process.argv[2] ?? 'http://127.0.0.1:8787';
const PASSWORD = process.argv[3] ?? 'admin12345';
const WIDTH = Number(process.argv[4] ?? 375);
const OUT = process.argv[5] ?? '/tmp/shots';

const ROUTES = [
  ['/', 'overview'],
  ['/containers', 'containers'],
  ['/containers/a1b2c3d4e5f6a7b8c9d0e1f2', 'container-detail'],
  ['/images', 'images'],
  ['/images/sha256%3Aaaa111', 'image-detail'],
  ['/build', 'build'],
  ['/networks', 'networks'],
  ['/networks/net-app-002', 'network-detail'],
  ['/volumes', 'volumes'],
  ['/volumes/nfs-share', 'volume-detail'],
  ['/compose', 'compose'],
  ['/system', 'system'],
  ['/alerts', 'alerts'],
  ['/hosts', 'hosts'],
  ['/users', 'users'],
  ['/audit', 'audit'],
  ['/settings', 'settings'],
];

const browser = await chromium.launch({
  executablePath: '/usr/bin/chromium',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
});
const loginCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const lp = await loginCtx.newPage();
await lp.goto(BASE, { waitUntil: 'networkidle' });
await lp.getByLabel('用户名').fill('admin');
await lp.getByLabel('密码').fill(PASSWORD);
await lp.getByRole('button', { name: /登\s*录/ }).click();
await lp.waitForSelector('.ant-layout', { timeout: 20000 });
await lp.waitForTimeout(1200);
const storage = await loginCtx.storageState();
await loginCtx.close();

const mobile = WIDTH < 768;
const ctx = await browser.newContext({
  viewport: { width: WIDTH, height: mobile ? 844 : 900 },
  storageState: storage,
  isMobile: mobile,
  hasTouch: mobile,
  userAgent: mobile
    ? 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'
    : undefined,
});
const page = await ctx.newPage();

for (const [route, name] of ROUTES) {
  await page.goto(`${BASE}${route}`, { waitUntil: 'networkidle', timeout: 25000 });
  await page.waitForTimeout(1600);
  await page.screenshot({ path: `${OUT}/${name}-${WIDTH}.png`, fullPage: true });
  console.log(`${name}-${WIDTH}.png`);
}

await browser.close();
