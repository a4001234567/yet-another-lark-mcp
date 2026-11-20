/**
 * 讲课台 (teach-ui) MCP tools — 管理本地讲课网页服务。
 *
 * 讲课台 = /home/guiz/teach-ui 下的一套：
 *   · server.py  —— 网页服务（HTTP，默认端口 35124），浏览器和白砚都靠它
 *   · driver.py  —— 常驻驱动器，盯各课 state 的 live，起停白砚（tmux 会话 driver）
 *   · 白砚        —— 讲课分身，讲稿落 lessons/<course>/<chapter>.md
 *
 * 这一组工具只做"管理"：起停、查状态、唤醒/收掉某章。
 * 「唤醒」的决策仍走白咲——讲课台把"开讲请求"写进 broker 队列，broker 推给白咲，
 * 白咲发确认卡、确认后再调 teach_wake 落 live，驱动器才拉起白砚。
 *
 * 路径/端口可用环境变量覆盖：TEACH_UI_DIR（默认 /home/guiz/teach-ui）、TEACH_PORT（默认 35124）。
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { spawn, execFileSync } from 'child_process';
import { readFileSync, readdirSync, realpathSync } from 'fs';
import { join } from 'path';
import { connect } from 'net';

const DIR = process.env.TEACH_UI_DIR || '/home/guiz/teach-ui';
const PORT = Number(process.env.TEACH_PORT || '35124');
const BASE = `http://127.0.0.1:${PORT}`;
const DRIVER_TMUX = process.env.TEACH_DRIVER_TMUX || 'driver';
const STATE = join(DIR, 'state');
const SESSIONS = join(STATE, 'sessions.json');

// ── 底层小工具 ────────────────────────────────────────────────────────────────

function portUp(timeoutMs = 800): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = connect({ host: '127.0.0.1', port: PORT });
    let settled = false;
    const done = (v: boolean) => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch { /* ignore */ }
      resolve(v);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
  });
}

function tmuxHas(name: string): boolean {
  try { execFileSync('tmux', ['has-session', '-t', name], { stdio: 'ignore' }); return true; }
  catch { return false; }
}

/** 本目录下在跑的 server.py 进程（按 /proc/<pid>/cwd 认，免得误伤别处的同名进程）。 */
function serverPids(): number[] {
  let out = '';
  try { out = execFileSync('pgrep', ['-f', 'python3 server.py'], { encoding: 'utf-8' }); }
  catch { return []; }
  let real = DIR;
  try { real = realpathSync(DIR); } catch { /* keep DIR */ }
  return out.split('\n').map(s => s.trim()).filter(Boolean).map(Number).filter((pid) => {
    try { return realpathSync(`/proc/${pid}/cwd`) === real; } catch { return false; }
  });
}

function startServer(): void {
  const cmd = 'setsid nohup python3 server.py > server.log 2>&1 < /dev/null &';
  spawn('bash', ['-c', cmd], { cwd: DIR, detached: true, stdio: 'ignore' }).unref();
}

function stopServer(): number[] {
  const pids = serverPids();
  for (const pid of pids) { try { process.kill(pid, 'SIGTERM'); } catch { /* ignore */ } }
  return pids;
}

function startDriver(): void {
  spawn('tmux', ['new-session', '-d', '-s', DRIVER_TMUX, '-c', DIR, 'python3 driver.py'],
    { detached: true, stdio: 'ignore' }).unref();
}

function stopDriver(): void {
  try { execFileSync('tmux', ['kill-session', '-t', DRIVER_TMUX], { stdio: 'ignore' }); } catch { /* ignore */ }
}

function liveNow(): { course: string; chapter: string } | null {
  let names: string[] = [];
  try { names = readdirSync(STATE); } catch { return null; }
  for (const n of names) {
    if (!n.endsWith('.json') || n === 'sessions.json') continue;
    try {
      const st = JSON.parse(readFileSync(join(STATE, n), 'utf-8'));
      if (st.live) return { course: st.course || n.slice(0, -5), chapter: String(st.live) };
    } catch { /* skip */ }
  }
  return null;
}

function readSessions(): Record<string, Record<string, { opened?: number; sid?: string }>> {
  try { return JSON.parse(readFileSync(SESSIONS, 'utf-8')); } catch { return {}; }
}

async function postJson(path: string, body: unknown): Promise<any> {
  const r = await fetch(BASE + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return r.json();
}

async function waitPort(up: boolean, ms = 6000): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await portUp(300) === up) return true;
    await new Promise(r => setTimeout(r, 300));
  }
  return false;
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const txt = (t: string) => ({ content: [{ type: 'text' as const, text: t }] });

/** 把当前 live 落空，好让驱动器收掉白砚；返回有没有真的收。 */
async function collectLive(): Promise<boolean> {
  const live = liveNow();
  if (!live) return false;
  try {
    await postJson('/api/live', { course: live.course, value: null });
    await sleep(3000);   // 等驱动器这一轮 poll 把白砚收掉
    return true;
  } catch { return false; }
}

async function statusText(): Promise<string> {
  const up = await portUp();
  const drv = tmuxHas(DRIVER_TMUX);
  const live = liveNow();
  const sess = readSessions();
  const lines: string[] = [];
  lines.push(`讲课台 ${DIR}（端口 ${PORT}）`);
  lines.push(`网页服务：${up ? '在跑' : '没跑'}`);
  lines.push(`驱动器（tmux ${DRIVER_TMUX}）：${drv ? '在跑' : '没跑'}`);
  lines.push(`当前唤醒：${live ? `${live.course} 第${live.chapter}章` : '（无）'}`);
  const courses = Object.keys(sess);
  if (courses.length) {
    lines.push('已开的章：');
    for (const c of courses) {
      const ks = Object.keys(sess[c] || {});
      lines.push(`  · ${c}：` + ks.map(k => `${k}${sess[c][k]?.sid ? '' : '（无 sid）'}`).join('、'));
    }
  }
  return lines.join('\n');
}

// ── 注册 ─────────────────────────────────────────────────────────────────────

export function registerTeachTools(server: McpServer) {
  // ---- teach_up：起网页服务（可一并确保驱动器在跑）----
  server.tool(
    'teach_up',
    '启动讲课台网页服务（server.py，默认端口 35124，后台常驻）。已在跑则不动。'
    + '默认同时确保驱动器（driver.py，tmux 会话 driver）在跑；传 with_driver=false 可只起网页。',
    {
      with_driver: z.boolean().optional().describe('是否一并确保驱动器在跑，默认 true'),
    },
    async ({ with_driver }) => {
      const msg: string[] = [];
      try {
        if (await portUp()) {
          msg.push(`网页服务已在跑（端口 ${PORT}）`);
        } else {
          startServer();
          const ok = await waitPort(true);
          msg.push(ok ? `网页服务已起（端口 ${PORT}）` : `网页服务起失败——看 ${DIR}/server.log`);
        }
        if (with_driver !== false) {
          if (tmuxHas(DRIVER_TMUX)) msg.push(`驱动器已在跑（tmux ${DRIVER_TMUX}）`);
          else { startDriver(); msg.push(`驱动器已起（tmux ${DRIVER_TMUX}）`); }
        }
      } catch (err: any) {
        return txt(`起讲课台出错：${err?.message ?? err}`);
      }
      return txt(msg.join('\n'));
    },
  );

  // ---- teach_down：停网页服务（可一并收驱动器）----
  server.tool(
    'teach_down',
    '停掉讲课台网页服务。默认先落空当前 live（收掉白砚）再一并停驱动器；'
    + '传 with_driver=false 可留着驱动器。',
    {
      with_driver: z.boolean().optional().describe('是否一并停掉驱动器，默认 true'),
    },
    async ({ with_driver }) => {
      const msg: string[] = [];
      try {
        if (await portUp()) { await collectLive(); }
        const pids = stopServer();
        await waitPort(false, 4000);
        msg.push(pids.length ? `已停网页服务（pid ${pids.join('、')}）` : '网页服务本就没在跑');
        if (await portUp()) msg.push(`（端口 ${PORT} 仍有响应，可能没停干净）`);
        if (with_driver !== false) {
          if (tmuxHas(DRIVER_TMUX)) { stopDriver(); msg.push(`已收驱动器（tmux ${DRIVER_TMUX}）`); }
          else msg.push('驱动器本就没在跑');
        }
      } catch (err: any) {
        return txt(`停讲课台出错：${err?.message ?? err}`);
      }
      return txt(msg.join('\n'));
    },
  );

  // ---- teach_status：查状态 ----
  server.tool(
    'teach_status',
    '查讲课台状态：网页服务/驱动器是否在跑、当前唤醒的是哪课哪章、各课已开过哪些章。',
    {},
    async () => txt(await statusText()),
  );

  // ---- teach_wake：唤醒某章（确认开讲后由白咲调用）----
  server.tool(
    'teach_wake',
    '唤醒某课某章：把它登记为"已开"、置为 live，驱动器随后拉起白砚。'
    + '用于白咲确认开讲之后的落地动作。需网页服务在跑。',
    {
      course: z.string().describe('课程 id，如 signals / semi'),
      chapter: z.string().describe('章 id，如 "1"'),
    },
    async ({ course, chapter }) => {
      if (!(await portUp())) return txt('网页服务没在跑——先 teach_up。');
      const ch = String(chapter);
      try {
        await postJson('/api/session', { course, chapter: ch });   // 标"已开"，否则 /api/live 会只排队
        const r = await postJson('/api/live', { course, value: ch });
        if (r?.error) return txt(`唤醒失败：${r.error}`);
        return txt(`已唤醒 ${course} 第${ch}章（live=${r?.live ?? ch}）。驱动器约 2 秒内拉起白砚。`);
      } catch (err: any) {
        return txt(`唤醒出错：${err?.message ?? err}`);
      }
    },
  );

  // ---- teach_sleep：收掉当前白砚 ----
  server.tool(
    'teach_sleep',
    '收掉某课当前唤醒的白砚（把它的 live 落空）。驱动器会把会话收掉。',
    {
      course: z.string().describe('课程 id，如 signals / semi'),
    },
    async ({ course }) => {
      if (!(await portUp())) return txt('网页服务没在跑。');
      try {
        const r = await postJson('/api/live', { course, value: null });
        return txt(`已把 ${course} 的 live 落空（live=${r?.live ?? 'null'}）。驱动器会把白砚收掉。`);
      } catch (err: any) {
        return txt(`落 live 出错：${err?.message ?? err}`);
      }
    },
  );
}
