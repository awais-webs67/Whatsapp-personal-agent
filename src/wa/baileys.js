// WhatsApp Web session (QR scan or pairing code). Works with both normal and Business app numbers.
// This is an unofficial protocol client: WhatsApp can restrict numbers that automate through it.
import fs from 'node:fs';
import path from 'node:path';
import pino from 'pino';
import QRCode from 'qrcode';
import { HttpsProxyAgent } from 'https-proxy-agent';
import {
  makeWASocket, useMultiFileAuthState, DisconnectReason, Browsers, getContentType, fetchLatestWaWebVersion,
  isJidGroup, isJidBroadcast, isJidStatusBroadcast, isJidNewsletter, jidNormalizedUser, downloadMediaMessage } from 'baileys';
import { DATA_DIR } from '../db.js';

const logger = pino({ level: 'silent' });
// Optional outbound proxy for the WhatsApp connection (must allow WebSocket upgrades).
const PROXY = process.env.WA_PROXY || '';
const proxyAgent = () => (PROXY ? new HttpsProxyAgent(PROXY) : undefined);
const WRAPPERS = ['ephemeralMessage', 'viewOnceMessage', 'viewOnceMessageV2', 'documentWithCaptionMessage', 'editedMessage'];
const LABELS = { imageMessage: 'image', videoMessage: 'video', audioMessage: 'voice note', documentMessage: 'document', stickerMessage: 'sticker', locationMessage: 'location', contactMessage: 'contact' };

function unwrap(message) {
  let m = message;
  for (let i = 0; i < 4 && m; i++) {
    const w = WRAPPERS.find((k) => m[k]?.message);
    if (!w) break;
    m = m[w].message;
  }
  return m;
}

// The WhatsApp Web version to present, checked every 6 hours (an old one is refused with 405).
let versionCache = null;
let versionAt = 0;
async function waVersion() {
  if (process.env.NODE_ENV === 'test') return null;
  if (versionCache && Date.now() - versionAt < 6 * 3_600_000) return versionCache;
  try {
    const r = await fetchLatestWaWebVersion({ signal: AbortSignal.timeout(10_000) });
    if (r?.version && r.isLatest !== false) { versionCache = r.version; versionAt = Date.now(); }
  } catch { /* keep the last one, or Baileys' own */ }
  return versionCache;
}

const digits = (jid) => (jid && /@(s\.whatsapp\.net|c\.us)$/.test(jid) ? jid.split('@')[0].split(':')[0] : null);

const adOf = (a) => (a && (a.sourceId || a.title) ? { id: a.sourceId ? String(a.sourceId) : null, title: a.title || null, url: a.sourceUrl || null } : null);

const quotedText = (q) => {
  if (!q) return null;
  const t = getContentType(q);
  const b = t && q[t];
  return (typeof b === 'string' ? b : b?.text || b?.caption || (LABELS[t] ? `[${LABELS[t]}]` : '')).slice(0, 300) || null;
};

/** Baileys message -> our neutral shape, or null for things we don't track (groups, reactions...). */
export function toNeutral(msg) {
  const jid = msg.key?.remoteJid;
  if (!jid || !msg.message) return null;
  if (isJidGroup(jid) || isJidBroadcast(jid) || isJidStatusBroadcast(jid) || isJidNewsletter(jid)) return null;
  const content = unwrap(msg.message);
  const type = getContentType(content);
  if (!type || ['protocolMessage', 'reactionMessage', 'senderKeyDistributionMessage', 'messageContextInfo', 'pollUpdateMessage'].includes(type)) return null;
  const body = content[type];
  const caption = typeof body === 'string' ? body : body?.text || body?.caption || '';
  const label = LABELS[type];
  const text = label ? `[${label}]${caption ? ` ${caption}` : ''}` : caption;
  if (!text) return null;
  return {
    jid: jidNormalizedUser(jid),
    phone: digits(jid) || digits(msg.key.remoteJidAlt) || digits(msg.key.senderPn),
    name: msg.key.fromMe ? null : msg.pushName || null,
    waId: msg.key.id,
    fromMe: !!msg.key.fromMe,
    text,
    type: label ? 'media' : 'text',
    ts: Number(msg.messageTimestamp || 0) * 1000 || Date.now(),
    // Click-to-WhatsApp ads: the first message carries the ad it came from (not always, on linked devices).
    ad: adOf(body?.contextInfo?.externalAdReply),
    // Voice notes can be fetched later and turned into text.
    audio: type === 'audioMessage' ? { mime: body?.mimetype || 'audio/ogg', fetch: () => downloadMediaMessage(msg, 'buffer', {}) } : null,
    image: type === 'imageMessage' ? { mime: body?.mimetype || 'image/jpeg', fetch: () => downloadMediaMessage(msg, 'buffer', {}) } : null,
    // A reply to an earlier message: which one, and what it said.
    replyTo: body?.contextInfo?.stanzaId || null,
    replyText: quotedText(body?.contextInfo?.quotedMessage),
    raw: { key: msg.key },
  };
}

export class QrConnector {
  /** @param {{id:number}} account  @param {{onStatus,onMessages,onContacts}} hooks */
  constructor(account, hooks) {
    this.account = account;
    this.hooks = hooks;
    this.dir = path.join(DATA_DIR, 'sessions', String(account.id));
    this.sock = null;
    this.stopped = false;
    this.retries = 0;
    this.lastKeys = new Map(); // jid -> last inbound message key (for read receipts)
    this.pairPhone = null;
    this.undecryptable = new Set();
  }

  async start({ pairPhone = null } = {}) {
    this.stopped = false;
    this.pairPhone = pairPhone ? String(pairPhone).replace(/\D/g, '') : null;
    await this.#open();
  }

  async #open() {
    fs.mkdirSync(this.dir, { recursive: true });
    const { state, saveCreds } = await useMultiFileAuthState(this.dir);
    this.hooks.onStatus({ state: 'connecting' });
    const version = await waVersion();
    const sock = makeWASocket({
      auth: state, logger,
      ...(version ? { version } : {}),
      agent: proxyAgent(), fetchAgent: proxyAgent(),
      // WhatsApp rejects the "Desktop" client identity (closes with 428); a Chrome identity links fine.
      browser: Browsers.windows('Chrome'),
      syncFullHistory: true,        // pull existing chats so the agent can read past conversations
      markOnlineOnConnect: false,   // keep phone notifications working
      generateHighQualityLinkPreview: false,
      getMessage: async (key) => { const text = this.hooks.getMessage?.(key.id); return text ? { conversation: text } : undefined; },
    });
    this.sock = sock;
    let pairingRequested = false;

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
      if (sock !== this.sock) return;
      if (qr) {
        if (this.pairPhone && !pairingRequested && !sock.authState.creds.registered) {
          pairingRequested = true;
          try {
            const code = await sock.requestPairingCode(this.pairPhone);
            this.hooks.onStatus({ state: 'pairing', pairingCode: code?.match(/.{1,4}/g)?.join('-') || code });
          } catch (e) {
            this.hooks.onStatus({ state: 'error', error: `Pairing code failed: ${e.message}` });
          }
        } else if (!this.pairPhone) {
          this.hooks.onStatus({ state: 'qr', qr: await QRCode.toDataURL(qr, { margin: 1, width: 320, color: { dark: '#191F24', light: '#FFFFFF' } }) });
        }
      }
      if (connection === 'open') {
        this.retries = 0;
        this.refused = 0;
        this.pairPhone = null;
        this.hooks.onStatus({ state: 'connected', me: digits(jidNormalizedUser(sock.user?.id)) || sock.user?.id, pushName: sock.user?.name || null });
        // Labels arrive only once, when a number is first linked. If we have none, ask WhatsApp for them again.
        if (this.hooks.needsLabels?.()) setTimeout(() => { if (sock === this.sock) this.refreshLabels().catch((e) => this.hooks.onNotice?.('warn', `could not load WhatsApp labels: ${e.message}`)); }, 20_000);
      }
      if (connection === 'close') {
        const code = lastDisconnect?.error?.output?.statusCode;
        if (this.stopped) return;
        if (code === DisconnectReason.loggedOut) {
          fs.rmSync(this.dir, { recursive: true, force: true });
          this.sock = null;
          this.hooks.onStatus({ state: 'logged_out', error: 'Logged out from the phone. Link the device again.' });
          return;
        }
        // 405 = WhatsApp refused this client, usually because WhatsApp Web moved to a new version: fetch it again.
        if (code === 405) {
          this.refused = (this.refused || 0) + 1;
          versionAt = 0;
          if (this.refused >= 4) {
            const delay = Math.min(10 * 60_000, 60_000 * this.refused);
            this.hooks.onStatus({ state: 'error', error: 'WhatsApp keeps refusing the connection (405). Retrying every few minutes. If it is not back within 30 minutes: press Unlink, then Show QR and scan again from the phone.' });
            setTimeout(() => { if (!this.stopped) this.#open().catch((e) => this.hooks.onStatus({ state: 'error', error: e.message })); }, delay);
            return;
          }
        }
        // 515 right after pairing is expected: WhatsApp asks the client to reconnect.
        const delay = code === DisconnectReason.restartRequired ? 500 : Math.min(60_000, 2000 * 2 ** this.retries++);
        this.hooks.onStatus({ state: 'connecting', error: code === DisconnectReason.restartRequired ? null : `Connection dropped (${code ?? 'unknown'}), retrying` });
        setTimeout(() => { if (!this.stopped) this.#open().catch((e) => this.hooks.onStatus({ state: 'error', error: e.message })); }, delay);
      }
    });

    const forward = (msgs, live) => {
      const out = [];
      for (const m of msgs) {
        // Stub type 2 = WhatsApp delivered a message this session could not decrypt (it retries by itself).
        if (live && m.messageStubType === 2 && !m.key?.fromMe && !this.undecryptable.has(m.key?.remoteJid)) {
          this.undecryptable.add(m.key?.remoteJid);
          this.hooks.onNotice?.('warn', `a message from ${m.pushName || m.key?.remoteJid} could not be decrypted yet (${m.messageStubParameters?.[0] || 'no session'}). WhatsApp retries automatically; if it keeps happening, unlink and link the number again.`);
        }
        const n = toNeutral(m);
        if (!n) continue;
        if (!n.fromMe) this.lastKeys.set(n.jid, m.key);
        out.push(n);
      }
      if (out.length) this.hooks.onMessages(out, { live });
    };
    sock.ev.on('messages.upsert', ({ messages, type }) => forward(messages, type === 'notify'));
    sock.ev.on('messaging-history.set', ({ messages = [], contacts = [] }) => {
      this.#contacts(contacts);
      forward(messages, false);
    });
    sock.ev.on('contacts.upsert', (c) => this.#contacts(c));
    // WhatsApp Business labels: names and which chat has which label, kept in step with the phone.
    sock.ev.on('labels.edit', (l) => this.hooks.onLabel?.(l));
    // WhatsApp may name the chat by its hidden ID (@lid) or by the phone number; we keep both so it matches our chat.
    sock.ev.on('labels.association', async ({ association: a, type }) => {
      if (!(a?.type === 'label_jid' || a?.chatId)) return;
      this.hooks.onLabelChat?.(a.chatId, a.labelId, type, await this.altJid(a.chatId));
    });
  }

  #contacts(contacts) {
    const list = contacts
      .map((c) => ({ jid: c.id && jidNormalizedUser(c.id), phone: digits(c.id) || digits(c.phoneNumber), name: c.name || c.notify || c.verifiedName || null }))
      .filter((c) => c.jid && c.name && !isJidGroup(c.jid));
    if (list.length) this.hooks.onContacts(list);
  }

  #need() {
    if (!this.sock?.user) throw new Error('WhatsApp is not connected');
    return this.sock;
  }

  /** Is this the owner's own "Message yourself" chat? */
  isSelf(jid) {
    const u = this.sock?.user;
    if (!u || !jid) return false;
    return [u.id, u.lid].filter(Boolean).map((x) => jidNormalizedUser(x)).includes(jidNormalizedUser(jid));
  }

  /** WhatsApp Business profile and catalogue of this number, as plain text (best effort). */
  async profile() {
    const sock = this.#need();
    const me = jidNormalizedUser(sock.user.id);
    const lines = [];
    const p = await sock.getBusinessProfile(me).catch(() => null);
    if (p) {
      if (p.category) lines.push(`Category: ${p.category}`);
      if (p.description) lines.push(`Description: ${p.description}`);
      if (p.address) lines.push(`Address: ${p.address}`);
      if (p.email) lines.push(`Email: ${p.email}`);
      if (p.website?.length) lines.push(`Website: ${[].concat(p.website).join(', ')}`);
    }
    const cat = await sock.getCatalog({ jid: me, limit: 50 }).catch(() => null);
    for (const item of cat?.products || []) {
      const price = item.price ? ` - ${item.currency || ''} ${Number(item.price) / 1000}` : '';
      lines.push(`Product: ${item.name}${price}${item.description ? ` - ${String(item.description).replace(/\s+/g, ' ').slice(0, 300)}` : ''}`);
    }
    return lines.join('\n');
  }

  /** Put an existing label on a chat (WhatsApp Business only). */
  async addChatLabel(jid, labelId) { await this.#need().addChatLabel(jid, String(labelId)); }
  async removeChatLabel(jid, labelId) { await this.#need().removeChatLabel(jid, String(labelId)); }
  /**
   * Load every WhatsApp Business label (and which chat has which) again from WhatsApp. Labels are sent only when
   * a number is first linked, so a number linked earlier needs this once. The phone's labels are not changed.
   */
  async refreshLabels() {
    const s = this.#need();
    await s.authState.keys.set({ 'app-state-sync-version': { regular: null, regular_low: null, regular_high: null } });
    await s.resyncAppState(['regular', 'regular_low', 'regular_high'], true);
    this.hooks.onLabelsLoaded?.();
  }
  /** The other name of a chat: the phone number for a hidden @lid ID, or the @lid for a phone number. */
  async altJid(jid) {
    const map = this.sock?.signalRepository?.lidMapping;
    if (!map || !jid) return null;
    try { return String(jid).endsWith('@lid') ? (await map.getPNForLID(jid)) || null : (await map.getLIDForPN(jid)) || null; } catch { return null; }
  }
  /** Make a new label on the phone. */
  async createLabel(id, name, color = 0) { await this.#need().addLabel('', { id: String(id), name, color, deleted: false }); }
  /** Delete a label on the phone (WhatsApp takes it off every chat). */
  async deleteLabel(id, name, color = 0) { await this.#need().addLabel('', { id: String(id), name, color, deleted: true }); }

  async sendText(jid, text, { quote } = {}) {
    // A reply quotes the earlier message, the way it looks when you reply on the phone.
    const quoted = quote?.id ? { key: { remoteJid: jid, id: quote.id, fromMe: !!quote.fromMe }, message: { conversation: quote.text || '' } } : undefined;
    const sent = await this.#need().sendMessage(jid, { text }, quoted ? { quoted } : undefined);
    return sent?.key?.id || null;
  }
  async typing(jid, on) {
    const sock = this.#need();
    if (on) await sock.sendPresenceUpdate('available').catch(() => {});
    await sock.sendPresenceUpdate(on ? 'composing' : 'paused', jid).catch(() => {});
  }
  async deleteForEveryone(jid, key) {
    if (key) await this.#need().sendMessage(jid, { delete: key }).catch(() => {});
  }
  async markRead(jid) {
    const key = this.lastKeys.get(jid);
    if (key) await this.#need().readMessages([key]).catch(() => {});
  }
  async idle() {
    await this.sock?.sendPresenceUpdate('unavailable').catch(() => {});
  }

  async stop({ logout = false } = {}) {
    this.stopped = true;
    const sock = this.sock;
    this.sock = null;
    if (!sock) { if (logout) fs.rmSync(this.dir, { recursive: true, force: true }); return; }
    if (logout) {
      await sock.logout().catch(() => {});
      fs.rmSync(this.dir, { recursive: true, force: true });
    } else {
      sock.end(undefined);
    }
  }
}
