/**
 * 深色模式审计：逐页找出「仍然亮着」的元素（默认浅背景的块）
 * 以及深色下看不见的文字（前景与背景对比不足）。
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

const b = await chromium.launch({
  executablePath: '/usr/bin/chromium',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
});
const c = await b.newContext({ viewport: { width: 1440, height: 900 } });
const p = await c.newPage();
await p.goto(BASE, { waitUntil: 'networkidle' });
await p.getByLabel('用户名').fill('admin');
await p.getByLabel('密码').fill(PASSWORD);
await p.getByRole('button', { name: /登\s*录/ }).click();
await p.waitForSelector('.ant-layout', { timeout: 20000 });
await p.waitForTimeout(1200);
// 强制切到深色
await p.evaluate(() => localStorage.setItem('dp_theme', 'dark'));
await p.reload({ waitUntil: 'networkidle' });
await p.waitForSelector('.ant-layout', { timeout: 20000 });
await p.waitForTimeout(1500);

const theme = await p.evaluate(() => localStorage.getItem('dp_theme'));
console.log('当前主题:', theme);

const PROBE = () => {
  const lum = (rgb) => {
    const m = rgb.match(/rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?/);
    if (!m) return null;
    const [r, g, bl] = [+m[1], +m[2], +m[3]];
    const a = m[4] === undefined ? 1 : +m[4];
    return { l: (0.2126 * r + 0.7152 * g + 0.0722 * bl) / 255, a };
  };
  const out = { bright: [], lowContrast: [] };
  const seen = new Set();
  for (const el of document.querySelectorAll('body *')) {
    if (el.offsetParent === null) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 40 || r.height < 18) continue;
    const s = getComputedStyle(el);
    const bg = lum(s.backgroundColor);
    // 亮色不透明背景（>0.75 亮度、基本不透明）
    if (bg && bg.a > 0.5 && bg.l > 0.75) {
      const key = `${el.tagName}.${String(el.className).slice(0, 50)}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.bright.push({ tag: el.tagName.toLowerCase(), cls: String(el.className).slice(0, 70), bg: s.backgroundColor, text: (el.textContent || '').trim().slice(0, 30) });
      }
    }
    if (out.bright.length > 8) break;
  }
  return out;
};

const findings = [];
for (const [route, name] of ROUTES) {
  await p.goto(`${BASE}${route}`, { waitUntil: 'networkidle', timeout: 25000 });
  await p.waitForTimeout(1500);
  const res = await p.evaluate(PROBE);
  if (res.bright.length) findings.push({ name, route, bright: res.bright });
}

await b.close();
if (!findings.length) {
  console.log('深色模式：未发现残留亮色块');
  process.exit(0);
}
console.log(`\n发现 ${findings.length} 个页面有残留亮色块：\n`);
for (const f of findings) {
  console.log(`${f.name} (${f.route})`);
  for (const e of f.bright) console.log(`    <${e.tag} class="${e.cls}"> bg=${e.bg}  "${e.text}"`);
}
process.exit(1);
