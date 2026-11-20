/**
 * Feishu Mail (mail/v1) tools — read the owner's mailbox and toggle read state.
 *
 * All calls use the user access token and the `me` mailbox placeholder.
 * Required scopes: mail:user_mailbox.message:readonly (+ subject/body/address field scopes)
 * for reading, mail:user_mailbox.message:modify for marking read/unread.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { getUserToken } from '../auth.js';
import { withModuleAuth } from '../auth-guard.js';
import https from 'https';
import { readFileSync, writeFileSync, mkdirSync } from 'fs';
import { homedir } from 'os';
import { join, dirname } from 'path';

const HOST = 'open.feishu.cn';
const MAILBOX = 'me';
const MUTE_FILE = join(homedir(), '.config', 'lark-mcp', 'mail-mute.json');

function loadMute(): string[] {
  try {
    const raw = JSON.parse(readFileSync(MUTE_FILE, 'utf8'));
    return Array.isArray(raw) ? raw : (raw?.patterns ?? []);
  } catch {
    return [];
  }
}

function saveMute(patterns: string[]): void {
  mkdirSync(dirname(MUTE_FILE), { recursive: true });
  writeFileSync(MUTE_FILE, JSON.stringify({ patterns }, null, 2));
}

function isMuted(from: string, patterns: string[]): boolean {
  const f = (from ?? '').toLowerCase();
  return patterns.some(p => p && f.includes(p.toLowerCase()));
}

function call(method: string, path: string, body?: object): Promise<any> {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : '';
    const req = https.request(
      {
        hostname: HOST,
        path,
        method,
        headers: {
          Authorization: `Bearer ${getUserToken()}`,
          ...(body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
        },
      },
      (res) => {
        let raw = '';
        res.on('data', (c) => (raw += c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(raw));
          } catch {
            reject(new Error(`Mail API returned non-JSON (HTTP ${res.statusCode}): ${raw.slice(0, 200)}`));
          }
        });
      },
    );
    req.on('error', reject);
    if (body) req.write(data);
    req.end();
  });
}

function unwrap(res: any, context: string): any {
  if (res?.code !== 0) throw new Error(`${context}: Lark API ${res?.code}: ${res?.msg}`);
  return res.data ?? {};
}

function b64url(s?: string): string {
  if (!s) return '';
  try {
    return Buffer.from(s, 'base64url').toString('utf8');
  } catch {
    return s;
  }
}

function addr(a: any): string {
  if (!a) return '';
  const name = a.name ?? a.mail_address ?? a.address ?? '';
  const mail = a.mail_address ?? a.address ?? '';
  return name && mail && name !== mail ? `${name} <${mail}>` : mail || name;
}

/** internal_date is epoch-ms as a string; render it in the configured timezone. */
function dateStr(v: any): string {
  const ms = Number(v);
  if (!v || !Number.isFinite(ms)) return String(v ?? '');
  return new Date(ms).toLocaleString('sv-SE', { timeZone: process.env.LARK_TIMEZONE || 'Asia/Shanghai' });
}

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return out;
}

function summarize(m: any) {
  const labels: string[] = m.label_ids ?? m.labels ?? [];
  return {
    message_id: m.message_id,
    thread_id: m.thread_id,
    subject: m.subject,
    from: addr(m.head_from ?? m.from),
    date: dateStr(m.internal_date ?? m.date),
    unread: labels.includes('UNREAD'),
    labels,
    folder_id: m.folder_id,
  };
}

export function registerMailTools(server: McpServer) {
  // ── list ────────────────────────────────────────────────────────────────────
  server.tool(
    'feishu_mail_list',
    'List messages in a mailbox folder (default INBOX). Use only_unread=true for unread only. Returns message_id, subject, sender, date, unread state. The API returns only IDs, so each item is resolved with one detail call unless resolve=false.',
    {
      folder_id: z.string().default('INBOX').optional().describe('Folder: INBOX, SENT, SPAM, ARCHIVED, or custom folder ID'),
      only_unread: z.boolean().default(false).optional().describe('Return unread messages only'),
      page_size: z.number().int().min(1).max(20).default(20).optional().describe('Page size, max 20 (server limit)'),
      page_token: z.string().optional(),
      resolve: z.boolean().default(true).optional().describe('Fetch subject/from/date for each message (default true). Set false to return IDs only.'),
    },
    async ({ folder_id, only_unread, page_size, page_token, resolve }) => withModuleAuth('mail', async () => {
      const qs = new URLSearchParams({
        folder_id: folder_id ?? 'INBOX',
        page_size: String(page_size ?? 20),
      });
      if (only_unread) qs.set('only_unread', 'true');
      if (page_token) qs.set('page_token', page_token);
      const data = unwrap(
        await call('GET', `/open-apis/mail/v1/user_mailboxes/${MAILBOX}/messages?${qs}`),
        'list messages',
      );
      const ids: string[] = (data.items ?? []).map((i: any) => (typeof i === 'string' ? i : i?.message_id)).filter(Boolean);
      let items: any[];
      if (resolve === false) {
        items = ids.map(id => ({ message_id: id }));
      } else {
        // Two at a time, spaced out — the mail API frequency-limits aggressively
        // (99991400) above ~4 req/s.
        items = await mapLimit(ids, 2, async (id) => {
          await sleep(150);
          try {
            const m = unwrap(
              await call('GET', `/open-apis/mail/v1/user_mailboxes/${MAILBOX}/messages/${encodeURIComponent(id)}`),
              'get message',
            ).message ?? {};
            return summarize({ ...m, message_id: m.message_id ?? id });
          } catch (err: any) {
            return { message_id: id, error: err?.message ?? String(err) };
          }
        });
      }
      // Muted senders: mark their unread mail read automatically so junk never
      // counts as unread. Patterns are substrings matched against the from field.
      const patterns = loadMute();
      if (resolve !== false && patterns.length) {
        const hit = items.filter((it: any) => it?.unread && isMuted(it.from, patterns));
        const hitIds = new Set(hit.map((it: any) => it.message_id));
        for (let i = 0; i < hit.length; i += 20) {
          const res = await call('POST', `/open-apis/mail/v1/user_mailboxes/${MAILBOX}/messages/batch_modify`, {
            message_ids: hit.slice(i, i + 20).map((it: any) => it.message_id),
            remove_label_ids: ['UNREAD'],
          });
          if (res?.code) process.stderr.write(`[lark-mcp] mute mark-read failed: ${res.code} ${res.msg}\n`);
        }
        if (hitIds.size) {
          items = items.map((it: any) => hitIds.has(it.message_id) ? { ...it, unread: false, muted: true } : it);
        }
      }
      return { count: items.length, has_more: !!data.has_more, page_token: data.page_token, items };
    }),
  );

  // ── get ─────────────────────────────────────────────────────────────────────
  server.tool(
    'feishu_mail_get',
    'Get one message in full: subject, sender/recipients, date, body. body_html and body_plain_text are base64url-decoded automatically.',
    {
      message_id: z.string().describe('Message ID from feishu_mail_list'),
      max_body_chars: z.number().int().min(200).max(20000).default(4000).optional()
        .describe('Truncate each body field to this many characters'),
    },
    async ({ message_id, max_body_chars }) => withModuleAuth('mail', async () => {
      const m = unwrap(
        await call('GET', `/open-apis/mail/v1/user_mailboxes/${MAILBOX}/messages/${encodeURIComponent(message_id)}`),
        'get message',
      ).message ?? {};
      const cap = max_body_chars ?? 4000;
      const html = b64url(m.body_html);
      const text = b64url(m.body_plain_text);
      return {
        ...summarize(m),
        to: (m.to ?? []).map(addr),
        cc: (m.cc ?? []).map(addr),
        bcc: (m.bcc ?? []).map(addr),
        reply_to: m.reply_to,
        attachments: (m.attachments ?? []).map((a: any) => ({ id: a.id, filename: a.filename, body: a.body })),
        body_plain_text: text.slice(0, cap),
        body_html: html.slice(0, cap),
        truncated: { plain: text.length > cap, html: html.length > cap },
      };
    }),
  );

  // ── mark read / unread ──────────────────────────────────────────────────────
  server.tool(
    'feishu_mail_mark',
    'Mark messages read or unread in bulk (max 20 per call). read=true removes the UNREAD label; read=false adds it.',
    {
      message_ids: z.array(z.string()).min(1).max(20),
      read: z.boolean().default(true).optional(),
    },
    async ({ message_ids, read }) => withModuleAuth('mail', async () => {
      const patch = (read ?? true)
        ? { remove_label_ids: ['UNREAD'] }
        : { add_label_ids: ['UNREAD'] };
      const data = unwrap(
        await call('POST', `/open-apis/mail/v1/user_mailboxes/${MAILBOX}/messages/batch_modify`, {
          message_ids,
          ...patch,
        }),
        'mark messages',
      );
      return { requested: message_ids.length, marked_read: read ?? true, result: data };
    }),
  );

  // ── folders ─────────────────────────────────────────────────────────────────
  server.tool(
    'feishu_mail_folders',
    'List mailbox folders with their unread counts (INBOX, SPAM, custom folders). Requires mail:user_mailbox.folder:read.',
    {},
    async () => withModuleAuth('mail', async () => {
      const data = unwrap(
        await call('GET', `/open-apis/mail/v1/user_mailboxes/${MAILBOX}/folders?page_size=50`),
        'list folders',
      );
      const items = (data.items ?? []).map((f: any) => ({
        id: f.id ?? f.folder_id,
        name: f.name,
        unread: f.messages_unread_count ?? f.unread_count,
        total: f.messages_total ?? f.message_count,
        parent: f.parent_folder_id,
      }));
      return { count: items.length, items };
    }),
  );

  // ── mute list ───────────────────────────────────────────────────────────────
  server.tool(
    'feishu_mail_mute',
    'Manage the auto-mark-read sender list. Patterns are case-insensitive substrings matched against the From field (e.g. "redditmail.com"). Matching unread mail is marked read when feishu_mail_list resolves messages.',
    {
      action: z.enum(['list', 'add', 'remove']),
      pattern: z.string().optional().describe('Sender substring, required for add/remove'),
    },
    async ({ action, pattern }) => {
      const reply = (obj: any) => ({ content: [{ type: 'text' as const, text: JSON.stringify(obj, null, 2) }] });
      const patterns = loadMute();
      if (action === 'list') return reply({ patterns });
      if (!pattern) return reply({ error: 'pattern is required for add/remove', patterns });
      const p = pattern.trim();
      let next = patterns;
      if (action === 'add' && !patterns.some(x => x.toLowerCase() === p.toLowerCase())) next = [...patterns, p];
      if (action === 'remove') next = patterns.filter(x => x.toLowerCase() !== p.toLowerCase());
      saveMute(next);
      return reply({ patterns: next, file: MUTE_FILE });
    },
  );
}
