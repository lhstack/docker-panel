/**
 * 响应式审计：逐页在多个视口宽度下量「横向溢出」，
 * 并定位把文档撑宽的具体元素（tag/class/宽度），便于逐个修。
 *
 * 运行：node web/e2e/audit_responsive.mjs <base-url> <admin-password>
 */
import { chromium } from 'playwright-core';

const BASE = process.argv[2] ?? 'http://127.0.0.1:8787';
const PASSWORD = process.argv[3] ?? 'admin12345';

const WIDTHS = [320, 360, 375, 390, 414, 480, 600, 768, 820, 1024, 1180, 1280, 1440, 1600, 1920];

const ROUTES = [
  ['/', '概览'],
  ['/containers', '容器列表'],
  ['/containers/a1b2c3d4e5f6a7b8c9d0e1f2', '容器详情'],
  ['/images', '镜像列表'],
  ['/images/sha256%3Aaaa111', '镜像详情'],
  ['/build', '构建镜像'],
  ['/networks', '网络列表'],
  ['/networks/net-app-002', '网络详情'],
  ['/volumes', '存储卷列表'],
  ['/volumes/nfs-share', '存储卷详情'],
  ['/compose', '编排'],
  ['/system', '系统'],
  ['/alerts', '告警'],
  ['/hosts', '集群'],
  ['/users', '用户'],
  ['/audit', '审计日志'],
  ['/settings', '设置'],
];

const browser = await chromium.launch({
  executablePath: '/usr/bin/chromium',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
});

// 登录一次，拿到 token 后每个 context 注入，避免反复登录被限流
const loginCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const loginPage = await loginCtx.newPage();
await loginPage.goto(BASE, { waitUntil: 'networkidle' });
await loginPage.getByLabel('用户名').fill('admin');
await loginPage.getByLabel('密码').fill(PASSWORD);
await loginPage.getByRole('button', { name: /登\s*录/ }).click();
await loginPage.waitForSelector('.ant-layout', { timeout: 20000 });
await loginPage.waitForTimeout(1200);
const storage = await loginCtx.storageState();
await loginCtx.close();

/** 找出把文档撑宽的元素：右边界超出视口的、且没有可滚父容器的 */
const FIND_OVERFLOW = () => {
  const vw = document.documentElement.clientWidth;
  const out = [];
  const seen = new Set();
  for (const el of document.querySelectorAll('body *')) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) continue;
    if (r.right <= vw + 1) continue;
    // 祖先里有 overflow-x:auto/scroll 且自身在里面 → 不算页面级溢出
    let p = el.parentElement;
    let inScroller = false;
    while (p && p !== document.body) {
      const s = getComputedStyle(p);
      if (/(auto|scroll)/.test(s.overflowX) && p.getBoundingClientRect().right <= vw + 1) {
        inScroller = true;
        break;
      }
      p = p.parentElement;
    }
    if (inScroller) continue;
    const key = `${el.tagName}.${el.className}`.slice(0, 160);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      tag: el.tagName.toLowerCase(),
      cls: typeof el.className === 'string' ? el.className.slice(0, 90) : '',
      right: Math.round(r.right),
      width: Math.round(r.width),
      text: (el.textContent || '').trim().slice(0, 40),
    });
    if (out.length >= 6) break;
  }
  return out;
};

const report = [];
let totalProblems = 0;

for (const [route, name] of ROUTES) {
  for (const width of WIDTHS) {
    const ctx = await browser.newContext({
      viewport: { width, height: width < 768 ? 844 : 900 },
      storageState: storage,
      isMobile: width < 768,
      hasTouch: width < 768,
      userAgent:
        width < 768
          ? 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'
          : undefined,
    });
    const page = await ctx.newPage();
    try {
      await page.goto(`${BASE}${route}`, { waitUntil: 'networkidle', timeout: 25000 });
      await page.waitForTimeout(width < 768 ? 1400 : 900);
      const res = await page.evaluate(() => ({
        docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        bodyOverflow: document.body.scrollWidth - document.documentElement.clientWidth,
      }));
      if (res.docOverflow > 0 || res.bodyOverflow > 0) {
        const culprits = await page.evaluate(FIND_OVERFLOW);
        totalProblems += 1;
        report.push({ route, name, width, ...res, culprits });
      }
    } catch (e) {
      report.push({ route, name, width, error: String(e).slice(0, 120) });
      totalProblems += 1;
    } finally {
      await ctx.close();
    }
  }
}

await browser.close();

if (!report.length) {
  console.log(`全部通过：${ROUTES.length} 个页面 × ${WIDTHS.length} 个宽度，无横向溢出`);
  process.exit(0);
}

console.log(`发现 ${report.length} 处横向溢出：\n`);
for (const r of report) {
  console.log(`${r.name} (${r.route}) @ ${r.width}px  overflow=${r.docOverflow ?? '?'}`);
  for (const c of r.culprits ?? []) {
    console.log(`    <${c.tag} class="${c.cls}"> right=${c.right} w=${c.width}  "${c.text}"`);
  }
  if (r.error) console.log(`    ERROR ${r.error}`);
}
process.exit(1);
