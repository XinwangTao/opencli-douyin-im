#!/usr/bin/env node
/**
 * 04 · 轮询检测新评论（Node，因为要循环 + 对比 cid）
 *
 * 用途
 *   每隔 N 秒跑一次只读的 `opencli douyin comments <视频ID> --limit 20 -f json`，
 *   自己维护一份 cid 集合；只有出现上次没见过的 cid 才打印出来。
 *   第一次轮询只建基线（不把历史评论当成新增）。
 *
 * 用法
 *   node examples/04-watch-new-comments.mjs --aweme <视频ID>                 # 每 300s 轮询
 *   node examples/04-watch-new-comments.mjs --aweme <视频ID> --interval 60
 *   node examples/04-watch-new-comments.mjs --aweme <视频ID> --once          # 只跑一次就退出（CI / 人验证）
 *   node examples/04-watch-new-comments.mjs --help
 *
 * 依赖
 *   Node.js >= 18，opencli（已登录 www.douyin.com）。不需要任何 npm 包。
 *
 * 行为约定
 *   - 严格串行：上一条 opencli 结束才发下一条，绝不并发（六条 douyin 命令共用一个暖标签）。
 *   - 只在发现新评论时往 stdout 打印；基线/错误只进 stderr。
 *   - 每轮只取最近 20 条：两条轮询之间滚出这个窗口的评论不会被告警，这是刻意的取舍。
 *
 * 退出码
 *   0  正常结束（--once 完成一次轮询；或 Ctrl+C 主动停）
 *   1  --once 模式下这次轮询失败
 *   2  参数错（缺 --aweme / 值非法）
 */

import { spawnSync } from 'node:child_process';
import process from 'node:process';

const IS_WIN = process.platform === 'win32';
const POLL_LIMIT = 20; // 与命令行里的 --limit 一致：每轮看最近 20 条
const POLL_TIMEOUT_MS = 120_000;

const USAGE = `用法：
  node examples/04-watch-new-comments.mjs --aweme <视频ID> [--interval 300] [--once]

参数：
  --aweme <id>     必填。视频 ID 或短链里的数字 ID（只用 ASCII，避免被 shell 二次解释）
  --interval <秒>  轮询间隔，默认 300；范围 10~86400
  --once           只跑一次就退出（第一次跑 = 建基线，不打印新增）
  --help           打印这段说明`;

function log(message) {
  process.stderr.write(`[watch] ${message}\n`);
}

function fail(message, code = 2) {
  process.stderr.write(`[watch] ${message}\n`);
  process.exit(code);
}

function parseArgs(argv) {
  const opts = { aweme: '', interval: 300, once: false, help: false };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    const eq = token.indexOf('=');
    const key = eq >= 0 ? token.slice(0, eq) : token;
    const inline = eq >= 0 ? token.slice(eq + 1) : undefined;
    const take = () => {
      if (inline !== undefined) return inline;
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) fail(`${key} 后面缺值`);
      i += 1;
      return next;
    };

    if (key === '--aweme' || key === '-a') opts.aweme = take();
    else if (key === '--interval' || key === '-i') opts.interval = Number(take());
    else if (key === '--once') opts.once = true;
    else if (key === '--help' || key === '-h') opts.help = true;
    else fail(`不认识的参数 ${JSON.stringify(token)}（--help 看用法）`);
  }

  if (opts.help) {
    process.stdout.write(`${USAGE}\n`);
    process.exit(0);
  }
  if (!opts.aweme) fail(`缺 --aweme <视频ID>（示例不预置真实 ID）`);
  if (!/^[A-Za-z0-9._-]+$/.test(opts.aweme)) {
    fail(`--aweme 只接受 ID / 短链 slug（ASCII 字母数字 . _ -），收到 ${JSON.stringify(opts.aweme)}`);
  }
  if (!Number.isInteger(opts.interval) || opts.interval < 10 || opts.interval > 86400) {
    fail(`--interval 需要 10~86400 的整数秒，收到 ${JSON.stringify(opts.interval)}`);
  }
  return opts;
}

/** 跑一次 opencli comments，返回 data 数组；失败直接 throw（带可读原因）。 */
function pollComments(aweme) {
  // opencli 在 Windows 上是 .cmd，Node 18+ 起必须过 shell；这里把整条命令拼成
  // 一个字符串交给 shell（不传 args 数组），避免 Node 的 DEP0190 警告。
  // aweme 上面已校验为 [A-Za-z0-9._-]+，拼进去不会被二次解释。
  const commandLine = ['opencli', 'douyin', 'comments', aweme, '--limit', String(POLL_LIMIT), '-f', 'json'].join(' ');
  const result = spawnSync(commandLine, {
    encoding: 'utf8',
    shell: true,
    timeout: POLL_TIMEOUT_MS,
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
  });

  if (result.error) {
    if (result.error.code === 'ETIMEDOUT') throw new Error(`opencli 超过 ${POLL_TIMEOUT_MS / 1000}s 没返回（暖标签被节流？）`);
    if (result.error.code === 'ENOENT') throw new Error('找不到 opencli，先 npm install -g @jackwener/opencli');
    throw new Error(`调不动 opencli：${result.error.message}`);
  }
  if (result.status !== 0) {
    const hint = String(result.stderr || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !/Update available|Extension update|Download:|npm install -g/.test(line))
      .join(' / ');
    const map = {
      66: '空结果或视频读不到（ID 对吗？）',
      75: '超时：先跑一次 `opencli douyin inbox --window foreground`',
      77: '未登录：在 Chrome 打开 https://www.douyin.com/chat 登录',
    };
    throw new Error(`opencli exit ${result.status}${map[result.status] ? `（${map[result.status]}）` : ''}${hint ? `：${hint}` : ''}`);
  }

  // opencli 前后可能混入提示/警告等杂行：只认第一条以 {"ok" 开头的行。
  for (const line of String(result.stdout || '').split(/\r?\n/)) {
    const text = line.trim();
    if (!text.startsWith('{"ok"')) continue;
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      continue;
    }
    if (!payload || typeof payload.ok !== 'boolean') continue;
    if (!payload.ok) throw new Error(`opencli 返回 ok=false：${text.slice(0, 200)}`);
    return Array.isArray(payload.data) ? payload.data : [];
  }
  throw new Error('opencli 输出里没有 JSON 行（应以 {"ok" 开头），见 docs\\USAGE.md 排查');
}

function oneLine(value, max) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function printNew(comments) {
  process.stdout.write(`发现 ${comments.length} 条新评论：\n`);
  for (const comment of comments) {
    const parts = [
      oneLine(comment.time, 20) || '-',
      oneLine(comment.user, 24) || '(未知用户)',
      oneLine(comment.ip, 12) || '-',
      `cid=${comment.cid}`,
      oneLine(comment.text, 80) || '(图片/表情，无文字)',
    ];
    process.stdout.write(`  + ${parts.join('  ')}\n`);
  }
  process.stdout.write('\n');
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const seen = new Set();
  let baselineReady = false;
  let exitCode = 0;

  if (!IS_WIN) log('提示：非 Windows 直接调 opencli（PATH 里要有它）');
  log(opts.once ? '单次模式（--once）' : `开始轮询，间隔 ${opts.interval}s（Ctrl+C 停止）`);

  process.on('SIGINT', () => {
    log('收到 Ctrl+C，已停止');
    process.exit(0);
  });

  for (;;) {
    try {
      const comments = pollComments(opts.aweme);
      const fresh = [];
      for (const comment of comments) {
        const cid = String(comment.cid ?? '');
        if (!cid || seen.has(cid)) continue;
        seen.add(cid);
        fresh.push(comment);
      }

      if (!baselineReady) {
        // 第一轮：把当前存在的评论当基线，不报「新增」，否则每条历史评论都会报一次。
        baselineReady = true;
        log(`建立基线：本轮读到 ${seen.size} 条评论（这些不报新增）`);
      } else if (fresh.length > 0) {
        printNew(fresh);
      }
    } catch (err) {
      log(`轮询失败：${err.message}`);
      if (opts.once) {
        exitCode = 1;
        break;
      }
      log(`等 ${opts.interval}s 后重试（串行，不并发）`);
    }

    if (opts.once) break;
    await sleep(opts.interval * 1000);
  }

  return exitCode;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    process.stderr.write(`[watch] 意外错误：${err && err.message ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
