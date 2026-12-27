import express from 'express';
import whatsapp from 'whatsapp-web.js';
import QRCode from 'qrcode';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';

const { Client, LocalAuth, NoAuth } = whatsapp;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const memoryOnly = process.env.STORE_IN_MEMORY === 'true';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const AUTH_DIR = process.env.WWEBJS_AUTH_DIR || path.join(__dirname, '.wwebjs_auth');
const DATA_FILE = path.join(DATA_DIR, 'store.json');
const ADMIN_USER = process.env.ADMIN_USER || '';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
if (process.env.NODE_ENV === 'production' && (!ADMIN_USER || !ADMIN_PASSWORD)) {
  throw new Error('Set ADMIN_USER and ADMIN_PASSWORD before running in production.');
}
if (!memoryOnly) fs.mkdirSync(DATA_DIR, { recursive: true });
const emptyStore = { contacts: [], campaigns: [], messages: [] };
function loadStore() {
  try { return { ...emptyStore, ...JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')) }; }
  catch { return structuredClone(emptyStore); }
}
let store = memoryOnly ? structuredClone(emptyStore) : loadStore();
const instanceId = crypto.randomUUID();
let contactsVersion = 0;
let activityVersion = 0;
function saveStore(section = 'activity') {
  if (section === 'contacts') contactsVersion++;
  else activityVersion++;
  if (memoryOnly) return;
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2));
  fs.renameSync(tmp, DATA_FILE);
}
const id = () => crypto.randomUUID();
let client;
let waState = 'initializing', qrDataUrl = null, waError = null;
let activeCampaign = null, pauseRequested = false, stopRequested = false;
function createWhatsAppClient() {
  const instance = new Client({
    authStrategy: memoryOnly ? new NoAuth() : new LocalAuth({ clientId: 'e-postman', dataPath: AUTH_DIR }),
    ...(memoryOnly && { authTimeoutMs: 120000 }),
    puppeteer: {
      headless: true,
      ...(process.env.PUPPETEER_EXECUTABLE_PATH ? { executablePath: process.env.PUPPETEER_EXECUTABLE_PATH } : {}),
      args: [
        '--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage',
        ...(memoryOnly ? ['--disable-gpu', '--renderer-process-limit=1'] : [])
      ]
    }
  });
  instance.on('qr', async qr => { qrDataUrl = await QRCode.toDataURL(qr, { width: 280, margin: 2 }); waState = 'qr'; waError = null; });
  instance.on('authenticated', () => { waState = 'authenticated'; qrDataUrl = null; waError = null; });
  instance.on('ready', () => { waState = 'ready'; qrDataUrl = null; waError = null; });
  instance.on('auth_failure', msg => { waState = 'auth_failure'; waError = String(msg); });
  instance.on('disconnected', reason => { waState = 'disconnected'; qrDataUrl = null; waError = String(reason); });
  instance.on('message_ack', (msg, ack) => {
    const record = store.messages.find(m => m.waMessageId === msg.id?._serialized);
    if (record) { record.ack = ack; saveStore(); }
  });
  client = instance;
  instance.initialize().catch(err => { waState = 'error'; waError = err.message; });
  return instance;
}
createWhatsAppClient();
// Public health check for the hosting platform.
app.get('/health', (_req, res) => res.json({ ok: true }));

// Protect the dashboard and every API route with HTTP Basic Auth in production.
if (ADMIN_USER && ADMIN_PASSWORD) {
  const safeEqual = (a, b) => {
    const left = Buffer.from(a);
    const right = Buffer.from(b);
    return left.length === right.length && crypto.timingSafeEqual(left, right);
  };
  app.use((req, res, next) => {
    const header = req.headers.authorization || '';
    if (!header.startsWith('Basic ')) {
      res.setHeader('WWW-Authenticate', 'Basic realm="E-postman"');
      return res.status(401).send('Authentication required');
    }
    let decoded = '';
    try { decoded = Buffer.from(header.slice(6), 'base64').toString('utf8'); } catch {}
    const separator = decoded.indexOf(':');
    const username = separator >= 0 ? decoded.slice(0, separator) : '';
    const password = separator >= 0 ? decoded.slice(separator + 1) : '';
    if (!safeEqual(username, ADMIN_USER) || !safeEqual(password, ADMIN_PASSWORD)) {
      res.setHeader('WWW-Authenticate', 'Basic realm="E-postman"');
      return res.status(401).send('Invalid credentials');
    }
    next();
  });
}

app.use('/api', (_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));
app.get('/api/status', (_req, res) => res.json({ state: waState, qr: qrDataUrl, error: waError, campaignRunning: Boolean(activeCampaign), activeCampaignId: activeCampaign }));
app.get('/api/dashboard', (req, res) => {
  const sameInstance = req.query.instance === instanceId;
  const changedContacts = !sameInstance || req.query.contacts !== String(contactsVersion);
  const changedActivity = !sameInstance || req.query.activity !== String(activityVersion);
  res.json({
    instanceId, contactsVersion, activityVersion, memoryOnly,
    state: waState, qr: qrDataUrl, error: waError, campaignRunning: Boolean(activeCampaign),
    ...(changedContacts && { contacts: store.contacts }),
    ...(changedActivity && {
      campaigns: store.campaigns.slice(-20).reverse().map(({ id, name, status, sent, total }) => ({ id, name, status, sent, total })),
      messages: store.messages.slice(-30).reverse().map(({ name, status, text }) => ({ name, status, text: text?.slice(0, 100) }))
    })
  });
});
app.post('/api/logout', async (_req, res) => {
  if (activeCampaign) return res.status(409).json({ error: 'Stop the active campaign before switching WhatsApp accounts.' });
  try {
    waState = 'logging_out'; qrDataUrl = null; waError = null;
    await client.logout();
    waState = 'initializing';
    createWhatsAppClient();
    res.json({ ok: true, message: 'WhatsApp logged out. Scan the new QR code to connect another number.' });
  } catch (e) {
    waState = 'error'; waError = e.message;
    res.status(500).json({ error: e.message });
  }
});
app.get('/api/contacts', (_req, res) => res.json(store.contacts));
app.post('/api/contacts', (req, res) => {
  const { name, phone, optedIn } = req.body || {};
  const cleanPhone = String(phone || '').replace(/[^\d]/g, '');
  if (!name?.trim() || cleanPhone.length < 8 || cleanPhone.length > 15) return res.status(400).json({ error: 'Enter a name and a valid phone number with country code.' });
  if (store.contacts.some(c => c.phone === cleanPhone)) return res.status(409).json({ error: 'This phone number already exists.' });
  const contact = { id: id(), name: name.trim(), phone: cleanPhone, optedIn: optedIn === true, createdAt: new Date().toISOString() };
  store.contacts.push(contact); saveStore('contacts'); res.status(201).json(contact);
});
app.post('/api/contacts/import', (req, res) => {
  const rows = Array.isArray(req.body?.contacts) ? req.body.contacts : [];
  if (rows.length > 2000) return res.status(400).json({ error: 'Import is limited to 2,000 rows at a time.' });
  if (memoryOnly && activeCampaign) return res.status(409).json({ error: 'Wait for the current campaign to finish before uploading a new list.' });
  const nextContacts = memoryOnly ? [] : store.contacts;
  const knownPhones = new Set(nextContacts.map(contact => contact.phone));
  let added = 0, skipped = 0;
  for (const row of rows) {
    const phone = String(row.phone || '').replace(/[^\d]/g, ''), name = String(row.name || '').trim();
    if (!name || phone.length < 8 || phone.length > 15 || knownPhones.has(phone)) { skipped++; continue; }
    knownPhones.add(phone);
    nextContacts.push({ id: id(), name, phone, optedIn: row.optedIn === true, createdAt: new Date().toISOString() }); added++;
  }
  if (added) {
    store.contacts = nextContacts;
    saveStore('contacts');
  }
  res.json({ added, skipped, ...(memoryOnly && added > 0 && { replaced: true }) });
});
app.patch('/api/contacts/:id/consent', (req, res) => {
  const contact = store.contacts.find(c => c.id === req.params.id);
  if (!contact) return res.status(404).json({ error: 'Contact not found.' });
  if (typeof req.body?.optedIn !== 'boolean') return res.status(400).json({ error: 'optedIn must be true or false.' });
  contact.optedIn = req.body.optedIn;
  saveStore('contacts'); res.json(contact);
});
app.delete('/api/contacts/:id', (req, res) => { store.contacts = store.contacts.filter(c => c.id !== req.params.id); saveStore('contacts'); res.json({ ok: true }); });
app.get('/api/campaigns', (_req, res) => res.json(store.campaigns.slice().reverse()));
app.get('/api/messages', (_req, res) => res.json(store.messages.slice(-300).reverse()));
async function wait(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
async function runCampaign(campaign) {
  activeCampaign = campaign.id; pauseRequested = false; stopRequested = false;
  campaign.status = 'running'; campaign.startedAt = new Date().toISOString(); saveStore();
  const selectedIds = new Set(campaign.contactIds);
  const recipients = store.contacts.filter(c => selectedIds.has(c.id));
  campaign.total = recipients.length; campaign.sent = 0; campaign.failed = 0; saveStore();
  for (const contact of recipients) {
    if (pauseRequested) {
      campaign.status = 'paused'; saveStore();
      while (pauseRequested && !stopRequested) await wait(500);
      if (!stopRequested) { campaign.status = 'running'; saveStore(); }
    }
    if (stopRequested) break;
    if (!contact.optedIn || !store.contacts.includes(contact)) continue;
    if (waState !== 'ready') { campaign.status = 'interrupted'; campaign.error = 'WhatsApp disconnected. Reconnect and start a new campaign.'; break; }
    const body = campaign.text.replaceAll('{name}', contact.name).replaceAll('{phone}', contact.phone);
    const message = { id: id(), campaignId: campaign.id, contactId: contact.id, name: contact.name, phone: contact.phone, text: memoryOnly ? body.slice(0, 100) : body, status: 'sending', createdAt: new Date().toISOString() };
    store.messages.push(message); saveStore();
    try {
      const sent = await client.sendMessage(`${contact.phone}@c.us`, body);
      message.status = 'sent'; message.waMessageId = sent.id?._serialized || null; message.sentAt = new Date().toISOString(); campaign.sent++;
    } catch (e) { message.status = 'failed'; message.error = String(e.message || e).slice(0, 300); campaign.failed++; }
    saveStore();
    if (!stopRequested) await wait(campaign.delayMs);
  }
  campaign.status = stopRequested ? 'stopped' : (campaign.status === 'interrupted' ? 'interrupted' : 'completed');
  campaign.finishedAt = new Date().toISOString(); saveStore();
  activeCampaign = null; pauseRequested = false; stopRequested = false;
}
app.post('/api/campaigns', (req, res) => {
  const { name, text, contactIds, delaySeconds, consentConfirmed } = req.body || {};
  if (waState !== 'ready') return res.status(409).json({ error: 'Connect WhatsApp before starting a campaign.' });
  if (activeCampaign) return res.status(409).json({ error: 'Another campaign is already running.' });
  if (!String(text || '').trim()) return res.status(400).json({ error: 'Message text is required.' });
  if (!Array.isArray(contactIds) || contactIds.length === 0) return res.status(400).json({ error: 'Select at least one contact.' });
  if (consentConfirmed !== true) return res.status(400).json({ error: 'Confirm that all selected recipients have agreed to receive these messages.' });
  const selectedIds = new Set(contactIds);
  const chosen = store.contacts.filter(c => c.optedIn === true && selectedIds.has(c.id));
  if (!chosen.length) return res.status(400).json({ error: 'No selected contacts with recorded opt-in were found.' });
  const campaign = { id: id(), name: String(name || 'Untitled campaign').trim().slice(0, 100), text: String(text).slice(0, 4000), contactIds: chosen.map(c => c.id), delayMs: Math.max(5000, Math.min(60000, Number(delaySeconds || 15) * 1000)), status: 'queued', total: chosen.length, sent: 0, failed: 0, createdAt: new Date().toISOString() };
  if (memoryOnly) {
    store.campaigns = [];
    store.messages = [];
  }
  store.campaigns.push(campaign); saveStore();
  runCampaign(campaign).catch(err => { campaign.status = 'error'; campaign.error = err.message; saveStore(); activeCampaign = null; });
  res.status(202).json({ id: campaign.id, status: 'queued', total: campaign.total });
});
app.post('/api/campaigns/pause', (_req, res) => { if (!activeCampaign) return res.status(409).json({ error: 'No campaign is running.' }); pauseRequested = true; res.json({ ok: true }); });
app.post('/api/campaigns/resume', (_req, res) => { if (!activeCampaign) return res.status(409).json({ error: 'No campaign is running.' }); pauseRequested = false; res.json({ ok: true }); });
app.post('/api/campaigns/stop', (_req, res) => { if (!activeCampaign) return res.status(409).json({ error: 'No campaign is running.' }); stopRequested = true; pauseRequested = false; res.json({ ok: true }); });
app.get('/api/campaigns/:id/results.csv', (req, res) => {
  const campaign = store.campaigns.find(entry => entry.id === req.params.id);
  if (!campaign) return res.status(404).json({ error: 'Campaign results are no longer available.' });
  const csvField = value => {
    const text = String(value ?? '');
    const safeText = /^\s*[=+\-@\t\r]/.test(text) ? "'" + text : text;
    return '"' + safeText.replaceAll('"', '""') + '"';
  };
  const rows = store.messages.filter(message => message.campaignId === campaign.id);
  const csv = ['phone,name,status,sent_at', ...rows.map(message =>
    [message.phone, message.name, message.status, message.sentAt].map(csvField).join(',')
  )].join('\r\n');
  res.attachment(`campaign-${campaign.id}.csv`).type('text/csv').send(csv);
});
app.get('/api/export', (_req, res) => { res.setHeader('Content-Disposition', 'attachment; filename="e-postman-backup.json"'); res.json(store); });
app.use((_req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
app.listen(PORT, HOST, () => console.log(`E-postman running on ${HOST}:${PORT}`));
async function shutdown() {
  try { await client.destroy(); } finally { process.exit(0); }
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
