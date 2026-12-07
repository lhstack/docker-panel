/**
 * 验证桌面端免登录：
 *  1. 打开后直接进入面板，不出现登录表单
 *  2. 用户菜单里没有「退出登录」
 *  3. 管理员专属页面可以直接访问（后端注入了本地管理员）
 *
 * 运行：node web/e2e/_verify_desktop_nologin.mjs http://127.0.0.1:8905
 */
import { chromium } from 'playwright-core';

const BASE = process.argv[2] ?? 'http://127.0.0.1:8905';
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

await page.goto(BASE, { waitUntil: 'networkidle' });

// 1) 直接进面板：应出现侧边栏，且没有密码输入框
await page.waitForSelector('.ant-layout-sider, .dp-tabbar', { timeout: 20000 });
check('打开即进入面板（未停在登录页）', true);
check('页面上没有密码输入框', (await page.locator('input[type="password"]').count()) === 0);

// 2) 用户菜单里没有「退出登录」
await page.locator('.ant-avatar').first().click();
await page.waitForTimeout(600);
const menuText = await page.locator('.ant-dropdown-menu').innerText().catch(() => '');
check('用户菜单不含「退出登录」', !menuText.includes('退出登录'), menuText.replace(/\n/g, ' | '));
check('用户菜单显示本机用户', menuText.includes('本机用户'));

// 3) 管理员专属页可直接访问
await page.keyboard.press('Escape');
await page.goto(`${BASE}/users`, { waitUntil: 'networkidle' });
await page.waitForTimeout(1200);
const bodyText = await page.locator('body').innerText();
check('管理员页 /users 可访问', page.url().includes('/users') && !bodyText.includes('用户名'));
await page.screenshot({ path: '/tmp/desktop_nologin_users.png', fullPage: false });

// 4) 没有前端崩溃
check('无未捕获的前端异常', consoleErrors.length === 0, consoleErrors.join(' | '));

await browser.close();

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length) process.exit(1);
