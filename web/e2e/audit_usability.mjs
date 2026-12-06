/**
 * 响应式审计（第二层）：检查「没有横向溢出」之外的真实可用性问题。
 *
 * 1. 表格在窄屏是否必须横向滚动才能看全（内容被裁掉）
 * 2. 弹窗是否超出视口
 * 3. 可点元素是否过小（触摸目标 < 32px）
 * 4. 文本是否被裁剪出容器（scrollWidth > clientWidth 且不可滚动）
 *
 * 运行：node web/e2e/audit_usability.mjs <base-url> <admin-password>
 */
import { chromium } from 'playwright-core';

const BASE = process.argv[2] ?? 'http://127.0.0.1:8787';
const PASSWORD = process.argv[3] ?? 'admin12345';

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

const PROBE = () => {
  const vw = document.documentElement.clientWidth;
  const res = { tables: [], modals: [], tinyTargets: [], clipped: [] };

  // 1. 需要横向滚动的表格
  for (const t of document.querySelectorAll('.ant-table')) {
    const wrap = t.closest('.ant-table-content, .ant-table-body') ?? t;
    if (wrap.scrollWidth - wrap.clientWidth > 4) {
      res.tables.push({
        need: wrap.scrollWidth,
        have: wrap.clientWidth,
        cls: wrap.className.slice(0, 60),
        cols: t.querySelectorAll('thead th').length,
      });
    }
  }

  // 2. 弹窗超出视口
  for (const m of document.querySelectorAll('.ant-modal-wrap')) {
    if (m.offsetParent === null) continue;
    const box = m.querySelector('.ant-modal');
    if (!box) continue;
    const r = box.getBoundingClientRect();
    if (r.right > vw + 1 || r.left < -1) {
      res.modals.push({ left: Math.round(r.left), right: Math.round(r.right), w: Math.round(r.width) });
    }
  }

  // 3. 过小的可点元素（按钮/链接）
  let tiny = 0;
  const samples = [];
  for (const el of document.querySelectorAll('button, .ant-btn, a, .ant-switch, .ant-select-selector')) {
    if (el.offsetParent === null) continue;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    const text = (el.textContent || '').trim();
    if (r.height < 30) {
      tiny += 1;
      if (samples.length < 4) samples.push(`${el.tagName.toLowerCase()}.${String(el.className).slice(0, 40)} h=${Math.round(r.height)} "${text.slice(0, 12)}"`);
    }
  }
  if (tiny) res.tinyTargets.push({ count: tiny, samples });

  // 4. 文本被裁
  for (const el of document.querySelectorAll('.dp-mono, .ant-statistic-content-value, td, th, .ant-descriptions-item-content')) {
    if (el.offsetParent === null) continue;
    const s = getComputedStyle(el);
    if (/(auto|scroll)/.test(s.overflowX)) continue;
    if (s.textOverflow === 'ellipsis') continue;
    if (el.scrollWidth - el.clientWidth > 4 && el.clientWidth > 0) {
      res.clipped.push({
        tag: el.tagName.toLowerCase(),
        cls: String(el.className).slice(0, 50),
        need: el.scrollWidth,
        have: el.clientWidth,
        text: (el.textContent || '').trim().slice(0, 30),
      });
    }
    if (res.clipped.length >= 5) break;
  }
  return res;
};

const findings = [];
let checked = 0;

for (const [route, name] of ROUTES) {
  for (const width of [320, 375, 414, 768, 1024]) {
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
      await page.waitForTimeout(1400);
      const res = await page.evaluate(PROBE);
      checked += 1;
      if (res.tables.length || res.modals.length || res.clipped.length || res.tinyTargets.length) {
        findings.push({ route, name, width, ...res });
      }
    } catch (e) {
      findings.push({ route, name, width, error: String(e).slice(0, 100) });
    } finally {
      await ctx.close();
    }
  }
}

await browser.close();

console.log(`已检查 ${checked} 个「页面×宽度」组合\n`);
if (!findings.length) {
  console.log('未发现可用性问题');
  process.exit(0);
}
for (const f of findings) {
  console.log(`\n${f.name} (${f.route}) @ ${f.width}px`);
  for (const t of f.tables ?? []) console.log(`  [表格横向滚动] 需要 ${t.need}px / 可用 ${t.have}px, ${t.cols} 列  ${t.cls}`);
  for (const m of f.modals ?? []) console.log(`  [弹窗超宽] left=${m.left} right=${m.right} w=${m.w}`);
  for (const c of f.clipped ?? []) console.log(`  [文本被裁] <${c.tag} class="${c.cls}"> 需要 ${c.need} / 可用 ${c.have}  "${c.text}"`);
  for (const t of f.tinyTargets ?? []) console.log(`  [触摸目标偏小] ${t.count} 个: ${t.samples.join(' | ')}`);
  if (f.error) console.log(`  ERROR ${f.error}`);
}
process.exit(1);
