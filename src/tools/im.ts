/**
 * feishu_im_* MCP tools — send, reply, read, search messages, send/receive files.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { createReadStream, createWriteStream } from 'fs';
import { mkdir, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join, extname, basename } from 'path';
import { getLarkClient, asUser, withAuth } from '../client.js';
import { withModuleAuth } from '../auth-guard.js';
import { live2d } from './live2d.js';

// MIME type → extension map for downloaded resources
const MIME_TO_EXT: Record<string, string> = {
  'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif',
  'image/webp': '.webp', 'video/mp4': '.mp4', 'video/quicktime': '.mov',
  'audio/mpeg': '.mp3', 'audio/wav': '.wav', 'audio/ogg': '.ogg',
  'application/pdf': '.pdf', 'text/plain': '.txt',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/zip': '.zip',
};

/** Detect receive_id_type from ID prefix. om_xxx → reply, oc_xxx → chat_id, ou_xxx → open_id, @→email, else user_id */
export function detectIdType(id: string): 'reply' | 'open_id' | 'chat_id' | 'user_id' | 'email' {
  if (id.startsWith('om_')) return 'reply';
  if (id.startsWith('oc_')) return 'chat_id';
  if (id.startsWith('ou_')) return 'open_id';
  if (id.includes('@')) return 'email';
  return 'user_id';
}

async function streamToBuffer(stream: any): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks);
}

/** Pull human-readable strings out of a card JSON tree (works for v1 and v2). */
function extractCardText(value: any, out: string[] = []): string[] {
  if (!value || typeof value !== 'object') return out;
  if (Array.isArray(value)) {
    for (const v of value) extractCardText(v, out);
    return out;
  }
  for (const [k, v] of Object.entries(value)) {
    if ((k === 'content' || k === 'text') && typeof v === 'string') {
      const s = v.trim();
      if (s && out[out.length - 1] !== s) out.push(s);
    } else {
      extractCardText(v, out);
    }
  }
  return out;
}

/**
 * Fetch a child message's full interactive-card JSON. The plain GET returns only
 * the "please upgrade your client" shell; card_msg_content_type=raw_card_content
 * returns {"json_card":"<string>"}. If the bot is not in the original chat the
 * tenant token fails with 230002 — retry with the user token.
 */
async function getRawCard(client: any, messageId: string): Promise<{ card?: any; error?: string; via_user_token?: boolean }> {
  const payload = () => ({
    path: { message_id: messageId },
    params: { card_msg_content_type: 'raw_card_content' },
  }) as any;
  const parse = (res: any): any | undefined => {
    const raw = res?.data?.items?.[0]?.body?.content ?? res?.items?.[0]?.body?.content;
    if (!raw) return undefined;
    let content: any = raw;
    try { content = JSON.parse(raw); } catch {}
    const jsonCard = typeof content === 'string' ? content : (content?.json_card ?? content?.card);
    if (typeof jsonCard === 'string') { try { return JSON.parse(jsonCard); } catch { return undefined; } }
    return jsonCard && typeof jsonCard === 'object' ? jsonCard : undefined;
  };
  const attempt = async (opts?: any) => {
    const res = await client.im.message.get(payload(), opts);
    if (res?.code !== undefined && res.code !== 0) throw new Error(`Lark API ${res.code}: ${res.msg}`);
    return parse(res);
  };

  let firstErr = '';
  try {
    const card = await attempt();
    if (card) return { card };
    firstErr = 'raw card content was empty';
  } catch (e: any) {
    firstErr = String(e?.response?.data ? `Lark API ${e.response.data.code}: ${e.response.data.msg}` : (e?.message ?? e));
  }
  try {
    const card = await attempt(asUser());
    if (card) return { card, via_user_token: true };
    return { error: `${firstErr}; user-token retry returned no card` };
  } catch (e: any) {
    const second = String(e?.response?.data ? `Lark API ${e.response.data.code}: ${e.response.data.msg}` : (e?.message ?? e));
    return { error: `${firstErr}; user-token retry: ${second}` };
  }
}

export function registerImTools(server: McpServer) {
  // ── send ───────────────────────────────────────────────────────────────────
  server.tool(
    'feishu_im_send',
    [
      'Send a message or reply.',
      '',
      'receive_id: ou_xxx (open_id), oc_xxx (chat_id), om_xxx (replies to that message), email, or user_id.',
      'Topic-groups: pass the message om_ id plus reply_in_thread=true to post into that topic.',
      'Type is auto-detected from prefix — no receive_id_type needed.',
      '',
      'MESSAGE TYPES (pick one):',
      '  text        — plain text. NO markdown rendering.',
      '  post        — rich text. Supply post_title + post_rows (array of rows, each row = array of elements).',
      '                Elements: {tag:"text",text:"...",style?:["bold","italic","inline_code",...]}',
      '                          {tag:"a",text:"label",href:"https://..."}',
      '                          {tag:"at",user_id:"ou_xxx",user_name:"name"}',
      '  interactive — card (schema 2.0 JSON string). Markdown rendered inside markdown elements.',
      '  file        — supply file_path. Images (.png/.jpg/.gif/.webp) → image msg; others → file attachment.',
    ].join('\n'),
    {
      receive_id: z.string().describe('Recipient: ou_xxx (open_id), oc_xxx (chat_id), om_xxx (reply to that message), email, or user_id. Type auto-detected from prefix.'),
      text:       z.string().optional().describe('Plain text message (use for simple messages)'),
      post_title: z.string().optional().describe('Title for a post (rich-text) message'),
      post_rows:  z.array(z.array(z.record(z.any()))).optional()
                    .describe('Rows of a post message. Each row is an array of inline elements (text/a/at tags).'),
      card:       z.string().optional().describe('Interactive card as a JSON string (schema 2.0). Use for tables, buttons, complex layouts.'),
      file_path:  z.string().optional().describe('Absolute local path to a file or image to send. Images (.png/.jpg/.gif/.webp) are sent as image messages; other files as attachments.'),
      file_name:  z.string().optional().describe('Override display filename (defaults to basename of file_path)'),
      reply_in_thread: z.boolean().optional()
                    .describe('Only for om_ (reply) targets: post the reply into a topic/thread instead of as a flat reply. Use in topic-groups.'),
    },
    async ({ receive_id, text, post_title, post_rows, card, file_path, file_name, reply_in_thread }) => withAuth(async () => {
      if (!receive_id) throw new Error('Provide receive_id');
      const isReply = detectIdType(receive_id) === 'reply';
      const client = getLarkClient();

      let msg_type: string;
      let content: string;

      if (file_path) {
        const name = file_name ?? basename(file_path);
        const ext = extname(name).toLowerCase();
        const isImage = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'].includes(ext);
        if (isImage) {
          const res = await (client.im.image as any).create({
            data: { image_type: 'message', image: createReadStream(file_path) },
          });
          const code = res?.code ?? res?.data?.code;
          if (code !== undefined && code !== 0) throw new Error(`Image upload error ${code}: ${res?.msg ?? res?.data?.msg}`);
          msg_type = 'image';
          content = JSON.stringify({ image_key: res.data?.image_key ?? res.image_key });
        } else {
          const EXT_TO_TYPE: Record<string, string> = {
            '.mp4': 'mp4', '.mov': 'mp4', '.avi': 'mp4',
            '.pdf': 'pdf', '.doc': 'doc', '.docx': 'doc',
            '.xls': 'xls', '.xlsx': 'xls', '.ppt': 'ppt', '.pptx': 'ppt',
            '.mp3': 'opus', '.wav': 'opus', '.ogg': 'opus', '.m4a': 'opus',
          };
          const fileType = EXT_TO_TYPE[ext] ?? 'stream';
          const res = await (client.im.file as any).create({
            data: { file_type: fileType, file_name: name, file: createReadStream(file_path) },
          });
          const code = res?.code ?? res?.data?.code;
          if (code !== undefined && code !== 0) throw new Error(`File upload error ${code}: ${res?.msg ?? res?.data?.msg}`);
          msg_type = 'file';
          content = JSON.stringify({ file_key: res.data?.file_key ?? res.file_key });
        }
      } else if (card) {
        msg_type = 'interactive';
        content = card;
      } else if (post_rows !== undefined || post_title !== undefined) {
        msg_type = 'post';
        content = JSON.stringify({
          zh_cn: { title: post_title ?? '', content: post_rows ?? [] },
        });
      } else if (text !== undefined) {
        msg_type = 'text';
        content = JSON.stringify({ text });
      } else {
        throw new Error('Provide one of: text, post_title+post_rows, card, or file_path');
      }

      let res: any;
      if (isReply) {
        res = await client.im.message.reply({
          path: { message_id: receive_id },
          data: { msg_type, content, ...(reply_in_thread ? { reply_in_thread: true } : {}) },
        });
      } else {
        res = await client.im.message.create({
          params: { receive_id_type: detectIdType(receive_id) },
          data: { receive_id, msg_type, content },
        } as any);
      }
      if (res.code !== 0) throw new Error(`Lark API ${res.code}: ${res.msg}`);
      // Live2D: message sent → idle (put down pen)
      live2d.expression(1).catch(() => {});
      return { message_id: res.data?.message_id, chat_id: res.data?.chat_id, sent: true, msg_type };
    }),
  );

  // ── read ───────────────────────────────────────────────────────────────────
  server.tool(
    'feishu_im_read',
    'Read messages from a chat or message thread.',
    {
      container_id:      z.string().describe('chat_id or message_id (for thread)'),
      container_id_type: z.enum(['chat', 'thread']).default('chat'),
      page_size:         z.number().int().default(20).optional(),
    },
    async ({ container_id, container_id_type, page_size }) => withAuth(async () => {
      const client = getLarkClient();
      const res = await client.im.message.list({
        params: { container_id_type, container_id, page_size: page_size ?? 20, sort_type: 'ByCreateTimeDesc' },
      });
      if ((res as any).code !== 0) throw new Error(`Lark API ${(res as any).code}: ${(res as any).msg}`);
      const items = ((res as any).data?.items ?? []).map((m: any) => {
        let body = m.body?.content;
        try { body = JSON.parse(body); } catch {}
        return {
          message_id: m.message_id,
          sender_id:  m.sender?.id,
          sender_type: m.sender?.sender_type,
          create_time: m.create_time,
          msg_type:   m.msg_type,
          content:    body,
        };
      });
      return { messages: items, count: items.length };
    }),
  );

  // ── fetch_resource ─────────────────────────────────────────────────────────
  server.tool(
    'feishu_im_fetch_resource',
    'Download a file or image from a Lark message to a local temp file. Use the file_key or image_key from message content.',
    {
      message_id: z.string().describe('Message ID (om_xxx)'),
      file_key:   z.string().describe('file_key (file_xxx) or image_key (img_xxx) from the message content'),
      type:       z.enum(['image', 'file']).describe('"image" for images, "file" for files/audio/video'),
    },
    async ({ message_id, file_key, type }) => withAuth(async () => {
      const client = getLarkClient();
      const res = await (client.im.messageResource as any).get({
        path: { message_id, file_key },
        params: { type },
      });
      if (res.code !== undefined && res.code !== 0) throw new Error(`Lark API ${res.code}: ${res.msg}`);

      // Response is a binary stream
      const stream = typeof res.getReadableStream === 'function' ? res.getReadableStream() : res;
      const buffer = await streamToBuffer(stream);

      // Infer extension from Content-Type header
      const contentType: string = res.headers?.['content-type'] ?? '';
      const mimeType = contentType.split(';')[0].trim();
      const ext = MIME_TO_EXT[mimeType] ?? (type === 'image' ? '.bin' : '.bin');

      const dir = join(tmpdir(), 'lark-mcp');
      await mkdir(dir, { recursive: true });
      const saved_path = join(dir, `${file_key}${ext}`);
      await writeFile(saved_path, buffer);

      return { saved_path, size_bytes: buffer.length, content_type: contentType, file_key };
    }),
  );

  // ── read_merge_forward ─────────────────────────────────────────────────────
  server.tool(
    'feishu_im_read_merge_forward',
    [
      'Read the child messages inside a merged-forward (merge_forward) message.',
      'Give the merge_forward message_id (om_xxx); returns each child message with its',
      'msg_type and parsed content — text body, file file_key/file_name, image image_key,',
      'and interactive cards expanded to their full JSON (card_text holds the readable text).',
      'Set download_files=true to also download file/image children to local temp files.',
    ].join('\n'),
    {
      message_id:     z.string().describe('The merge_forward message ID (om_xxx)'),
      download_files: z.boolean().default(false).optional()
                      .describe('Also download file/image children to local temp files'),
    },
    async ({ message_id, download_files }) => withAuth(async () => {
      const client = getLarkClient();
      const res = await client.im.message.get({ path: { message_id } });
      if (res.code !== 0) throw new Error(`Lark API ${res.code}: ${res.msg}`);
      const items: any[] = res.data?.items ?? [];
      // Children are marked by upper_message_id === the forward's own message_id.
      // Fall back to "everything but the parent" if that marker is absent.
      let children = items.filter((m: any) => m.upper_message_id === message_id);
      if (children.length === 0) children = items.filter((m: any) => m.message_id !== message_id);

      const out: any[] = [];
      for (const m of children) {
        let body: any = m.body?.content;
        try { body = JSON.parse(body); } catch {}
        const entry: any = {
          message_id:       m.message_id,
          upper_message_id: m.upper_message_id,
          msg_type:         m.msg_type,
          sender_id:        m.sender?.id,
          create_time:      m.create_time,
          content:          body,
        };
        if (m.msg_type === 'interactive') {
          const raw = await getRawCard(client, m.message_id);
          if (raw.card) {
            entry.content = raw.card;
            entry.card_raw = true;
            if (raw.via_user_token) entry.card_via_user_token = true;
            const text = extractCardText(raw.card);
            if (text.length) entry.card_text = text.join('\n');
          } else if (raw.error) {
            entry.card_error = raw.error;
          }
        }
        if (download_files && body && (m.msg_type === 'file' || m.msg_type === 'image')) {
          const fileKey = body.file_key ?? body.image_key;
          const kind = m.msg_type === 'image' ? 'image' : 'file';
          try {
            // Merged-forward children have no resources of their own: the file lives
            // under the PARENT forward's message_id. Using the child's id gives
            // 234003 "File not in msg".
            const r = await (client.im.messageResource as any).get({
              path: { message_id, file_key: fileKey },
              params: { type: kind },
            });
            const stream = typeof r.getReadableStream === 'function' ? r.getReadableStream() : r;
            const buffer = await streamToBuffer(stream);
            const contentType: string = r.headers?.['content-type'] ?? '';
            const mime = contentType.split(';')[0].trim();
            const dir = join(tmpdir(), 'lark-mcp');
            await mkdir(dir, { recursive: true });
            const name = body.file_name ?? `${fileKey}${MIME_TO_EXT[mime] ?? '.bin'}`;
            const saved_path = join(dir, name);
            await writeFile(saved_path, buffer);
            entry.saved_path = saved_path;
            entry.size_bytes = buffer.length;
          } catch (e: any) {
            entry.download_error = String(e?.message ?? e);
          }
        }
        out.push(entry);
      }
      return { parent_message_id: message_id, count: out.length, children: out };
    }),
  );

  // ── search ─────────────────────────────────────────────────────────────────
  server.tool(
    'feishu_im_search',
    'Search messages by keyword. Returns matching message IDs.',
    {
      query:     z.string().describe('Search keyword'),
      page_size: z.number().int().default(20).optional(),
    },
    async ({ query, page_size }) => withModuleAuth('im', async () => {
      const client = getLarkClient();
      // Use the search/v2 message search endpoint
      const res = await (client as any).search.v2.message.create({
        params: { page_size: page_size ?? 20 },
        data: { query },
      }, asUser());
      if (res.code !== 0) throw new Error(`Lark API ${res.code}: ${res.msg}`);
      // search/v2/message returns an array of message ID strings, not full message objects
      const messageIds: string[] = res.data?.items ?? [];
      return { message_ids: messageIds, count: messageIds.length };
    }),
  );

  // ── patch (update card content) ────────────────────────────────────────────
  server.tool(
    'feishu_im_patch',
    [
      'Update the content of an existing interactive card message in-place.',
      'Use this to transition a card from one state to another (e.g. blue auth button → green success).',
      '',
      'message_id — the om_xxx ID returned when the card was originally sent.',
      'card       — the new card JSON (same format as feishu_im_send card param).',
    ].join('\n'),
    {
      message_id: z.string().describe('Message ID to update (om_xxx)'),
      card:       z.string().describe('New card JSON string (schema 2.0)'),
    },
    async ({ message_id, card }) => withAuth(async () => {
      const client = getLarkClient();
      const res = await (client as any).im.message.patch({
        path: { message_id },
        data: { content: card },
      });
      if (res.code !== 0) throw new Error(`Lark API ${res.code}: ${res.msg}`);
      return { updated: true, message_id };
    }),
  );

  // ── update_text (edit an already-sent text message) ────────────────────────
  server.tool(
    'feishu_im_update_text',
    [
      'Edit a text message that the bot already sent.',
      'message_id — the om_xxx ID of the message to edit.',
      'text       — the new plain-text content (replaces the old text entirely).',
      'Only bot-sent text messages can be edited; others return an API error.',
    ].join('\n'),
    {
      message_id: z.string().describe('Message ID to update (om_xxx)'),
      text:       z.string().describe('New plain-text content (replaces the old text)'),
    },
    async ({ message_id, text }) => withAuth(async () => {
      const client = getLarkClient();
      const res = await client.im.message.update({
        path: { message_id },
        data: { msg_type: 'text', content: JSON.stringify({ text }) },
      });
      if (res.code !== 0) throw new Error(`Lark API ${res.code}: ${res.msg}`);
      return { updated: true, message_id };
    }),
  );
}
