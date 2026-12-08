#!/usr/bin/env node
/**
 * 技能包 CLI 的冒烟回归：不需要 Docker，也不需要真实面板。
 *
 * 覆盖的是「参数解析与命令表」这一层——最容易悄悄坏掉、又最难靠肉眼发现的部分：
 * 全局选项（--json/--url/--token）必须对**所有**子命令生效，业务参数不能和它们撞名。
 *
 * 用法（在仓库根目录）：
 *   node skills/docker-panel/test/cli_smoke.mjs
 * 需要 Node.js >= 22；失败时退出码非 0。
 */

import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, '..', 'cli', 'docker-panel.mjs');

let failed = 0;
let passed = 0;

function ok(name, extra = '') {
  passed += 1;
  console.log(`  ok   ${name}${extra ? `  ${extra}` : ''}`);
}

function bad(name, detail) {
  failed += 1;
  console.log(`  FAIL ${name}\n       ${String(detail).split('\n').slice(0, 4).join('\n       ')}`);
}

/** 运行 CLI，绝不连网：所有用例要么是 --help，要么是会在发请求前就报错/退出的路径。 */
function run(args, { input = '', env = {} } = {}) {
  return new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      [CLI, ...args],
      {
        timeout: 20000,
        env: {
          ...process.env,
          // 指向一个必然连不上的地址，保证不会真的打到任何服务
          DOCKER_PANEL_URL: 'http://127.0.0.1:1',
          DOCKER_PANEL_TOKEN: 'dummy',
          XDG_CONFIG_HOME: TMP_XDG,
          ...env,
        },
      },
      (err, stdout, stderr) => {
        resolve({ code: err ? (err.code ?? 1) : 0, stdout, stderr });
      },
    );
    if (input) child.stdin?.end(input);
    else child.stdin?.end();
  });
}

const TMP_XDG = fs.mkdtempSync(path.join(os.tmpdir(), 'dp-cli-smoke-'));

// ---------------------------------------------------------------- 用例

/** 命令表必须能解析出「组 子命令」，且每层 --help 都成功。 */
async function testHelpTree() {
  const top = await run(['--help']);
  if (top.code !== 0) return bad('顶层 --help', top.stderr);
  if (!/Docker Panel CLI/.test(top.stdout)) return bad('顶层 --help', top.stdout);

  const groups = [...top.stdout.matchAll(/^ {2}([a-z-]+)\s{2,}/gm)].map((m) => m[1]);
  if (groups.length < 15) return bad('解析命令组', `只找到 ${groups.length} 个: ${groups}`);

  let subs = 0;
  for (const group of groups) {
    const res = await run([group, '--help']);
    if (res.code !== 0) return bad(`${group} --help`, res.stderr || res.stdout);
    const names = [...res.stdout.matchAll(/^ {2}([a-z][a-z-]*)$/gm)].map((m) => m[1]);
    subs += names.length;
    for (const sub of names) {
      const r = await run([group, sub, '--help']);
      if (r.code !== 0) return bad(`${group} ${sub} --help`, r.stderr || r.stdout);
      // 有些子命令（如 auth whoami）本身就没什么参数，帮助里只有名称 + 一句描述，
      // 不能用「必须出现 --」当判据，只要打印了那段说明就算正常。
      if (!r.stdout.includes(`${group} ${sub}`)) {
        return bad(`${group} ${sub} --help 内容不对`, r.stdout);
      }
    }
  }
  ok('帮助树可解析', `${groups.length} 组 / ${subs} 个子命令`);
}

/**
 * 回归：全局布尔选项不能被当成「需要值的字符串参数」。
 * 曾经的 bug 是 `containers list --json` 直接报「参数 --json 缺少值」。
 */
async function testGlobalFlagsAreBooleans() {
  const cases = [
    ['containers', 'list', '--json'],
    ['images', 'list', '--json'],
    ['overview', 'show', '--json'],
    ['alerts', 'rules', '--json'],
    ['skills', 'access', '--json'],
  ];
  for (const args of cases) {
    const res = await run(args);
    // 连不上服务是预期的（退出码 1），但绝不能是「参数 --json 缺少值」这类用法错误
    if (/缺少值/.test(res.stderr) || /缺少值/.test(res.stdout)) {
      return bad(`全局 --json: ${args.join(' ')}`, res.stderr || res.stdout);
    }
  }
  ok('全局 --json 在所有子命令上都是布尔开关');
}

/** 回归：业务参数不得与全局 --url 撞名（否则会把面板地址覆盖掉）。 */
async function testNoUrlCollision() {
  // 通知渠道地址用 --hook-url，旧写法 --url 必须不再被识别为渠道地址
  const help = await run(['alerts', 'channel-create', '--help']);
  if (!/--hook-url/.test(help.stdout)) {
    return bad('channel-create 帮助里应出现 --hook-url', help.stdout);
  }
  const res = await run([
    'alerts', 'channel-create', '--name', 'x', '--kind', 'webhook',
    '--hook-url', 'http://127.0.0.1:1/hook',
  ]);
  if (/接口不存在|面板地址/.test(res.stderr + res.stdout)) {
    return bad('--hook-url 不应影响面板地址', res.stderr + res.stdout);
  }
  ok('业务 --hook-url 与全局 --url 不冲突');
}

/** 回归：破坏性操作必须要求 --yes。 */
async function testDestructiveGuard() {
  const cases = [
    ['containers', 'rm', 'abc'],
    ['images', 'rm', 'sha256:abc'],
    ['volumes', 'rm', 'v1'],
    ['networks', 'rm', 'n1'],
    ['alerts', 'rule-rm', '1'],
    ['alerts', 'channel-rm', '1'],
    ['hosts', 'delete', '1'],
    ['users', 'rm', '2'],
  ];
  for (const args of cases) {
    const res = await run(args);
    const out = res.stderr + res.stdout;
    if (res.code === 0 || !/--yes/.test(out)) {
      return bad(`${args.join(' ')} 应要求 --yes`, out || `exit=${res.code}`);
    }
  }
  ok('破坏性操作都要求 --yes', `${cases.length} 条`);
}

/** 回归：未知命令给出可行动的错误，而不是堆栈。 */
async function testUnknownCommand() {
  const res = await run(['nope', 'whatever']);
  const out = res.stderr + res.stdout;
  if (res.code === 0) return bad('未知命令应失败', out);
  if (/at Object\.|node:internal/.test(out)) return bad('未知命令不该打堆栈', out);
  if (!/未知命令/.test(out)) return bad('未知命令应有中文提示', out);
  ok('未知命令有可行动提示');
}

/** 回归：SKILL.md 与 references 里的命令都能在命令表里找到。 */
async function testDocsMatchCommands() {
  const root = path.join(HERE, '..');
  const files = ['SKILL.md', ...fs.readdirSync(path.join(root, 'references')).map((f) => `references/${f}`)];
  const referenced = new Set();
  for (const rel of files) {
    const text = fs.readFileSync(path.join(root, rel), 'utf8');
    for (const m of text.matchAll(/docker-panel\.mjs ([a-z][a-z-]*)(?: ([a-z][a-z-]*))?/g)) {
      const cmd = m[2] && !m[2].startsWith('--') ? `${m[1]} ${m[2]}` : m[1];
      if (m[1] === 'docker-panel.mjs') continue;
      referenced.add(cmd);
    }
  }

  const top = await run(['--help']);
  const groups = new Set([...top.stdout.matchAll(/^ {2}([a-z-]+)\s{2,}/gm)].map((m) => m[1]));
  // files 这类组嵌在别的组说明里，顶层只列父组；以 `<group> --help` 能否列出子命令为准。
  const groupSubs = new Map();
  async function subsOf(group) {
    if (groupSubs.has(group)) return groupSubs.get(group);
    const res = await run([group, '--help']);
    const subs = new Set([...res.stdout.matchAll(/^ {2}([a-z][a-z-]*)$/gm)].map((m) => m[1]));
    groupSubs.set(group, subs);
    return subs;
  }

  const unknown = [];
  for (const cmd of referenced) {
    const [group, sub] = cmd.split(' ');
    const subs = await subsOf(group);
    if (!groups.has(group) && subs.size === 0) {
      unknown.push(cmd);
      continue;
    }
    if (sub && !subs.has(sub)) unknown.push(cmd);
  }
  if (unknown.length) return bad('文档引用了不存在的命令', unknown.join(', '));
  ok('文档中的命令全部存在', `${referenced.size} 处引用`);
}

/** 技能包结构：SKILL.md + references/ + cli/ 齐全。 */
function testStructure() {
  const root = path.join(HERE, '..');
  for (const rel of ['SKILL.md', 'cli/docker-panel.mjs', 'references']) {
    if (!fs.existsSync(path.join(root, rel))) return bad(`缺少 ${rel}`, '');
  }
  const skill = fs.readFileSync(path.join(root, 'SKILL.md'), 'utf8');
  if (!/^---[\s\S]*?name: docker-panel[\s\S]*?---/.test(skill)) {
    return bad('SKILL.md 缺少 frontmatter', '');
  }
  // SKILL.md 应保持精简：只放简介、命令索引与 CLI 用法，细节都在 references/
  const lines = skill.split('\n').length;
  if (lines > 160) return bad('SKILL.md 过于臃肿', `${lines} 行，应该把细节移到 references/`);

  // 索引里提到的每份 reference 都必须真实存在
  for (const m of skill.matchAll(/\(references\/([a-z-]+\.md)\)/g)) {
    if (!fs.existsSync(path.join(root, 'references', m[1]))) {
      return bad(`SKILL.md 引用了不存在的 references/${m[1]}`, '');
    }
  }
  ok('技能包结构完整', `SKILL.md ${lines} 行`);
}

// ---------------------------------------------------------------- 主流程

console.log(`CLI 冒烟回归：${CLI}\n`);
await testStructure();
await testHelpTree();
await testGlobalFlagsAreBooleans();
await testNoUrlCollision();
await testDestructiveGuard();
await testUnknownCommand();
await testDocsMatchCommands();

fs.rmSync(TMP_XDG, { recursive: true, force: true });

console.log(`\n通过 ${passed} 项${failed ? `，失败 ${failed} 项` : '，全部通过'}`);
process.exit(failed ? 1 : 0);
