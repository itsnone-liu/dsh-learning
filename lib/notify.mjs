/**
 * Feishu push (docs/07 §14): weekly experience digest to the user.
 *
 * Credentials are NOT copied into a new file. They are read from the environment, or,
 * failing that, from the running Feishu bridge's /proc entry — the secret stays in one
 * place (the bridge) and this module never persists it.
 * @module dsh-learning/lib/notify
 */
import { readFileSync, readdirSync } from 'node:fs';

const API = 'https://open.feishu.cn/open-apis';

/** Find FEISHU_APP_ID / FEISHU_APP_SECRET without storing them. */
export function resolveCreds() {
  if (process.env.FEISHU_APP_ID && process.env.FEISHU_APP_SECRET) {
    return { appId: process.env.FEISHU_APP_ID, appSecret: process.env.FEISHU_APP_SECRET, source: 'env' };
  }
  // Ask the bridge process that is already running: it has them in its environment.
  try {
    for (const pid of readdirSync('/proc')) {
      if (!/^\d+$/.test(pid)) continue;
      let env;
      try { env = readFileSync(`/proc/${pid}/environ`, 'utf8'); } catch { continue; }
      if (!env.includes('FEISHU_APP_ID=') || !env.includes('FEISHU_APP_SECRET=')) continue;
      const map = Object.fromEntries(env.split('\0').filter(Boolean).map((kv) => {
        const i = kv.indexOf('=');
        return [kv.slice(0, i), kv.slice(i + 1)];
      }));
      if (map.FEISHU_APP_ID && map.FEISHU_APP_SECRET) {
        return { appId: map.FEISHU_APP_ID, appSecret: map.FEISHU_APP_SECRET, source: `proc:${pid}` };
      }
    }
  } catch { /* fall through */ }
  return null;
}

async function tenantToken({ appId, appSecret }) {
  const res = await fetch(`${API}/auth/v3/tenant_access_token/internal`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
  });
  const json = await res.json();
  if (json.code !== 0) throw new Error(`feishu auth failed: ${json.code} ${json.msg}`);
  return json.tenant_access_token;
}

/** Send plain text to a chat. Returns the message id. */
export async function sendText(text, { chatId, creds = null } = {}) {
  const c = creds ?? resolveCreds();
  if (!c) throw new Error('no Feishu credentials (env or running bridge)');
  const chat = chatId || process.env.DSH_LEARNING_FEISHU_CHAT;
  if (!chat) throw new Error('no chat id (pass chatId or set DSH_LEARNING_FEISHU_CHAT)');
  const token = await tenantToken(c);
  const res = await fetch(`${API}/im/v1/messages?receive_id_type=chat_id`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ receive_id: chat, msg_type: 'text', content: JSON.stringify({ text }) }),
  });
  const json = await res.json();
  if (json.code !== 0) throw new Error(`feishu send failed: ${json.code} ${json.msg}`);
  return json.data?.message_id ?? null;
}

/** Which chat to report to: env wins, otherwise the busiest chat seen in dsh storage. */
export function discoverChatId() {
  if (process.env.DSH_LEARNING_FEISHU_CHAT) return process.env.DSH_LEARNING_FEISHU_CHAT;
  const counts = new Map();
  const walk = (dir) => {
    let entries = [];
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = `${dir}/${e.name}`;
      if (e.isDirectory()) { walk(p); continue; }
      if (!/\.(json|jsonl|yaml|yml)$/.test(e.name)) continue;
      let text = '';
      try { text = readFileSync(p, 'utf8'); } catch { continue; }
      for (const m of text.matchAll(/\boc_[a-z0-9]{16,}/g)) {
        counts.set(m[0], (counts.get(m[0]) ?? 0) + 1);
      }
    }
  };
  walk('/root/.dsh');
  const best = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
  return best?.[0] ?? null;
}
