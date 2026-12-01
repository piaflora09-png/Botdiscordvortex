import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import path from 'path';
import zlib from 'zlib';
import dotenv from 'dotenv';
import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelSelectMenuBuilder,
  ChannelType,
  Client,
  ContainerBuilder,
  GatewayIntentBits,
  MediaGalleryBuilder,
  MediaGalleryItemBuilder,
  MessageFlags,
  ModalBuilder,
  PermissionFlagsBits,
  REST,
  Routes,
  SectionBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
  SlashCommandBuilder,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder,
  TextDisplayBuilder,
  TextInputBuilder,
  TextInputStyle,
  ThumbnailBuilder,
} from 'discord.js';

dotenv.config();

// ============================================================================
// CONFIGURATION (Environment + Remote Website Sync + $setup-stock Overrides)
// ============================================================================
const BOT_TOKEN = sanitizeSecret(process.env.DISCORD_BOT_TOKEN || '');
const GUILD_ID = (process.env.GUILD_ID || '').trim();
const TICKET_CATEGORY_ID = (process.env.TICKET_CATEGORY_ID || '').trim();
const ORDER_NOTIFICATION_CHANNEL_ID = (process.env.ORDER_NOTIFICATION_CHANNEL_ID || '').trim();
const STAFF_ROLE_ID = (process.env.STAFF_ROLE_ID || '').trim();
const SUPPORT_CHANNEL_ID = (process.env.SUPPORT_CHANNEL_ID || '').trim();
const STOCK_ADDED_CHANNEL_ID = (process.env.STOCK_ADDED_CHANNEL_ID || '').trim();
const SOLD_LOG_CHANNEL_ID = (process.env.SOLD_LOG_CHANNEL_ID || '').trim();
const TRANSCRIPT_CHANNEL_ID = (process.env.TRANSCRIPT_CHANNEL_ID || '').trim();
const VOUCH_CHANNEL_ID = (process.env.VOUCH_CHANNEL_ID || '').trim();
const PROMO_DROP_CHANNEL_ID = (process.env.PROMO_DROP_CHANNEL_ID || '').trim();
const VIP_ROLE_ID = (process.env.VIP_ROLE_ID || '').trim();
const BIG_SPENDER_ROLE_ID = (process.env.BIG_SPENDER_ROLE_ID || '').trim();
const BIG_SPENDER_MIN_CENTS = Number(process.env.BIG_SPENDER_MIN_CENTS || 5000);
const IDLE_TICKET_REMINDER_HOURS = Number(process.env.IDLE_TICKET_REMINDER_HOURS ?? 12);
const AUTO_TX_ENABLED = String(process.env.AUTO_TX_ENABLED ?? 'true').toLowerCase() !== 'false';
const AUTO_TX_MIN_MINUTES = Math.max(1, Math.min(9, Math.round(Number(process.env.AUTO_TX_MIN_MINUTES || 2))));
const AUTO_TX_MAX_MINUTES = Math.max(
  AUTO_TX_MIN_MINUTES,
  Math.min(9, Math.round(Number(process.env.AUTO_TX_MAX_MINUTES || 8)))
);
const AUTO_TX_CHANNEL_ID = (process.env.AUTO_TX_CHANNEL_ID || '').trim();
const WEBSITE_URL = (process.env.WEBSITE_URL || '').trim().replace(/\/$/, '');
const VORTEX_BRIDGE_SECRET = (process.env.VORTEX_BRIDGE_SECRET || '').trim();
const SYNC_INTERVAL_MS = Math.max(2500, Number(process.env.SYNC_INTERVAL_MS || 4000));
const COMMAND_PREFIX = (process.env.COMMAND_PREFIX || '$').trim() || '$';

if (!BOT_TOKEN) {
  console.error('[VortexBot] Missing DISCORD_BOT_TOKEN in .env');
  process.exit(1);
}

// ============================================================================
// LOCAL STATE + WEBSITE BRIDGE SYNC
// ============================================================================
const DATA_DIR = path.resolve(process.cwd(), 'data');
const LOCAL_STATE_PATH = path.join(DATA_DIR, 'bot-state.json');

const state = {
  categories: [],
  products: [],
  orders: {},
  dispatchedOrderNumbers: new Set(),
  dispatchedReceipts: new Set(),
  dynamicConfig: {},
  remoteConfig: {},
  userProfiles: [],
  vouches: [],
  giveaways: [],
  flashSales: [],
  ticketActivity: {},
  blacklistedDiscordIds: new Set(),
  cryptoExchangeConfig: null,
  cryptoExchanges: {},
  cryptoPrices: {},
};
const pendingExchangeQuotes = new Map();

const ENV_DEFAULTS = {
  ticketCategoryId: TICKET_CATEGORY_ID,
  orderNotificationChannelId: ORDER_NOTIFICATION_CHANNEL_ID,
  staffRoleId: STAFF_ROLE_ID,
  supportChannelId: SUPPORT_CHANNEL_ID,
  stockAddedChannelId: STOCK_ADDED_CHANNEL_ID,
  soldLogChannelId: SOLD_LOG_CHANNEL_ID,
  transcriptChannelId: TRANSCRIPT_CHANNEL_ID,
  vouchChannelId: VOUCH_CHANNEL_ID,
  promoDropChannelId: PROMO_DROP_CHANNEL_ID,
  vipRoleId: VIP_ROLE_ID,
  bigSpenderRoleId: BIG_SPENDER_ROLE_ID,
  autoTxChannelId: AUTO_TX_CHANNEL_ID,
};

function getCfg(key) {
  return String(
    state.dynamicConfig?.[key] ||
      state.remoteConfig?.[key] ||
      ENV_DEFAULTS[key] ||
      ''
  ).trim();
}

function getCfgNum(key, fallback) {
  const raw = state.remoteConfig?.[key];
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  return fallback;
}

function loadLocalState() {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    if (!fs.existsSync(LOCAL_STATE_PATH)) return;
    const raw = JSON.parse(fs.readFileSync(LOCAL_STATE_PATH, 'utf8'));
    if (Array.isArray(raw.categories)) state.categories = raw.categories;
    if (Array.isArray(raw.products)) state.products = raw.products;
    if (raw.orders && typeof raw.orders === 'object') state.orders = raw.orders;
    if (Array.isArray(raw.dispatched)) {
      raw.dispatched.forEach((n) => state.dispatchedOrderNumbers.add(n));
    }
    if (Array.isArray(raw.dispatchedReceipts)) {
      raw.dispatchedReceipts.forEach((n) => state.dispatchedReceipts.add(n));
    }
    if (raw.dynamicConfig && typeof raw.dynamicConfig === 'object') {
      state.dynamicConfig = raw.dynamicConfig;
    }
    if (raw.remoteConfig && typeof raw.remoteConfig === 'object') {
      state.remoteConfig = raw.remoteConfig;
    }
    if (Array.isArray(raw.giveaways)) state.giveaways = raw.giveaways;
    if (Array.isArray(raw.flashSales)) state.flashSales = raw.flashSales;
    if (Array.isArray(raw.vouches)) state.vouches = raw.vouches;
    if (raw.ticketActivity && typeof raw.ticketActivity === 'object') {
      state.ticketActivity = raw.ticketActivity;
    }
    if (raw.cryptoExchangeConfig && typeof raw.cryptoExchangeConfig === 'object') {
      state.cryptoExchangeConfig = raw.cryptoExchangeConfig;
    }
    if (raw.cryptoExchanges && typeof raw.cryptoExchanges === 'object') {
      state.cryptoExchanges = raw.cryptoExchanges;
    }
  } catch (err) {
    console.warn('[VortexBot] Could not read local state:', err.message);
  }
}

function saveLocalState() {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(
      LOCAL_STATE_PATH,
      JSON.stringify(
        {
          categories: state.categories,
          products: state.products,
          orders: state.orders,
          dispatched: Array.from(state.dispatchedOrderNumbers),
          dispatchedReceipts: Array.from(state.dispatchedReceipts),
          dynamicConfig: state.dynamicConfig,
          remoteConfig: state.remoteConfig,
          giveaways: state.giveaways,
          flashSales: state.flashSales,
          vouches: state.vouches.slice(0, 100),
          ticketActivity: state.ticketActivity,
          cryptoExchangeConfig: state.cryptoExchangeConfig,
          cryptoExchanges: state.cryptoExchanges,
        },
        null,
        2
      )
    );
  } catch (err) {
    console.warn('[VortexBot] Could not save local state:', err.message);
  }
}

loadLocalState();

function sanitizeSecret(raw) {
  return String(raw || '')
    .trim()
    .replace(/^["']|["']$/g, '')
    .replace(/^Bot\s+/i, '')
    .replace(/[\s\u200B-\u200D\uFEFF]/g, '');
}

function formatCents(cents) {
  return `$${(Number(cents || 0) / 100).toFixed(2)}`;
}

function formatDurationCompact(startIso, endIso) {
  if (!startIso || !endIso) return 'Instant';
  const start = new Date(startIso).getTime();
  const end = new Date(endIso).getTime();
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return 'Instant';
  const totalSec = Math.max(1, Math.round((end - start) / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
}

function computeReceiptVerificationCode(orderNumber, createdAt) {
  const seed = `${orderNumber}|${createdAt || ''}|VORTEX`;
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `VX-${(hash >>> 0).toString(36).toUpperCase().padStart(6, '0')}`;
}

function getDiscordAccountAgeDays(discordId) {
  const clean = String(discordId || '').trim();
  if (!/^\d{15,22}$/.test(clean)) return null;
  try {
    const discordEpochMs = 1420070400000n;
    const createdMs = Number((BigInt(clean) >> 22n) + discordEpochMs);
    if (!Number.isFinite(createdMs) || createdMs <= 0) return null;
    return Math.max(0, Math.floor((Date.now() - createdMs) / 86_400_000));
  } catch {
    return null;
  }
}

// ============================================================================
// PURE-NODE REALISTIC PNG RECEIPT GENERATOR (ZERO NATIVE DEPENDENCIES)
// ============================================================================
const RECEIPT_VECTOR_GLYPHS = {
  ' ': { w: 0.42, strokes: [] },
  A: { w: 0.72, strokes: [[[0.06, 1], [0.36, 0], [0.66, 1]], [[0.16, 0.66], [0.56, 0.66]]] },
  B: {
    w: 0.68,
    strokes: [
      [[0.1, 1], [0.1, 0], [0.46, 0], [0.58, 0.1], [0.58, 0.36], [0.44, 0.48], [0.1, 0.48]],
      [[0.44, 0.48], [0.62, 0.6], [0.62, 0.88], [0.48, 1], [0.1, 1]],
    ],
  },
  C: {
    w: 0.68,
    strokes: [[[0.6, 0.16], [0.46, 0], [0.24, 0], [0.1, 0.18], [0.1, 0.82], [0.24, 1], [0.48, 1], [0.6, 0.84]]],
  },
  D: {
    w: 0.7,
    strokes: [[[0.1, 1], [0.1, 0], [0.44, 0], [0.6, 0.18], [0.6, 0.82], [0.44, 1], [0.1, 1]]],
  },
  E: {
    w: 0.64,
    strokes: [
      [[0.56, 0], [0.1, 0], [0.1, 1], [0.58, 1]],
      [[0.1, 0.48], [0.46, 0.48]],
    ],
  },
  F: {
    w: 0.6,
    strokes: [
      [[0.54, 0], [0.1, 0], [0.1, 1]],
      [[0.1, 0.48], [0.44, 0.48]],
    ],
  },
  G: {
    w: 0.72,
    strokes: [
      [[0.6, 0.16], [0.46, 0], [0.24, 0], [0.1, 0.18], [0.1, 0.82], [0.24, 1], [0.5, 1], [0.62, 0.84], [0.62, 0.54], [0.38, 0.54]],
    ],
  },
  H: { w: 0.7, strokes: [[[0.1, 0], [0.1, 1]], [[0.6, 0], [0.6, 1]], [[0.1, 0.48], [0.6, 0.48]]] },
  I: { w: 0.36, strokes: [[[0.18, 0], [0.18, 1]], [[0.06, 0], [0.3, 0]], [[0.06, 1], [0.3, 1]]] },
  J: { w: 0.56, strokes: [[[0.46, 0], [0.46, 0.82], [0.34, 1], [0.16, 1], [0.06, 0.84]]] },
  K: { w: 0.68, strokes: [[[0.1, 0], [0.1, 1]], [[0.58, 0], [0.12, 0.52], [0.6, 1]]] },
  L: { w: 0.58, strokes: [[[0.1, 0], [0.1, 1], [0.54, 1]]] },
  M: { w: 0.82, strokes: [[[0.1, 1], [0.1, 0], [0.41, 0.62], [0.72, 0], [0.72, 1]]] },
  N: { w: 0.72, strokes: [[[0.1, 1], [0.1, 0], [0.62, 1], [0.62, 0]]] },
  O: {
    w: 0.74,
    strokes: [
      [[0.26, 0], [0.48, 0], [0.64, 0.18], [0.64, 0.82], [0.48, 1], [0.26, 1], [0.1, 0.82], [0.1, 0.18], [0.26, 0]],
    ],
  },
  P: { w: 0.66, strokes: [[[0.1, 1], [0.1, 0], [0.46, 0], [0.58, 0.12], [0.58, 0.42], [0.46, 0.54], [0.1, 0.54]]] },
  Q: {
    w: 0.74,
    strokes: [
      [[0.26, 0], [0.48, 0], [0.64, 0.18], [0.64, 0.82], [0.48, 1], [0.26, 1], [0.1, 0.82], [0.1, 0.18], [0.26, 0]],
      [[0.44, 0.74], [0.66, 1.04]],
    ],
  },
  R: {
    w: 0.68,
    strokes: [
      [[0.1, 1], [0.1, 0], [0.46, 0], [0.58, 0.12], [0.58, 0.4], [0.46, 0.52], [0.1, 0.52]],
      [[0.38, 0.52], [0.6, 1]],
    ],
  },
  S: {
    w: 0.66,
    strokes: [
      [[0.56, 0.14], [0.44, 0], [0.22, 0], [0.1, 0.14], [0.1, 0.34], [0.24, 0.46], [0.46, 0.52], [0.58, 0.66], [0.58, 0.86], [0.44, 1], [0.2, 1], [0.08, 0.86]],
    ],
  },
  T: { w: 0.66, strokes: [[[0.04, 0], [0.62, 0]], [[0.33, 0], [0.33, 1]]] },
  U: { w: 0.7, strokes: [[[0.1, 0], [0.1, 0.82], [0.24, 1], [0.46, 1], [0.6, 0.82], [0.6, 0]]] },
  V: { w: 0.7, strokes: [[[0.06, 0], [0.35, 1], [0.64, 0]]] },
  W: { w: 0.88, strokes: [[[0.06, 0], [0.24, 1], [0.44, 0.32], [0.64, 1], [0.82, 0]]] },
  X: { w: 0.68, strokes: [[[0.08, 0], [0.6, 1]], [[0.6, 0], [0.08, 1]]] },
  Y: { w: 0.66, strokes: [[[0.08, 0], [0.33, 0.52], [0.58, 0]], [[0.33, 0.52], [0.33, 1]]] },
  Z: { w: 0.66, strokes: [[[0.08, 0], [0.58, 0], [0.08, 1], [0.58, 1]]] },

  a: {
    w: 0.58,
    strokes: [
      [[0.12, 0.4], [0.24, 0.32], [0.4, 0.32], [0.48, 0.44], [0.48, 1]],
      [[0.48, 0.62], [0.2, 0.62], [0.08, 0.72], [0.08, 0.9], [0.2, 1], [0.38, 1], [0.48, 0.88]],
    ],
  },
  b: {
    w: 0.6,
    strokes: [
      [[0.1, 0], [0.1, 1]],
      [[0.1, 0.46], [0.24, 0.32], [0.4, 0.32], [0.52, 0.48], [0.52, 0.84], [0.4, 1], [0.22, 1], [0.1, 0.88]],
    ],
  },
  c: {
    w: 0.54,
    strokes: [[[0.46, 0.44], [0.34, 0.32], [0.18, 0.32], [0.08, 0.48], [0.08, 0.84], [0.18, 1], [0.36, 1], [0.46, 0.88]]],
  },
  d: {
    w: 0.6,
    strokes: [
      [[0.5, 0], [0.5, 1]],
      [[0.5, 0.46], [0.36, 0.32], [0.2, 0.32], [0.08, 0.48], [0.08, 0.84], [0.2, 1], [0.38, 1], [0.5, 0.88]],
    ],
  },
  e: {
    w: 0.58,
    strokes: [
      [[0.1, 0.66], [0.5, 0.66], [0.5, 0.46], [0.38, 0.32], [0.2, 0.32], [0.08, 0.48], [0.08, 0.84], [0.2, 1], [0.44, 1]],
    ],
  },
  f: { w: 0.42, strokes: [[[0.38, 0.04], [0.24, 0], [0.16, 0.14], [0.16, 1]], [[0.06, 0.38], [0.34, 0.38]]] },
  g: {
    w: 0.6,
    strokes: [
      [[0.5, 0.32], [0.5, 1.06], [0.38, 1.2], [0.16, 1.2]],
      [[0.5, 0.46], [0.36, 0.32], [0.2, 0.32], [0.08, 0.48], [0.08, 0.84], [0.2, 1], [0.38, 1], [0.5, 0.88]],
    ],
  },
  h: { w: 0.6, strokes: [[[0.1, 0], [0.1, 1]], [[0.1, 0.48], [0.24, 0.32], [0.4, 0.32], [0.5, 0.46], [0.5, 1]]] },
  i: { w: 0.28, strokes: [[[0.14, 0.34], [0.14, 1]]], dots: [[0.14, 0.1, 0.055]] },
  j: { w: 0.34, strokes: [[[0.22, 0.34], [0.22, 1.06], [0.12, 1.2], [0.04, 1.18]]], dots: [[0.22, 0.1, 0.055]] },
  k: { w: 0.54, strokes: [[[0.1, 0], [0.1, 1]], [[0.46, 0.34], [0.12, 0.7], [0.48, 1]]] },
  l: { w: 0.28, strokes: [[[0.14, 0], [0.14, 0.92], [0.22, 1]]] },
  m: {
    w: 0.84,
    strokes: [
      [[0.1, 0.32], [0.1, 1]],
      [[0.1, 0.46], [0.22, 0.32], [0.36, 0.32], [0.42, 0.46], [0.42, 1]],
      [[0.42, 0.46], [0.54, 0.32], [0.68, 0.32], [0.74, 0.46], [0.74, 1]],
    ],
  },
  n: { w: 0.6, strokes: [[[0.1, 0.32], [0.1, 1]], [[0.1, 0.48], [0.24, 0.32], [0.4, 0.32], [0.5, 0.46], [0.5, 1]]] },
  o: {
    w: 0.6,
    strokes: [
      [[0.22, 0.32], [0.38, 0.32], [0.5, 0.46], [0.5, 0.86], [0.38, 1], [0.22, 1], [0.1, 0.86], [0.1, 0.46], [0.22, 0.32]],
    ],
  },
  p: {
    w: 0.6,
    strokes: [
      [[0.1, 0.32], [0.1, 1.2]],
      [[0.1, 0.46], [0.24, 0.32], [0.4, 0.32], [0.52, 0.48], [0.52, 0.84], [0.4, 1], [0.22, 1], [0.1, 0.88]],
    ],
  },
  q: {
    w: 0.6,
    strokes: [
      [[0.5, 0.32], [0.5, 1.2]],
      [[0.5, 0.46], [0.36, 0.32], [0.2, 0.32], [0.08, 0.48], [0.08, 0.84], [0.2, 1], [0.38, 1], [0.5, 0.88]],
    ],
  },
  r: { w: 0.42, strokes: [[[0.1, 0.32], [0.1, 1]], [[0.1, 0.5], [0.22, 0.34], [0.36, 0.34]]] },
  s: {
    w: 0.52,
    strokes: [
      [[0.44, 0.42], [0.34, 0.32], [0.18, 0.32], [0.08, 0.42], [0.08, 0.56], [0.2, 0.64], [0.36, 0.68], [0.46, 0.78], [0.46, 0.9], [0.34, 1], [0.16, 1], [0.06, 0.9]],
    ],
  },
  t: { w: 0.4, strokes: [[[0.18, 0.08], [0.18, 0.9], [0.28, 1], [0.36, 0.98]], [[0.06, 0.34], [0.34, 0.34]]] },
  u: { w: 0.6, strokes: [[[0.1, 0.32], [0.1, 0.86], [0.22, 1], [0.38, 1], [0.5, 0.84]], [[0.5, 0.32], [0.5, 1]]] },
  v: { w: 0.56, strokes: [[[0.06, 0.32], [0.28, 1], [0.5, 0.32]]] },
  w: { w: 0.78, strokes: [[[0.06, 0.32], [0.22, 1], [0.39, 0.48], [0.56, 1], [0.72, 0.32]]] },
  x: { w: 0.54, strokes: [[[0.08, 0.32], [0.46, 1]], [[0.46, 0.32], [0.08, 1]]] },
  y: { w: 0.56, strokes: [[[0.08, 0.32], [0.28, 0.94]], [[0.48, 0.32], [0.22, 1.18], [0.1, 1.2]]] },
  z: { w: 0.52, strokes: [[[0.08, 0.32], [0.44, 0.32], [0.08, 1], [0.44, 1]]] },

  '0': {
    w: 0.64,
    strokes: [
      [[0.22, 0], [0.42, 0], [0.56, 0.16], [0.56, 0.84], [0.42, 1], [0.22, 1], [0.08, 0.84], [0.08, 0.16], [0.22, 0]],
      [[0.16, 0.82], [0.48, 0.18]],
    ],
  },
  '1': { w: 0.5, strokes: [[[0.12, 0.2], [0.28, 0], [0.28, 1]], [[0.1, 1], [0.44, 1]]] },
  '2': {
    w: 0.62,
    strokes: [[[0.08, 0.2], [0.2, 0], [0.42, 0], [0.54, 0.16], [0.54, 0.38], [0.08, 1], [0.56, 1]]],
  },
  '3': {
    w: 0.62,
    strokes: [
      [[0.08, 0.14], [0.22, 0], [0.42, 0], [0.54, 0.14], [0.54, 0.36], [0.4, 0.48], [0.24, 0.48]],
      [[0.4, 0.48], [0.56, 0.62], [0.56, 0.86], [0.42, 1], [0.2, 1], [0.08, 0.86]],
    ],
  },
  '4': { w: 0.64, strokes: [[[0.44, 1], [0.44, 0], [0.06, 0.68], [0.58, 0.68]]] },
  '5': {
    w: 0.62,
    strokes: [[[0.52, 0], [0.12, 0], [0.1, 0.44], [0.4, 0.44], [0.54, 0.58], [0.54, 0.86], [0.4, 1], [0.18, 1], [0.08, 0.88]]],
  },
  '6': {
    w: 0.64,
    strokes: [
      [[0.5, 0.12], [0.38, 0], [0.22, 0], [0.1, 0.18], [0.1, 0.84], [0.22, 1], [0.42, 1], [0.54, 0.84], [0.54, 0.58], [0.42, 0.46], [0.22, 0.46], [0.1, 0.6]],
    ],
  },
  '7': { w: 0.6, strokes: [[[0.08, 0], [0.54, 0], [0.22, 1]]] },
  '8': {
    w: 0.64,
    strokes: [
      [[0.22, 0.48], [0.1, 0.36], [0.1, 0.14], [0.22, 0], [0.42, 0], [0.54, 0.14], [0.54, 0.36], [0.42, 0.48], [0.22, 0.48]],
      [[0.22, 0.48], [0.08, 0.62], [0.08, 0.86], [0.22, 1], [0.42, 1], [0.56, 0.86], [0.56, 0.62], [0.42, 0.48]],
    ],
  },
  '9': {
    w: 0.64,
    strokes: [
      [[0.14, 0.88], [0.26, 1], [0.42, 1], [0.54, 0.82], [0.54, 0.16], [0.42, 0], [0.22, 0], [0.1, 0.16], [0.1, 0.42], [0.22, 0.54], [0.42, 0.54], [0.54, 0.4]],
    ],
  },
  '#': {
    w: 0.66,
    strokes: [
      [[0.24, 0.08], [0.16, 0.92]],
      [[0.48, 0.08], [0.4, 0.92]],
      [[0.06, 0.36], [0.58, 0.36]],
      [[0.04, 0.66], [0.56, 0.66]],
    ],
  },
  $: {
    w: 0.64,
    strokes: [
      [[0.52, 0.2], [0.4, 0.08], [0.22, 0.08], [0.1, 0.2], [0.1, 0.38], [0.22, 0.48], [0.42, 0.54], [0.54, 0.66], [0.54, 0.82], [0.42, 0.92], [0.2, 0.92], [0.08, 0.8]],
      [[0.32, -0.04], [0.32, 1.04]],
    ],
  },
  '.': { w: 0.26, strokes: [], dots: [[0.13, 0.94, 0.06]] },
  ',': { w: 0.28, strokes: [[[0.14, 0.92], [0.08, 1.1]]], dots: [[0.14, 0.9, 0.055]] },
  ':': { w: 0.28, strokes: [], dots: [[0.14, 0.4, 0.058], [0.14, 0.9, 0.058]] },
  '-': { w: 0.44, strokes: [[[0.08, 0.54], [0.36, 0.54]]] },
  _: { w: 0.54, strokes: [[[0.04, 1.02], [0.5, 1.02]]] },
  '/': { w: 0.48, strokes: [[[0.42, -0.02], [0.06, 1.04]]] },
  '(': { w: 0.36, strokes: [[[0.28, -0.02], [0.14, 0.26], [0.14, 0.78], [0.28, 1.06]]] },
  ')': { w: 0.36, strokes: [[[0.08, -0.02], [0.22, 0.26], [0.22, 0.78], [0.08, 1.06]]] },
  '+': { w: 0.54, strokes: [[[0.27, 0.24], [0.27, 0.8]], [[0.06, 0.52], [0.48, 0.52]]] },
  '|': { w: 0.26, strokes: [[[0.13, -0.04], [0.13, 1.08]]] },
  '@': {
    w: 0.78,
    strokes: [
      [[0.52, 0.72], [0.42, 0.8], [0.28, 0.8], [0.2, 0.68], [0.2, 0.42], [0.32, 0.3], [0.48, 0.3], [0.56, 0.44], [0.52, 0.74], [0.64, 0.78], [0.7, 0.58], [0.68, 0.2], [0.52, 0.06], [0.24, 0.06], [0.08, 0.24], [0.08, 0.78], [0.24, 0.98], [0.56, 0.98]],
    ],
  },
  '!': { w: 0.28, strokes: [[[0.14, 0], [0.14, 0.72]]], dots: [[0.14, 0.94, 0.06]] },
  '×': { w: 0.54, strokes: [[[0.1, 0.36], [0.44, 0.84]], [[0.44, 0.36], [0.1, 0.84]]] },
  '·': { w: 0.32, strokes: [], dots: [[0.16, 0.54, 0.065]] },
  '%': {
    w: 0.74,
    strokes: [[[0.62, 0.04], [0.12, 0.98]]],
    dots: [[0.2, 0.22, 0.11], [0.54, 0.8, 0.11]],
  },
  '&': {
    w: 0.68,
    strokes: [
      [[0.58, 0.98], [0.12, 0.36], [0.12, 0.14], [0.26, 0.02], [0.4, 0.14], [0.4, 0.32], [0.1, 0.64], [0.1, 0.86], [0.26, 1], [0.46, 0.94], [0.58, 0.66]],
    ],
  },
  '*': {
    w: 0.5,
    strokes: [
      [[0.25, 0.12], [0.25, 0.56]],
      [[0.07, 0.24], [0.43, 0.44]],
      [[0.43, 0.24], [0.07, 0.44]],
    ],
  },
  '?': {
    w: 0.56,
    strokes: [[[0.1, 0.2], [0.22, 0], [0.42, 0], [0.5, 0.16], [0.46, 0.36], [0.28, 0.52], [0.28, 0.72]]],
    dots: [[0.28, 0.94, 0.06]],
  },
};

const RECEIPT_CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function pngCrc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = RECEIPT_CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(pngCrc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodeRgbaPng(width, height, rgba) {
  const stride = width * 4;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y += 1) {
    const rowOff = y * (stride + 1);
    raw[rowOff] = 0;
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), rowOff + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const compressed = zlib.deflateSync(raw, { level: 6 });
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function hexToRgbTuple(hex) {
  const clean = hex.replace('#', '');
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

function computeReceiptTxnId(order) {
  const cleanNum = String(order.orderNumber || 'VS0000').replace(/[^A-Z0-9]/gi, '').toUpperCase() || 'VS0000';
  const seed = `${order.id || ''}|${order.orderNumber}|${order.createdAt || ''}|${order.discordId || ''}|${order.totalCents || 0}`;
  let h1 = 2166136261;
  let h2 = 374761393;
  for (let i = 0; i < seed.length; i += 1) {
    const ch = seed.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 16777619);
    h2 ^= ch + i;
    h2 = Math.imul(h2, 668265263);
  }
  const suffix = `${(h1 >>> 0).toString(36)}${(h2 >>> 0).toString(36)}`.toUpperCase().slice(0, 8);
  return `TXN-${cleanNum}-${suffix}`;
}

function generateReceiptQrBits(seed, size = 21) {
  const grid = Array.from({ length: size }, () => Array(size).fill(false));
  const placeFinder = (r0, c0) => {
    for (let r = 0; r < 7; r += 1) {
      for (let c = 0; c < 7; c += 1) {
        const border = r === 0 || r === 6 || c === 0 || c === 6;
        const core = r >= 2 && r <= 4 && c >= 2 && c <= 4;
        grid[r0 + r][c0 + c] = border || core;
      }
    }
  };
  placeFinder(0, 0);
  placeFinder(0, size - 7);
  placeFinder(size - 7, 0);
  for (let i = 8; i < size - 8; i += 1) {
    grid[6][i] = i % 2 === 0;
    grid[i][6] = i % 2 === 0;
  }
  let hash = 2166136261;
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if ((r < 8 && c < 8) || (r < 8 && c >= size - 8) || (r >= size - 8 && c < 8) || r === 6 || c === 6) {
        continue;
      }
      const ch = seed.charCodeAt((r * size + c) % Math.max(1, seed.length));
      hash ^= (ch + r * 31 + c * 17) & 0xff;
      hash = Math.imul(hash, 16777619);
      grid[r][c] = ((hash >>> 16) & 1) === 1;
    }
  }
  return grid;
}

function generateReceiptBarcodeWidths(seed) {
  const widths = [2, 1, 1, 2, 3, 1];
  let hash = 2166136261;
  for (let i = 0; i < 42; i += 1) {
    const ch = seed.charCodeAt(i % Math.max(1, seed.length));
    hash ^= (ch + i * 29) & 0xff;
    hash = Math.imul(hash, 16777619);
    widths.push(((hash >>> (i % 13)) & 3) + 1);
  }
  widths.push(2, 3, 1, 1, 2, 1, 2);
  return widths;
}

function renderCompletionReceiptPngBuffer({ order, appliedSales = [], actorName = 'Staff' }) {
  const items = (order.items || []).slice(0, 8);
  const completedAt = order.completedAt || order.updatedAt || new Date().toISOString();
  const duration = formatDurationCompact(order.createdAt, completedAt);
  const seal = computeReceiptVerificationCode(order.orderNumber, order.createdAt);
  const txnId = computeReceiptTxnId(order);

  const width = 920;
  const paperX = 76;
  const paperW = width - paperX * 2;
  const toothW = 16;
  const toothH = 8;
  const paperTop = 50;
  const itemRowH = 62;
  const hasNote = Boolean(order.buyerNote && String(order.buyerNote).trim());
  const paperH = 566 + Math.max(1, items.length) * itemRowH + (hasNote ? 56 : 0);
  const height = paperTop + paperH + 54;

  const rgba = new Uint8Array(width * height * 4);

  const blendPixel = (px, py, r, g, b, alpha01) => {
    if (px < 0 || px >= width || py < 0 || py >= height || alpha01 <= 0.002) return;
    const idx = (py * width + px) * 4;
    const a = Math.min(1, alpha01);
    const inv = 1 - a;
    rgba[idx] = Math.round(rgba[idx] * inv + r * a);
    rgba[idx + 1] = Math.round(rgba[idx + 1] * inv + g * a);
    rgba[idx + 2] = Math.round(rgba[idx + 2] * inv + b * a);
    rgba[idx + 3] = 255;
  };

  const fillRect = (x, y, w, h, hex, alpha01 = 1) => {
    const [r, g, b] = hexToRgbTuple(hex);
    const x0 = Math.max(0, Math.floor(x));
    const y0 = Math.max(0, Math.floor(y));
    const x1 = Math.min(width, Math.ceil(x + w));
    const y1 = Math.min(height, Math.ceil(y + h));
    for (let py = y0; py < y1; py += 1) {
      for (let px = x0; px < x1; px += 1) {
        blendPixel(px, py, r, g, b, alpha01);
      }
    }
  };

  const drawAaLine = (x1, y1, x2, y2, thickness, r, g, b, alpha01 = 1) => {
    const rad = thickness * 0.5;
    const pad = rad + 1.2;
    const minX = Math.max(0, Math.floor(Math.min(x1, x2) - pad));
    const maxX = Math.min(width - 1, Math.ceil(Math.max(x1, x2) + pad));
    const minY = Math.max(0, Math.floor(Math.min(y1, y2) - pad));
    const maxY = Math.min(height - 1, Math.ceil(Math.max(y1, y2) + pad));
    const dx = x2 - x1;
    const dy = y2 - y1;
    const lenSq = dx * dx + dy * dy;

    for (let py = minY; py <= maxY; py += 1) {
      for (let px = minX; px <= maxX; px += 1) {
        let t = 0;
        if (lenSq > 0.0001) {
          t = ((px - x1) * dx + (py - y1) * dy) / lenSq;
          if (t < 0) t = 0;
          else if (t > 1) t = 1;
        }
        const cx = x1 + t * dx;
        const cy = y1 + t * dy;
        const dist = Math.hypot(px - cx, py - cy);
        const cov = Math.max(0, Math.min(1, rad + 0.65 - dist));
        if (cov > 0.01) {
          blendPixel(px, py, r, g, b, cov * alpha01);
        }
      }
    }
  };

  const drawAaDisc = (cx, cy, rad, r, g, b, alpha01 = 1) => {
    const pad = rad + 1.2;
    const minX = Math.max(0, Math.floor(cx - pad));
    const maxX = Math.min(width - 1, Math.ceil(cx + pad));
    const minY = Math.max(0, Math.floor(cy - pad));
    const maxY = Math.min(height - 1, Math.ceil(cy + pad));
    for (let py = minY; py <= maxY; py += 1) {
      for (let px = minX; px <= maxX; px += 1) {
        const dist = Math.hypot(px - cx, py - cy);
        const cov = Math.max(0, Math.min(1, rad + 0.65 - dist));
        if (cov > 0.01) {
          blendPixel(px, py, r, g, b, cov * alpha01);
        }
      }
    }
  };

  const measureText = (text, size, tracking = 0.08) => {
    const clean = String(text || '').replace(/[^\x20-\x7E×·]/g, '');
    let total = 0;
    for (let i = 0; i < clean.length; i += 1) {
      const g = RECEIPT_VECTOR_GLYPHS[clean[i]] || RECEIPT_VECTOR_GLYPHS[clean[i].toUpperCase()] || RECEIPT_VECTOR_GLYPHS[' '];
      total += (g.w + tracking) * size;
    }
    return Math.max(0, total - tracking * size);
  };

  const drawText = (text, x, y, size, hex, opts = {}) => {
    const clean = String(text || '').replace(/[^\x20-\x7E×·]/g, '');
    const align = opts.align || 'left';
    const bold = opts.bold ?? false;
    const alpha01 = opts.alpha ?? 1;
    const tracking = opts.tracking ?? 0.09;
    const [r, g, b] = hexToRgbTuple(hex);
    const totalW = measureText(clean, size, tracking);
    let cursorX =
      align === 'right' ? x - totalW : align === 'center' ? x - totalW * 0.5 : x;
    const strokeThick = Math.max(1.25, size * (bold ? 0.145 : 0.105));

    for (let i = 0; i < clean.length; i += 1) {
      const glyph =
        RECEIPT_VECTOR_GLYPHS[clean[i]] ||
        RECEIPT_VECTOR_GLYPHS[clean[i].toUpperCase()] ||
        RECEIPT_VECTOR_GLYPHS[' '];
      for (const poly of glyph.strokes) {
        for (let k = 0; k < poly.length - 1; k += 1) {
          const [x1, y1] = poly[k];
          const [x2, y2] = poly[k + 1];
          drawAaLine(
            cursorX + x1 * size,
            y + y1 * size,
            cursorX + x2 * size,
            y + y2 * size,
            strokeThick,
            r,
            g,
            b,
            alpha01
          );
        }
      }
      if (glyph.dots) {
        for (const [dx, dy, dr] of glyph.dots) {
          drawAaDisc(
            cursorX + dx * size,
            y + dy * size,
            Math.max(1, dr * size * (bold ? 1.2 : 1)),
            r,
            g,
            b,
            alpha01
          );
        }
      }
      cursorX += (glyph.w + tracking) * size;
    }
  };

  // Studio desk background
  const cxDesk = width * 0.5;
  const cyDesk = height * 0.42;
  const maxRad = Math.hypot(width * 0.65, height * 0.65);
  for (let py = 0; py < height; py += 1) {
    for (let px = 0; px < width; px += 1) {
      const d = Math.hypot(px - cxDesk, py - cyDesk) / maxRad;
      const glow = Math.max(0, 1 - d * 1.15);
      const grain = (((px * 73856093) ^ (py * 19349663)) & 7) - 3;
      const idx = (py * width + px) * 4;
      rgba[idx] = Math.max(0, Math.min(255, Math.round(11 + glow * 17 + grain * 0.4)));
      rgba[idx + 1] = Math.max(0, Math.min(255, Math.round(13 + glow * 19 + grain * 0.4)));
      rgba[idx + 2] = Math.max(0, Math.min(255, Math.round(19 + glow * 28 + grain * 0.4)));
      rgba[idx + 3] = 255;
    }
  }

  // Ambient drop shadow
  for (const s of [
    { spread: 26, offY: 16, alpha: 0.22 },
    { spread: 14, offY: 9, alpha: 0.26 },
    { spread: 6, offY: 4, alpha: 0.28 },
  ]) {
    const sx0 = Math.max(0, paperX - s.spread);
    const sx1 = Math.min(width, paperX + paperW + s.spread);
    const sy0 = Math.max(0, paperTop - s.spread + s.offY);
    const sy1 = Math.min(height, paperTop + paperH + s.spread + s.offY);
    for (let py = sy0; py < sy1; py += 1) {
      for (let px = sx0; px < sx1; px += 1) {
        const dx = px < paperX ? paperX - px : px > paperX + paperW ? px - (paperX + paperW) : 0;
        const dy =
          py < paperTop + s.offY
            ? paperTop + s.offY - py
            : py > paperTop + paperH + s.offY
              ? py - (paperTop + paperH + s.offY)
              : 0;
        const dist = Math.hypot(dx, dy);
        if (dist <= s.spread) {
          const t = 1 - dist / s.spread;
          blendPixel(px, py, 0, 0, 0, t * t * s.alpha);
        }
      }
    }
  }

  // Serrated ivory thermal/cotton paper sheet with crease & grain
  const creaseY = paperTop + Math.round(paperH * 0.49);
  for (let py = paperTop; py < paperTop + paperH; py += 1) {
    const relY = py - paperTop;
    const vRatio = relY / paperH;
    for (let px = paperX; px < paperX + paperW; px += 1) {
      const localX = (px - paperX) % toothW;
      const toothTri =
        localX < toothW * 0.5
          ? (localX / (toothW * 0.5)) * toothH
          : ((toothW - localX) / (toothW * 0.5)) * toothH;
      if (relY < toothTri || relY > paperH - toothTri) continue;
      const edgeAlpha =
        relY - toothTri < 1
          ? relY - toothTri
          : paperH - toothTri - relY < 1
            ? paperH - toothTri - relY
            : 1;
      const noiseHash = Math.imul((px * 374761393) ^ (py * 668265263), 1274126177);
      const grain = ((noiseHash >>> 24) & 7) - 3.5;
      const foldDelta = py - creaseY;
      let foldShade = 0;
      if (Math.abs(foldDelta) <= 8) {
        foldShade = foldDelta < 0 ? -4 * (1 - Math.abs(foldDelta) / 8) : 3 * (1 - Math.abs(foldDelta) / 8);
      }
      blendPixel(
        px,
        py,
        Math.max(0, Math.min(255, Math.round(251 - vRatio * 4 + grain * 0.65 + foldShade))),
        Math.max(0, Math.min(255, Math.round(248 - vRatio * 4 + grain * 0.65 + foldShade))),
        Math.max(0, Math.min(255, Math.round(241 - vRatio * 6 + grain * 0.65 + foldShade))),
        Math.max(0, Math.min(1, edgeAlpha))
      );
    }
  }

  const innerL = paperX + 46;
  const innerR = paperX + paperW - 46;
  const innerW = innerR - innerL;

  const mastY = paperTop + 26;
  const mastH = 104;
  for (let py = mastY; py < mastY + mastH; py += 1) {
    const yt = (py - mastY) / mastH;
    for (let px = paperX + 24; px < paperX + paperW - 24; px += 1) {
      const xt = (px - (paperX + 24)) / (paperW - 48);
      blendPixel(
        px,
        py,
        Math.min(255, Math.round(15 + xt * 28 + yt * 4)),
        Math.min(255, Math.round(23 + xt * 10 + yt * 52)),
        Math.min(255, Math.round(42 + xt * 34 + yt * 18)),
        1
      );
    }
  }
  fillRect(paperX + 24, mastY + mastH - 4, paperW - 48, 4, '#10B981');

  const emblemX = innerL + 4;
  const emblemY = mastY + 24;
  drawAaLine(emblemX, emblemY, emblemX + 16, emblemY + 38, 4.5, 167, 243, 208, 1);
  drawAaLine(emblemX + 32, emblemY, emblemX + 16, emblemY + 38, 4.5, 110, 231, 183, 1);
  drawAaLine(emblemX + 9, emblemY + 2, emblemX + 16, emblemY + 18, 2.5, 196, 181, 253, 0.9);
  drawAaLine(emblemX + 23, emblemY + 2, emblemX + 16, emblemY + 18, 2.5, 196, 181, 253, 0.9);

  drawText('VORTEXSHOP', innerL + 46, mastY + 22, 26, '#FFFFFF', { bold: true });
  drawText('OFFICIAL VERIFIED TRANSACTION RECEIPT', innerL + 46, mastY + 58, 12, '#A7F3D0', { bold: true });
  drawText(`TERM #VS-01  ·  ${txnId}`, innerL + 46, mastY + 78, 10, '#D4D4D8');

  drawText(order.orderNumber || '#VS-0000', innerR, mastY + 24, 21, '#6EE7B7', { align: 'right', bold: true });
  drawText(`SEAL ${seal}`, innerR, mastY + 56, 12, '#E4E4E7', { align: 'right', bold: true });
  drawText(`${order.status || 'COMPLETED'} · ${order.paymentStatus || 'PAID'}`, innerR, mastY + 78, 10, '#A7F3D0', { align: 'right' });

  const drawDashedRule = (yPos, hex = '#C4BEB0') => {
    for (let x = innerL; x < innerR; x += 14) {
      fillRect(x, yPos, 8, 1.5, hex, 0.9);
    }
  };

  let curY = mastY + mastH + 24;
  fillRect(innerL, curY, innerW, 74, '#FFFFFF', 0.72);
  fillRect(innerL, curY, innerW, 1, '#DED8C8');
  fillRect(innerL, curY + 73, innerW, 1, '#DED8C8');

  const buyerLabel = String(order.customerName || order.discordUsername || 'Verified Buyer').slice(0, 26);
  const discordLabel = String(order.discordUsername || 'Discord Linked').slice(0, 24);
  const staffLabel = String(actorName || 'Vortex Staff').slice(0, 20);

  drawText('CUSTOMER', innerL + 14, curY + 12, 10, '#71717A', { bold: true });
  drawText(buyerLabel, innerL + 14, curY + 28, 13, '#18181B', { bold: true });
  drawText(`Discord: ${discordLabel}`, innerL + 14, curY + 48, 11, '#52525B');

  drawText('FULFILLMENT', innerL + 280, curY + 12, 10, '#71717A', { bold: true });
  drawText(`Turnaround: ${duration}`, innerL + 280, curY + 28, 13, '#047857', { bold: true });
  drawText(`Staff: ${staffLabel}`, innerL + 280, curY + 48, 11, '#52525B');

  drawText('ISSUED DATE', innerR - 14, curY + 12, 10, '#71717A', { align: 'right', bold: true });
  drawText(new Date(completedAt).toUTCString().slice(4, 22), innerR - 14, curY + 28, 12, '#18181B', { align: 'right', bold: true });
  drawText('Currency: USD Ledger', innerR - 14, curY + 48, 11, '#52525B', { align: 'right' });

  curY += 94;
  drawText('ITEM DESCRIPTION', innerL, curY, 11, '#71717A', { bold: true });
  drawText('QTY', innerL + 430, curY, 11, '#71717A', { bold: true });
  drawText('UNIT', innerL + 520, curY, 11, '#71717A', { bold: true });
  drawText('AMOUNT', innerR, curY, 11, '#71717A', { align: 'right', bold: true });
  curY += 18;
  drawDashedRule(curY, '#BEB7A7');
  curY += 16;

  for (const item of items) {
    const matched = findBestCatalogProduct(item.productName, item.productId);
    const sale = appliedSales.find(
      (s) =>
        s.productId === item.productId ||
        String(s.productName || '').toLowerCase() === String(item.productName || '').toLowerCase()
    );
    const stockNote = matched
      ? Number(matched.stock) <= 0
        ? 'SOLD OUT · VERIFIED'
        : `${matched.stock} LEFT IN VAULT`
      : sale
        ? `-${sale.quantity} INVENTORY VERIFIED`
        : `${item.categoryName || 'DIGITAL ITEM'} · VERIFIED`;

    drawText(String(item.productName || 'Item').slice(0, 34), innerL, curY, 14, '#09090B', { bold: true });
    drawText(stockNote.slice(0, 36), innerL, curY + 23, 10, '#059669');
    drawText(`x${item.quantity}`, innerL + 434, curY + 7, 13, '#18181B', { bold: true });
    const unitStr = item.unitPriceCents > 0 ? `$${(item.unitPriceCents / 100).toFixed(2)}` : 'QUOTED';
    drawText(unitStr, innerL + 520, curY + 7, 12, '#52525B');
    const amountLabel =
      item.unitPriceCents > 0
        ? `$${((item.unitPriceCents * item.quantity) / 100).toFixed(2)}`
        : 'AGREED';
    drawText(amountLabel, innerR, curY + 6, 14, '#09090B', { align: 'right', bold: true });

    for (let dx = innerL; dx < innerR; dx += 8) {
      fillRect(dx, curY + 48, 3, 1, '#D6D0C2');
    }
    curY += itemRowH;
  }

  if (hasNote) {
    fillRect(innerL, curY + 4, innerW, 38, '#F5F0E1', 0.9);
    fillRect(innerL, curY + 4, innerW, 1, '#DFD7C4');
    fillRect(innerL, curY + 41, innerW, 1, '#DFD7C4');
    drawText(`NOTE: ${String(order.buyerNote).trim().slice(0, 62)}`, innerL + 12, curY + 17, 11, '#44403C');
    curY += 56;
  }

  curY += 10;
  const sumBoxH = 104;
  fillRect(innerL, curY, innerW, sumBoxH, '#EFEBE0', 0.95);
  fillRect(innerL, curY, innerW, 1.5, '#D4CCB9');
  fillRect(innerL, curY + sumBoxH - 1.5, innerW, 1.5, '#D4CCB9');

  const subtotalVal = order.subtotalCents > 0 ? `$${(order.subtotalCents / 100).toFixed(2)}` : 'SETTLED';
  drawText('SUBTOTAL (USD)', innerL + 18, curY + 16, 11, '#52525B', { bold: true });
  drawText(subtotalVal, innerR - 18, curY + 16, 12, '#18181B', { align: 'right', bold: true });

  const discountTotal = (order.discountCents || 0) + (order.loyaltyRedeemedCents || 0);
  if (discountTotal > 0) {
    drawText(order.promoCode ? `DISCOUNT (${order.promoCode})` : 'LOYALTY / PROMO', innerL + 18, curY + 34, 10, '#059669');
    drawText(`-$${(discountTotal / 100).toFixed(2)}`, innerR - 18, curY + 34, 11, '#059669', { align: 'right', bold: true });
  } else {
    drawText('PROCESSING & DISCORD TICKET', innerL + 18, curY + 34, 10, '#71717A');
    drawText('$0.00', innerR - 18, curY + 34, 11, '#52525B', { align: 'right' });
  }

  fillRect(innerL + 16, curY + 52, innerW - 32, 1.5, '#A8A29E');
  fillRect(innerL + 16, curY + 55, innerW - 32, 1, '#A8A29E');

  drawText('TOTAL PAID (USD)', innerL + 18, curY + 69, 16, '#09090B', { bold: true });
  const totalStr = order.totalCents > 0 ? `$${(order.totalCents / 100).toFixed(2)}` : 'SETTLED';
  drawText(totalStr, innerR - 18, curY + 66, 22, '#047857', { align: 'right', bold: true });

  // Tilted Distressed Rubber Ink Stamp
  {
    const stampCx = innerL + 380;
    const stampCy = curY + 46;
    const angle = -0.19;
    const cosA = Math.cos(angle);
    const sinA = Math.sin(angle);
    const isComp = order.status === 'COMPLETED' || order.paymentStatus === 'PAID';
    const [sr, sg, sb] = isComp ? [5, 130, 88] : [37, 99, 235];
    const hw = 92;
    const hh = 30;

    for (let py = stampCy - 50; py <= stampCy + 50; py += 1) {
      for (let px = stampCx - 110; px <= stampCx + 110; px += 1) {
        const dx = px - stampCx;
        const dy = py - stampCy;
        const lx = dx * cosA + dy * sinA;
        const ly = -dx * sinA + dy * cosA;
        const ax = Math.abs(lx);
        const ay = Math.abs(ly);
        const onOuter = ax <= hw && ay <= hh && (ax >= hw - 2.6 || ay >= hh - 2.6);
        const onInner = ax <= hw - 5 && ay <= hh - 5 && (ax >= hw - 6.6 || ay >= hh - 6.6);
        if (!onOuter && !onInner) continue;
        const speck = Math.imul((px * 92821) ^ (py * 68917), 48271) & 15;
        if (speck < 3) continue;
        blendPixel(px, py, sr, sg, sb, 0.72);
      }
    }

    const drawRotatedStampText = (txt, localY, sz, boldFlag) => {
      const tw = measureText(txt, sz, 0.1);
      let cx = -tw * 0.5;
      const thick = Math.max(1.2, sz * (boldFlag ? 0.16 : 0.11));
      for (let i = 0; i < txt.length; i += 1) {
        const g = RECEIPT_VECTOR_GLYPHS[txt[i]] || RECEIPT_VECTOR_GLYPHS[txt[i].toUpperCase()] || RECEIPT_VECTOR_GLYPHS[' '];
        for (const poly of g.strokes) {
          for (let k = 0; k < poly.length - 1; k += 1) {
            const lx1 = cx + poly[k][0] * sz;
            const ly1 = localY + poly[k][1] * sz;
            const lx2 = cx + poly[k + 1][0] * sz;
            const ly2 = localY + poly[k + 1][1] * sz;
            drawAaLine(
              stampCx + lx1 * cosA - ly1 * sinA,
              stampCy + lx1 * sinA + ly1 * cosA,
              stampCx + lx2 * cosA - ly2 * sinA,
              stampCy + lx2 * sinA + ly2 * cosA,
              thick,
              sr,
              sg,
              sb,
              0.78
            );
          }
        }
        if (g.dots) {
          for (const [dx, dy, dr] of g.dots) {
            const lx = cx + dx * sz;
            const ly = localY + dy * sz;
            drawAaDisc(
              stampCx + lx * cosA - ly * sinA,
              stampCy + lx * sinA + ly * cosA,
              Math.max(0.9, dr * sz),
              sr,
              sg,
              sb,
              0.78
            );
          }
        }
        cx += (g.w + 0.1) * sz;
      }
    };
    drawRotatedStampText(isComp ? 'PAID & VERIFIED' : 'VERIFIED ORDER', -14, 14, true);
    drawRotatedStampText(`${seal} · VORTEXSHOP`, 5, 8.5, false);
  }

  curY += sumBoxH + 22;
  drawDashedRule(curY, '#BEB7A7');
  curY += 18;

  const qr = generateReceiptQrBits(`${txnId}|${order.orderNumber}|${seal}|${completedAt}`);
  const qrSizePx = 21 * 3 + 12;
  fillRect(innerL, curY, qrSizePx, qrSizePx, '#FFFFFF', 1);
  fillRect(innerL, curY, qrSizePx, 1, '#D4D4D8');
  fillRect(innerL, curY + qrSizePx - 1, qrSizePx, 1, '#D4D4D8');
  fillRect(innerL, curY, 1, qrSizePx, '#D4D4D8');
  fillRect(innerL + qrSizePx - 1, curY, 1, qrSizePx, '#D4D4D8');
  for (let r = 0; r < qr.length; r += 1) {
    for (let c = 0; c < qr[r].length; c += 1) {
      if (qr[r][c]) {
        fillRect(innerL + 6 + c * 3, curY + 6 + r * 3, 3, 3, '#18181B');
      }
    }
  }

  const barWidths = generateBarcodeWidths(`${txnId}|${seal}`);
  const barScale = 2.6;
  const totalUnits = barWidths.reduce((s, w) => s + w, 0);
  const barcodeTotalW = totalUnits * barScale;
  const barcodeX0 = innerR - barcodeTotalW;
  let bx = barcodeX0;
  for (let i = 0; i < barWidths.length; i += 1) {
    const bw = barWidths[i] * barScale;
    if (i % 2 === 0) {
      fillRect(bx, curY + 2, bw, 38, '#18181B');
    }
    bx += bw;
  }
  drawText(txnId, barcodeX0 + barcodeTotalW * 0.5, curY + 46, 10, '#27272A', { align: 'center', bold: true });

  const infoX = innerL + qrSizePx + 18;
  drawText(`VERIFIED RECEIPT · ${order.orderNumber}`, infoX, curY + 8, 12, '#18181B', { bold: true });
  drawText(`SEAL: ${seal} · AUTHENTICATED`, infoX, curY + 28, 10.5, '#047857', { bold: true });
  drawText('THANK YOU FOR SHOPPING WITH VORTEXSHOP', infoX, curY + 48, 9.5, '#52525B');
  drawText(`ISSUED: ${new Date(completedAt).toUTCString().slice(0, 29)}`, infoX, curY + 64, 9.5, '#71717A');

  return encodeRgbaPng(width, height, rgba);
}

function applyCompletedSaleLocally(order) {
  if (!order || order.inventoryApplied || order.stockAdjustedOnCreate) return [];
  const applied = [];
  const now = order.completedAt || new Date().toISOString();
  for (const item of order.items || []) {
    const matched = findBestCatalogProduct(item.productName, item.productId);
    if (!matched) continue;
    const qty = Math.max(1, Number(item.quantity) || 1);
    const nextStock = Math.max(0, (Number(matched.stock) || 0) - qty);
    matched.salesCount = (Number(matched.salesCount) || 0) + qty;
    matched.stock = nextStock;
    matched.status = nextStock === 0 ? 'out_of_stock' : 'available';
    matched.updatedAt = now;
    applied.push({
      productId: matched.id,
      productName: matched.name,
      quantity: qty,
    });
  }
  order.inventoryApplied = true;
  saveLocalState();
  return applied;
}

function resolvePublicImageUrl(imageUrl) {
  if (!imageUrl) return undefined;
  if (imageUrl.startsWith('https://') || imageUrl.startsWith('http://')) {
    return imageUrl;
  }
  if (WEBSITE_URL && imageUrl.startsWith('/')) {
    return `${WEBSITE_URL}${imageUrl}`;
  }
  return undefined;
}

async function prepareDiscordMedia(imageUrl, namePrefix = 'item') {
  if (!imageUrl) return null;

  const dataMatch = String(imageUrl).match(
    /^data:image\/(png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=]+)$/i
  );
  if (dataMatch) {
    const ext = dataMatch[1].toLowerCase() === 'jpeg' ? 'jpg' : dataMatch[1].toLowerCase();
    const buffer = Buffer.from(dataMatch[2], 'base64');
    if (buffer.length > 0 && buffer.length <= 8 * 1024 * 1024) {
      const safeBase = String(namePrefix).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 28) || 'item';
      const filename = `${safeBase}.${ext}`;
      return {
        url: `attachment://${filename}`,
        file: new AttachmentBuilder(buffer, { name: filename }),
      };
    }
    return null;
  }

  // If image is relative (/uploads/..., /assets/...) or points to a private/dev website URL, fetch bytes and attach directly
  const publicUrl = resolvePublicImageUrl(imageUrl);
  const shouldFetchAsAttachment =
    imageUrl.startsWith('/') ||
    (publicUrl &&
      (publicUrl.includes('localhost') ||
        publicUrl.includes('127.0.0.1') ||
        publicUrl.includes('ais-dev-') ||
        (WEBSITE_URL && publicUrl.startsWith(WEBSITE_URL))));

  if (shouldFetchAsAttachment && publicUrl) {
    try {
      const imgRes = await fetch(publicUrl, { signal: AbortSignal.timeout(4500) });
      if (imgRes.ok) {
        const arrBuf = await imgRes.arrayBuffer();
        const buffer = Buffer.from(arrBuf);
        if (buffer.length > 0 && buffer.length <= 8 * 1024 * 1024) {
          const contentType = (imgRes.headers.get('content-type') || '').toLowerCase();
          const urlExtMatch = publicUrl.split('?')[0].match(/\.(png|jpg|jpeg|webp|gif)$/i);
          const ext = contentType.includes('gif')
            ? 'gif'
            : contentType.includes('webp')
              ? 'webp'
              : contentType.includes('jpeg') || contentType.includes('jpg')
                ? 'jpg'
                : urlExtMatch
                  ? urlExtMatch[1].toLowerCase().replace('jpeg', 'jpg')
                  : 'png';
          const safeBase = String(namePrefix).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 28) || 'item';
          const filename = `${safeBase}.${ext}`;
          return {
            url: `attachment://${filename}`,
            file: new AttachmentBuilder(buffer, { name: filename }),
          };
        }
      }
    } catch {
      // Fall back to direct URL if fetch fails
    }
  }

  return publicUrl ? { url: publicUrl } : null;
}

async function collectOrderMediaGallery(items = [], prefixBase = 'order') {
  const entries = [];
  const files = [];
  const seen = new Set();

  for (let i = 0; i < items.length && entries.length < 3; i += 1) {
    const item = items[i];
    const matched = findBestCatalogProduct(item.productName, item.productId);
    const rawImg = item.imageUrl || matched?.primaryImageUrl || '';
    if (!rawImg || seen.has(rawImg)) continue;
    seen.add(rawImg);

    const media = await prepareDiscordMedia(rawImg, `${prefixBase}_${i + 1}`);
    if (!media) continue;
    entries.push({
      url: media.url,
      description: String(matched?.name || item.productName || 'VortexShop Item').slice(0, 120),
    });
    if (media.file) files.push(media.file);
  }
  return { entries, files };
}

async function bridgeRequest(endpoint, method = 'GET', body) {
  if (!WEBSITE_URL || !VORTEX_BRIDGE_SECRET) return null;
  try {
    const res = await fetch(`${WEBSITE_URL}${endpoint}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'x-vortex-bridge-key': VORTEX_BRIDGE_SECRET,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function bridgeRequestDetailed(endpoint, method = 'GET', body) {
  if (!WEBSITE_URL || !VORTEX_BRIDGE_SECRET) {
    return { ok: false, error: 'Website bridge URL / secret is not configured in bot .env.' };
  }
  try {
    const res = await fetch(`${WEBSITE_URL}${endpoint}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'x-vortex-bridge-key': VORTEX_BRIDGE_SECRET,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return { ok: false, error: data?.error || `Website returned HTTP ${res.status}` };
    }
    return { ok: true, data };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Website bridge connection failed.' };
  }
}

function formatCryptoPrecision(amount, symbol) {
  const n = Number(amount || 0);
  if (!Number.isFinite(n) || n <= 0) return '0';
  const upper = String(symbol || '').toUpperCase();
  if (upper === 'USDT' || upper === 'USDC') return n.toFixed(2);
  if (n >= 1000) return n.toFixed(3);
  if (n >= 10) return n.toFixed(4);
  if (n >= 0.1) return n.toFixed(5);
  return n.toFixed(6);
}

function buildV2ExchangeQuoteContainer(quote, quoteId, amountMode) {
  const breakdownLines = (quote.breakdown || [])
    .map((b) => `  • ${b.label}: \`${b.deltaPercent >= 0 ? '+' : ''}${Number(b.deltaPercent).toFixed(2)}%\``)
    .join('\n');

  return new ContainerBuilder()
    .setAccentColor(0x06b6d4)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        [
          `# VortexShop Crypto Exchange · Live Auto-Fee Quote`,
          `**Swap Pair:** \`${quote.sendAsset} (${quote.sendChainId})\` → \`${quote.receiveAsset} (${quote.receiveChainId})\``,
          `**Input Mode:** \`${amountMode}\` · **Live Rate:** \`1 ${quote.sendAsset} ≈ ${formatCryptoPrecision(quote.netExchangeRate, quote.receiveAsset)} ${quote.receiveAsset}\``,
        ].join('\n')
      )
    )
    .addSeparatorComponents(
      new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
    )
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        [
          `**You Send:** \`${formatCryptoPrecision(quote.sendAmount, quote.sendAsset)} ${quote.sendAsset}\` (**${formatCents(quote.sendUsdCents)}**)`,
          `**Auto-Generated Service Fee:** \`${Number(quote.serviceFeePercent).toFixed(2)}%\` (**${formatCents(quote.feeUsdCents)}** · \`${formatCryptoPrecision(quote.feeAssetAmount, quote.sendAsset)} ${quote.sendAsset}\`)`,
          `**You Receive (Net):** \`${formatCryptoPrecision(quote.receiveAmount, quote.receiveAsset)} ${quote.receiveAsset}\` (**${formatCents(quote.netReceiveUsdCents)}**)`,
          '',
          '**Dynamic Fee Engine Breakdown:**',
          breakdownLines || '  • Standard Desk Margin',
          '',
          `**Store Deposit Wallet (${quote.sendChainId}):**`,
          `\`${quote.depositAddress}\``,
        ].join('\n')
      )
    )
    .addActionRowComponents(
      new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(`vs_ex_open:${quoteId}`)
          .setLabel('Open Exchange Ticket')
          .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
          .setCustomId(`vs_ex_refresh:${quoteId}`)
          .setLabel('Refresh Live Rate')
          .setStyle(ButtonStyle.Secondary)
      )
    )
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        '-# High-value swaps up to $250,000 supported · Click Open Exchange Ticket to enter your payout wallet.'
      )
    );
}

function buildV2ExchangeTicketContainer(exchange) {
  const accentColor =
    exchange.status === 'COMPLETED'
      ? 0x10b981
      : exchange.status === 'DEPOSIT_VERIFIED'
        ? 0x3b82f6
        : exchange.status === 'PROCESSING'
          ? 0x8b5cf6
          : exchange.status === 'CANCELLED'
            ? 0x64748b
            : 0xf59e0b;

  const customerMention =
    exchange.discordId && /^\d{15,22}$/.test(String(exchange.discordId))
      ? `<@${exchange.discordId}>`
      : exchange.customerName || 'Website Customer';

  const lines = [
    `**Customer:** ${customerMention}${exchange.discordUsername ? ` (@${exchange.discordUsername})` : ''}`,
    `**Source:** \`${String(exchange.source || 'discord').toUpperCase()}\` · **Status:** \`${exchange.status}\``,
    `**Send:** \`${formatCryptoPrecision(exchange.sendAmount, exchange.sendAsset)} ${exchange.sendAsset}\` (${exchange.sendChainId}) · **${formatCents(exchange.sendUsdCents)}**`,
    `**Auto Service Fee:** \`${Number(exchange.serviceFeePercent).toFixed(2)}%\` (**${formatCents(exchange.feeUsdCents)}** desk revenue)`,
    `**Net Payout:** \`${formatCryptoPrecision(exchange.receiveAmount, exchange.receiveAsset)} ${exchange.receiveAsset}\` (${exchange.receiveChainId}) · **${formatCents(exchange.netReceiveUsdCents)}**`,
    `**Deposit Wallet:** \`${exchange.depositAddress}\``,
    `**Customer Payout Wallet:** \`${exchange.payoutAddress}\``,
  ];
  if (exchange.txHash) {
    lines.push(
      `**Deposit TX Hash:** \`${String(exchange.txHash).slice(0, 96)}\`${exchange.paymentVerified ? ' (**VERIFIED ON-CHAIN**)' : ''}`
    );
  }
  if (exchange.explorerUrl) {
    lines.push(`**Explorer Proof:** ${exchange.explorerUrl}`);
  }
  if (exchange.note) {
    lines.push(`**Customer Note:** ${exchange.note}`);
  }

  return new ContainerBuilder()
    .setAccentColor(accentColor)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        [`# VortexShop Crypto Exchange · \`${exchange.exchangeNumber}\``, ...lines].join('\n')
      )
    )
    .addSeparatorComponents(
      new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
    )
    .addActionRowComponents(
      new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(`vs_ex:DEPOSIT_VERIFIED:${exchange.exchangeNumber}`)
          .setLabel('Verify Deposit')
          .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
          .setCustomId(`vs_ex:PROCESSING:${exchange.exchangeNumber}`)
          .setLabel('Processing')
          .setStyle(ButtonStyle.Secondary),
        new ButtonBuilder()
          .setCustomId(`vs_ex:COMPLETED:${exchange.exchangeNumber}`)
          .setLabel('Complete & Collect Fee')
          .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
          .setCustomId(`vs_ex:CANCELLED:${exchange.exchangeNumber}`)
          .setLabel('Cancel')
          .setStyle(ButtonStyle.Danger)
      )
    )
    .addActionRowComponents(
      new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(`vs_ex_ticket:CLOSE:${exchange.exchangeNumber}`)
          .setLabel('Close & Archive Swap Ticket')
          .setStyle(ButtonStyle.Secondary)
      )
    )
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        '-# Staff: Confirm deposit receipt before releasing destination payout. Completing logs desk fee profit to Admin Portal.'
      )
    );
}

function cachePendingExchangeQuote(entry) {
  const cutoff = Date.now() - 30 * 60_000;
  for (const [k, v] of pendingExchangeQuotes.entries()) {
    if (v.createdAt < cutoff) pendingExchangeQuotes.delete(k);
  }
  const id = crypto.randomBytes(4).toString('hex');
  pendingExchangeQuotes.set(id, { ...entry, createdAt: Date.now() });
  return id;
}

async function createExchangeTicketChannel(exchange, syncChannelBack = true) {
  const guild = await getTargetGuild();
  if (!guild) {
    return { note: 'Discord guild unavailable.' };
  }
  const overwrites = [
    { id: guild.roles.everyone.id, deny: [PermissionFlagsBits.ViewChannel] },
  ];
  if (exchange.discordId && /^\d{15,22}$/.test(String(exchange.discordId))) {
    overwrites.push({
      id: exchange.discordId,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
      ],
    });
  }
  const staffRoleId = getCfg('staffRoleId');
  if (staffRoleId) {
    overwrites.push({
      id: staffRoleId,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
        PermissionFlagsBits.ManageMessages,
      ],
    });
  }
  const slug = String(exchange.exchangeNumber || 'EX').replace('#', '').toLowerCase();
  const channel = await guild.channels.create({
    name: `ex-${slug}`,
    type: ChannelType.GuildText,
    parent: getCfg('ticketCategoryId') || undefined,
    topic: `Crypto Exchange ${exchange.exchangeNumber} | ${exchange.sendAsset} -> ${exchange.receiveAsset} | Fee ${Number(exchange.serviceFeePercent).toFixed(2)}%`,
    permissionOverwrites: overwrites,
  });

  await channel.send({
    components: [buildV2ExchangeTicketContainer(exchange)],
    flags: MessageFlags.IsComponentsV2,
  });

  const channelUrl = `https://discord.com/channels/${guild.id}/${channel.id}`;
  exchange.discordChannelId = channel.id;
  exchange.discordChannelUrl = channelUrl;
  state.cryptoExchanges[exchange.exchangeNumber] = exchange;
  saveLocalState();

  if (syncChannelBack) {
    await bridgeRequest('/api/bot-bridge/exchange-status', 'POST', {
      exchangeNumber: exchange.exchangeNumber,
      discordChannelId: channel.id,
      discordChannelUrl: channelUrl,
      actor: 'SelfHostedBot',
    });
  }

  const notifChId = getCfg('orderNotificationChannelId');
  if (notifChId) {
    const notifCh = await guild.channels.fetch(notifChId).catch(() => null);
    if (notifCh && notifCh.isTextBased()) {
      const staffPing = staffRoleId ? `<@&${staffRoleId}>` : '';
      const alertCard = new ContainerBuilder()
        .setAccentColor(0x06b6d4)
        .addTextDisplayComponents(
          new TextDisplayBuilder().setContent(
            [
              `## New Crypto Exchange · \`${exchange.exchangeNumber}\``,
              `**Swap:** \`${formatCryptoPrecision(exchange.sendAmount, exchange.sendAsset)} ${exchange.sendAsset}\` (**${formatCents(exchange.sendUsdCents)}**) → \`${formatCryptoPrecision(exchange.receiveAmount, exchange.receiveAsset)} ${exchange.receiveAsset}\``,
              `**Auto Service Fee:** \`${Number(exchange.serviceFeePercent).toFixed(2)}%\` (**${formatCents(exchange.feeUsdCents)}** revenue)`,
              `**Ticket Channel:** <#${channel.id}> ${staffPing}`,
            ].join('\n')
          )
        );
      await notifCh.send({ components: [alertCard], flags: MessageFlags.IsComponentsV2 }).catch(() => {});
    }
  }

  return { channelId: channel.id, channelUrl };
}

const STANDALONE_CHAIN_LABELS = {
  CRYPTO_BTC: 'Bitcoin (BTC)',
  CRYPTO_ETH: 'Ethereum (ETH)',
  CRYPTO_SOL: 'Solana (SOL)',
  CRYPTO_BNB: 'BNB Smart Chain (BSC)',
  CRYPTO_TRON: 'TRON (TRC-20)',
  CRYPTO_POLYGON: 'Polygon (POL)',
  CRYPTO_HYPERLIQUID: 'Hyperliquid',
};

function buildV2CryptoExchangeReceiptContainer({
  exchange,
  actorName = 'VortexShop Crypto Desk',
  sendChainLabel,
  receiveChainLabel,
  forBuyerDm = false,
  filePrefix = 'exrcpt',
}) {
  const completedAt = exchange.completedAt || exchange.updatedAt || new Date().toISOString();
  const durationLabel = formatDurationCompact(exchange.createdAt, completedAt);
  const verifyCode = computeReceiptVerificationCode(exchange.exchangeNumber, exchange.createdAt);
  const hasDiscordId = /^\d{15,22}$/.test(String(exchange.discordId || ''));
  const memberLabel = hasDiscordId
    ? `<@${exchange.discordId}> (${exchange.discordUsername || exchange.customerName || 'Member'})`
    : exchange.discordUsername || exchange.customerName || 'Verified Member';

  const sendLabel =
    sendChainLabel || STANDALONE_CHAIN_LABELS[exchange.sendChainId] || exchange.sendAsset;
  const receiveLabel =
    receiveChainLabel || STANDALONE_CHAIN_LABELS[exchange.receiveChainId] || exchange.receiveAsset;

  const safeExTag = String(exchange.exchangeNumber || 'exchange').replace(/[^a-zA-Z0-9_-]/g, '') || 'exchange';
  const receiptFilename = `${filePrefix}-Crypto-Receipt-${safeExTag}.png`;
  const files = [];

  try {
    const pngBuf = renderCompletionReceiptPngBuffer({
      order: {
        id: exchange.id,
        orderNumber: exchange.exchangeNumber,
        customerName: exchange.customerName || exchange.discordUsername || 'Verified Member',
        discordId: exchange.discordId,
        discordUsername: exchange.discordUsername || exchange.customerName || 'Verified Member',
        items: [
          {
            productId: 'crypto_exchange',
            productName: `${formatCryptoPrecision(exchange.sendAmount, exchange.sendAsset)} ${exchange.sendAsset} -> ${formatCryptoPrecision(exchange.receiveAmount, exchange.receiveAsset)} ${exchange.receiveAsset}`,
            categoryName: `Auto Fee ${Number(exchange.serviceFeePercent).toFixed(2)}%`,
            unitPriceCents: exchange.sendUsdCents,
            quantity: 1,
          },
        ],
        subtotalCents: exchange.sendUsdCents,
        discountCents: exchange.feeUsdCents,
        totalCents: exchange.netReceiveUsdCents,
        status: 'COMPLETED',
        paymentStatus: 'PAID',
        createdAt: exchange.createdAt,
        completedAt,
      },
      appliedSales: [],
      actorName,
    });
    files.push(new AttachmentBuilder(pngBuf, { name: receiptFilename }));
  } catch {
    // Non-fatal fallback
  }

  const txLine = exchange.txHash
    ? `**TX Ref:** \`${String(exchange.txHash).slice(0, 22)}${String(exchange.txHash).length > 22 ? '...' : ''}\`${
        exchange.explorerUrl ? ` · [Explorer](${exchange.explorerUrl})` : ''
      }`
    : null;

  const container = new ContainerBuilder()
    .setAccentColor(0x10b981)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        [
          forBuyerDm
            ? `# VortexShop · Your Official Crypto Receipt`
            : `# VortexShop · Crypto Transaction Receipt`,
          ...(forBuyerDm
            ? ['Your crypto swap has been verified and settled. Here is your official transaction receipt.']
            : []),
          `**Receipt ID:** \`${verifyCode}\`  ·  **Exchange:** \`${exchange.exchangeNumber}\`  ·  **Status:** \`COMPLETED\``,
          `**Member:** ${memberLabel}  ·  **Processed by:** \`${actorName}\``,
          `**Settled In:** \`${durationLabel}\`  ·  **Auto Service Fee:** \`${Number(exchange.serviceFeePercent).toFixed(2)}%\` (**${formatCents(exchange.feeUsdCents)}**)`,
          `**Sent:** \`${formatCryptoPrecision(exchange.sendAmount, exchange.sendAsset)} ${exchange.sendAsset}\` (**${formatCents(exchange.sendUsdCents)}** via \`${sendLabel}\`)`,
          `**Delivered:** \`${formatCryptoPrecision(exchange.receiveAmount, exchange.receiveAsset)} ${exchange.receiveAsset}\` (**${formatCents(exchange.netReceiveUsdCents)}** via \`${receiveLabel}\`)`,
          ...(exchange.payoutAddress ? [`**Payout Wallet:** \`${exchange.payoutAddress}\``] : []),
          ...(txLine ? [txLine] : []),
        ].join('\n')
      )
    );

  if (files.length > 0) {
    container.addMediaGalleryComponents(
      new MediaGalleryBuilder().addItems(
        new MediaGalleryItemBuilder()
          .setURL(`attachment://${receiptFilename}`)
          .setDescription(`Crypto Exchange Receipt ${exchange.exchangeNumber} (${verifyCode})`)
      )
    );
  }

  if (WEBSITE_URL) {
    container.addActionRowComponents(
      new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setLabel('Open Crypto Swap Desk')
          .setStyle(ButtonStyle.Link)
          .setURL(`${WEBSITE_URL.replace(/\/$/, '')}/exchange`)
      )
    );
  }

  container.addTextDisplayComponents(
    new TextDisplayBuilder().setContent(
      `-# Verified VortexShop Crypto Desk · Issued ${new Date(completedAt).toUTCString()}`
    )
  );

  return { container, files };
}

async function dispatchExchangeCompletionReceipts({
  exchange,
  actorName = 'VortexShop Crypto Desk',
  ticketChannel = null,
  skipTicketChannel = false,
}) {
  if (!exchange || !client.isReady()) return;
  const allowedMentions = /^\d{15,22}$/.test(String(exchange.discordId || ''))
    ? { users: [String(exchange.discordId)] }
    : undefined;

  if (!skipTicketChannel) {
    let ch = ticketChannel;
    if (!ch && exchange.discordChannelId) {
      ch = await client.channels.fetch(exchange.discordChannelId).catch(() => null);
    }
    if (ch && ch.isTextBased?.()) {
      try {
        const ticketBuilt = buildV2CryptoExchangeReceiptContainer({
          exchange,
          actorName,
          forBuyerDm: false,
          filePrefix: 'ex_tkt',
        });
        await ch.send({
          components: [ticketBuilt.container],
          files: ticketBuilt.files.length > 0 ? ticketBuilt.files : undefined,
          flags: MessageFlags.IsComponentsV2,
          allowedMentions,
        });
      } catch {
        // non-fatal
      }
    }
  }

  const guild = await getTargetGuild();
  if (guild) {
    const feedChannels = Array.from(
      new Set(
        [
          getCfg('autoTxChannelId'),
          getCfg('soldLogChannelId'),
          getCfg('orderNotificationChannelId'),
        ].filter(
          (id) => Boolean(id && /^\d{15,22}$/.test(String(id)) && id !== exchange.discordChannelId && id !== ticketChannel?.id)
        )
      )
    );
    for (const channelId of feedChannels) {
      try {
        const targetCh = await guild.channels.fetch(channelId).catch(() => null);
        if (!targetCh || !targetCh.isTextBased?.()) continue;
        const chBuilt = buildV2CryptoExchangeReceiptContainer({
          exchange,
          actorName,
          forBuyerDm: false,
          filePrefix: 'ex_ch',
        });
        await targetCh.send({
          components: [chBuilt.container],
          files: chBuilt.files.length > 0 ? chBuilt.files : undefined,
          flags: MessageFlags.IsComponentsV2,
          allowedMentions,
        });
      } catch {
        // non-fatal
      }
    }
  }

  await sendExchangeCompletionDm(exchange, actorName);
}

async function sendExchangeCompletionDm(exchange, actorName = 'VortexShop Crypto Desk') {
  if (!exchange?.discordId || !/^\d{15,22}$/.test(String(exchange.discordId))) return;
  try {
    const user = await client.users.fetch(exchange.discordId).catch(() => null);
    if (!user) return;
    const dmBuilt = buildV2CryptoExchangeReceiptContainer({
      exchange,
      actorName,
      forBuyerDm: true,
      filePrefix: 'ex_dm',
    });
    await user.send({
      components: [dmBuilt.container],
      files: dmBuilt.files.length > 0 ? dmBuilt.files : undefined,
      flags: MessageFlags.IsComponentsV2,
    });
  } catch {
    // ignore DM closed errors
  }
}

// ============================================================================
// CATALOG MATCHING HELPERS
// ============================================================================
function findCatalogMatches(query = '') {
  const active = state.products.filter((p) => p.status !== 'unavailable');
  const q = String(query || '').trim().toLowerCase();
  if (!q) return active.slice(0, 25);

  const exact = active.filter(
    (p) => p.name.toLowerCase() === q || (p.slug && p.slug.toLowerCase() === q)
  );
  if (exact.length > 0) return exact;

  const startsWith = active.filter(
    (p) =>
      p.name.toLowerCase().startsWith(q) ||
      (p.categoryName || '').toLowerCase().startsWith(q)
  );
  const includes = active.filter(
    (p) =>
      !startsWith.includes(p) &&
      (p.name.toLowerCase().includes(q) ||
        (p.categoryName || '').toLowerCase().includes(q) ||
        (p.description || '').toLowerCase().includes(q))
  );
  const tokens = q.split(/\s+/).filter((t) => t.length >= 2);
  const tokenMatched =
    tokens.length > 0
      ? active.filter(
          (p) =>
            !startsWith.includes(p) &&
            !includes.includes(p) &&
            tokens.some(
              (t) =>
                p.name.toLowerCase().includes(t) ||
                (p.categoryName || '').toLowerCase().includes(t)
            )
        )
      : [];

  return [...startsWith, ...includes, ...tokenMatched];
}

function findBestCatalogProduct(query = '', productId = '') {
  const active = state.products.filter((p) => p.status !== 'unavailable');
  if (productId && productId !== 'custom_request') {
    const byId = active.find((p) => p.id === productId);
    if (byId) return byId;
  }
  if (!query) return undefined;
  return findCatalogMatches(query)[0];
}

function formatPriceText(unitPrice, liveProduct) {
  if (unitPrice <= 0) return 'Pending Staff Quote';
  if (liveProduct?.compareAtPriceCents && liveProduct.compareAtPriceCents > unitPrice) {
    return `**${formatCents(unitPrice)}** ~~${formatCents(liveProduct.compareAtPriceCents)}~~`;
  }
  return `**${formatCents(unitPrice)}**`;
}

function formatStockText(liveProduct) {
  if (!liveProduct) return 'Custom Inquiry';
  return liveProduct.stock > 0 ? `In Stock (${liveProduct.stock} left)` : 'Out of Stock';
}

// ============================================================================
// COMPONENTS V2 BUILDERS
// ============================================================================
async function buildV2ItemTrackerContainer({ item, liveProduct, requestedByDiscordId }) {
  const title = liveProduct?.name || item.productName;
  const category = liveProduct?.categoryName || item.categoryName || 'General';
  const unitPrice = item.unitPriceCents > 0 ? item.unitPriceCents : liveProduct?.priceCents ?? 0;
  const lineTotal = unitPrice * item.quantity;
  const rawImg = item.imageUrl || liveProduct?.primaryImageUrl || '';
  const media = await prepareDiscordMedia(
    rawImg,
    `track_${String(liveProduct?.id || item.productName || 'item').slice(0, 18)}`
  );
  const files = media?.file ? [media.file] : [];

  const container = new ContainerBuilder().setAccentColor(0x7c3aed);

  const lines = [
    `## ${title}`,
    `**Category:** ${category}  ·  **Price:** ${formatPriceText(unitPrice, liveProduct)}  ·  **Qty:** \`${item.quantity}\``,
    `**Total:** ${unitPrice > 0 ? `**${formatCents(lineTotal)}**` : 'Pending Quote'}  ·  **Availability:** ${formatStockText(liveProduct)}`,
  ];
  if (liveProduct?.description) {
    lines.push(liveProduct.description.slice(0, 320));
  } else if (unitPrice === 0) {
    lines.push('Custom item request — middleman or staff will confirm price & delivery here.');
  }
  if (requestedByDiscordId) {
    lines.push(`-# Requested by <@${requestedByDiscordId}> · VortexShop Auto-Tracker`);
  }

  if (media) {
    container.addSectionComponents(
      new SectionBuilder()
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(lines.join('\n')))
        .setThumbnailAccessory(
          new ThumbnailBuilder().setURL(media.url).setDescription(title.slice(0, 120))
        )
    );
    container.addMediaGalleryComponents(
      new MediaGalleryBuilder().addItems(
        new MediaGalleryItemBuilder().setURL(media.url).setDescription(title.slice(0, 120))
      )
    );
  } else {
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(lines.join('\n')));
  }

  const row = new ActionRowBuilder();
  if (liveProduct) {
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(`vs_quickbuy:${liveProduct.id}`)
        .setLabel('Buy This Item (Open Ticket)')
        .setStyle(ButtonStyle.Primary)
    );
  } else {
    row.addComponents(
      new ButtonBuilder()
        .setCustomId('vs_support:OPEN_ITEM')
        .setLabel('Open Item Ticket')
        .setStyle(ButtonStyle.Primary)
    );
  }

  if (liveProduct?.slug && WEBSITE_URL) {
    row.addComponents(
      new ButtonBuilder()
        .setLabel('View on Storefront')
        .setStyle(ButtonStyle.Link)
        .setURL(`${WEBSITE_URL}/product/${liveProduct.slug}`)
    );
  }

  container.addSeparatorComponents(
    new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
  );
  container.addActionRowComponents(row);
  return { container, files };
}

async function buildV2PurchaseTicketContainer({ order, items, buyerNote }) {
  const customerMention = /^\d{15,22}$/.test(String(order.discordId || ''))
    ? `<@${order.discordId}> (${order.discordUsername})`
    : order.discordUsername;

  const statusColor =
    order.status === 'COMPLETED'
      ? 0x10b981
      : order.status === 'CANCELLED'
        ? 0xef4444
        : order.status === 'PROCESSING' || order.status === 'PAID'
          ? 0x3b82f6
          : 0x7c3aed;

  const container = new ContainerBuilder().setAccentColor(statusColor);

  const headerLines = [
    `# VortexShop · Purchase Ticket \`${order.orderNumber}\``,
    `**Buyer:** ${customerMention}  ·  **Order Status:** \`${order.status}\`  ·  **Payment:** \`${order.paymentStatus}\``,
    `**Order Total:** ${order.totalCents > 0 ? `**${formatCents(order.totalCents)}**` : 'Pending Staff Quote'}`,
    `**Policy:** \`Buyer Pays First\` (Verify payment before item delivery)`,
  ];
  if (order.paymentMethod === 'OTHER_PAYMENT') {
    headerLines.push(`**Payment Method:** \`Other Payment (Custom Ticket Request)\``);
    if (order.paymentDescription) {
      headerLines.push(`**Other Payment Details:** ${String(order.paymentDescription).slice(0, 450)}`);
    }
  } else if (order.paymentLabel || order.paymentMethod) {
    headerLines.push(
      `**Payment Method:** \`${order.paymentLabel || order.paymentMethod}\`${
        order.paymentVerified ? ' · **On-Chain Verified PAID**' : ''
      }`
    );
    if (order.expectedCryptoAmount) {
      headerLines.push(`**Expected Crypto:** \`${String(order.expectedCryptoAmount).slice(0, 48)}\``);
    }
    if ((order.cryptoDiscountCents || 0) > 0) {
      headerLines.push(
        `**Crypto Discount:** \`-${formatCents(order.cryptoDiscountCents || 0)}\``
      );
    }
    if (order.paymentWalletAddress) {
      headerLines.push(`**Pay To Address:** \`${order.paymentWalletAddress}\``);
    }
    if (order.paymentTxOrReference) {
      headerLines.push(`**TX / Reference:** \`${String(order.paymentTxOrReference).slice(0, 180)}\``);
    }
    if (order.paymentExplorerUrl) {
      headerLines.push(`**Explorer Proof:** ${String(order.paymentExplorerUrl).slice(0, 260)}`);
    }
  }
  if (buyerNote) {
    headerLines.push(`**Buyer Note:** ${buyerNote.slice(0, 350)}`);
  }

  const acctAgeDays = getDiscordAccountAgeDays(order.discordId);
  if (acctAgeDays !== null && acctAgeDays < 14) {
    headerLines.push(
      `⚠️ **ANTI-SCAM GUARD:** Discord account is only **${acctAgeDays} day(s) old**${
        order.paymentMethod === 'OTHER_PAYMENT'
          ? ' — verify payment ownership carefully before accepting Other Payment deals!'
          : ' — new account flag.'
      }`
    );
  }

  container.addTextDisplayComponents(new TextDisplayBuilder().setContent(headerLines.join('\n')));
  container.addSeparatorComponents(
    new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
  );

  const visibleItems = items.slice(0, 3);
  const files = [];
  const galleryEntries = [];
  const seenSources = new Set();
  const orderSlug = String(order.orderNumber || 'order').replace(/[^a-zA-Z0-9]/g, '') || 'order';

  for (let i = 0; i < visibleItems.length; i += 1) {
    const item = visibleItems[i];
    const liveProd = findBestCatalogProduct(item.productName, item.productId);
    const title = liveProd?.name || item.productName;
    const category = liveProd?.categoryName || item.categoryName || 'General';
    const unitPrice = item.unitPriceCents > 0 ? item.unitPriceCents : liveProd?.priceCents ?? 0;
    const lineTotal = unitPrice * item.quantity;
    const rawImg = item.imageUrl || liveProd?.primaryImageUrl || '';
    const media = rawImg ? await prepareDiscordMedia(rawImg, `tkt_${orderSlug}_${i + 1}`) : null;
    if (media) {
      if (media.file) files.push(media.file);
      if (!seenSources.has(rawImg)) {
        seenSources.add(rawImg);
        galleryEntries.push({
          url: media.url,
          description: title.slice(0, 120),
        });
      }
    }

    const itemLines = [
      `### ${title}`,
      `**Category:** ${category}  ·  **Price:** ${formatPriceText(unitPrice, liveProd)}  ·  **Qty:** \`${item.quantity}\``,
      `**Subtotal:** ${unitPrice > 0 ? `**${formatCents(lineTotal)}**` : 'Quote in Ticket'}  ·  **Stock:** ${formatStockText(liveProd)}`,
    ];
    if (liveProd?.description) {
      itemLines.push(`> ${liveProd.description.slice(0, 180)}`);
    }

    if (media) {
      container.addSectionComponents(
        new SectionBuilder()
          .addTextDisplayComponents(new TextDisplayBuilder().setContent(itemLines.join('\n')))
          .setThumbnailAccessory(
            new ThumbnailBuilder().setURL(media.url).setDescription(title.slice(0, 120))
          )
      );
    } else {
      container.addTextDisplayComponents(
        new TextDisplayBuilder().setContent(itemLines.join('\n'))
      );
    }
  }

  if (items.length > 3) {
    const remainingText = items
      .slice(3, 10)
      .map(
        (i) =>
          `• **${i.productName}** (${i.categoryName}) × ${i.quantity} — ${
            i.unitPriceCents > 0 ? formatCents(i.unitPriceCents * i.quantity) : 'Custom'
          }`
      )
      .join('\n');
    container.addTextDisplayComponents(
      new TextDisplayBuilder().setContent(`**Additional Items:**\n${remainingText}`)
    );
  }

  if (galleryEntries.length > 0) {
    container.addMediaGalleryComponents(
      new MediaGalleryBuilder().addItems(
        ...galleryEntries.map((entry) =>
          new MediaGalleryItemBuilder().setURL(entry.url).setDescription(entry.description)
        )
      )
    );
  }

  container.addSeparatorComponents(
    new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
  );

  const staffControls1 = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`vs_order:CONFIRMED:${order.orderNumber}`)
      .setLabel('Confirm')
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId(`vs_order:AWAITING_PAYMENT:${order.orderNumber}`)
      .setLabel('Awaiting Pay')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(`vs_order:PROCESSING:${order.orderNumber}`)
      .setLabel('Processing')
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId(`vs_order:COMPLETED:${order.orderNumber}`)
      .setLabel('Complete')
      .setStyle(ButtonStyle.Success)
  );

  const staffControls2 = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`vs_ticket:TRACK_ITEM:${order.orderNumber}`)
      .setLabel('Track / Add Item')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(`vs_order:CANCELLED:${order.orderNumber}`)
      .setLabel('Cancel Order')
      .setStyle(ButtonStyle.Danger),
    new ButtonBuilder()
      .setCustomId(`vs_ticket:CLOSE:${order.orderNumber}`)
      .setLabel('Close Ticket')
      .setStyle(ButtonStyle.Secondary)
  );

  container.addActionRowComponents(staffControls1, staffControls2);

  const staffRoleId = getCfg('staffRoleId');
  const staffPing = staffRoleId ? `<@&${staffRoleId}>` : 'Staff';
  container.addTextDisplayComponents(
    new TextDisplayBuilder().setContent(
      `-# ${staffPing} notified · Live synced with VortexShop Website · Use \`/track <item>\` anytime`
    )
  );
  return { container, files };
}

async function buildV2CompletionReceiptContainer({
  order,
  appliedSales = [],
  actorName = 'Staff',
  ticketChannelId,
  forBuyerDm = false,
  filePrefix = 'rcpt',
}) {
  const completedAt = order.completedAt || new Date().toISOString();
  const durationLabel = formatDurationCompact(order.createdAt, completedAt);
  const verifyCode = computeReceiptVerificationCode(order.orderNumber, order.createdAt);
  const customerMention = /^\d{15,22}$/.test(String(order.discordId || ''))
    ? `<@${order.discordId}> (${order.discordUsername})`
    : order.discordUsername;

  const container = new ContainerBuilder().setAccentColor(0x10b981);

  const itemLines = (order.items || []).map((item) => {
    const matched = findBestCatalogProduct(item.productName, item.productId);
    const sale = appliedSales.find(
      (s) =>
        s.productId === item.productId ||
        String(s.productName || '').toLowerCase() === String(item.productName || '').toLowerCase()
    );
    const soldBadge = sale
      ? ` · **+${sale.quantity} sold** (${matched ? (matched.stock <= 0 ? 'Sold Out' : `Stock left: \`${matched.stock}\``) : 'Synced'})`
      : matched
        ? ` · Total Sold: \`${matched.salesCount}\` · ${matched.stock <= 0 ? 'Sold Out' : `Stock: \`${matched.stock}\``}`
        : '';
    const linePrice =
      item.unitPriceCents > 0 ? formatCents(item.unitPriceCents * item.quantity) : 'Agreed Quote';
    return `• **${item.productName}** × \`${item.quantity}\` — **${linePrice}**${soldBadge}`;
  });

  const media = await collectOrderMediaGallery(
    order.items || [],
    `${filePrefix}_${String(order.orderNumber || 'order').replace(/[^a-zA-Z0-9]/g, '')}`
  );
  const safeOrderTag = String(order.orderNumber || 'order').replace(/[^a-zA-Z0-9_-]/g, '') || 'order';
  const receiptPngFilename = `VortexShop-Receipt-${safeOrderTag}.png`;
  const files = [...media.files];
  const galleryEntries = [];

  try {
    const pngBuffer = renderCompletionReceiptPngBuffer({
      order,
      appliedSales,
      actorName,
    });
    files.unshift(new AttachmentBuilder(pngBuffer, { name: receiptPngFilename }));
    galleryEntries.push({
      url: `attachment://${receiptPngFilename}`,
      description: `Official Receipt ${order.orderNumber} (${verifyCode})`,
    });
  } catch {
    // Fallback cleanly if PNG generation fails
  }

  for (const entry of media.entries) {
    if (galleryEntries.length < 4) {
      galleryEntries.push(entry);
    }
  }

  const heroMedia = media.entries[0] || galleryEntries[0];
  const paymentLine = order.paymentLabel
    ? `**Payment:** \`${order.paymentLabel}\`${
        order.expectedCryptoAmount && order.paymentAsset
          ? ` (\`${order.expectedCryptoAmount} ${order.paymentAsset}\`)`
          : ''
      }${order.paymentVerified ? ' · Verified' : ''}`
    : null;
  const txRefLine = order.paymentTxOrReference
    ? `**TX Ref:** \`${String(order.paymentTxOrReference).slice(0, 22)}${
        String(order.paymentTxOrReference).length > 22 ? '...' : ''
      }\`${order.paymentExplorerUrl ? ` · [Explorer](${order.paymentExplorerUrl})` : ''}`
    : null;

  const headerLines = [
    forBuyerDm
      ? `# VortexShop · Your Official Purchase Receipt`
      : `# VortexShop · Official Transaction Receipt`,
    ...(forBuyerDm ? ['Thank you for shopping with **VortexShop**! Here is your verified copy of your completed order receipt.'] : []),
    `**Receipt ID:** \`${verifyCode}\`  ·  **Order:** \`${order.orderNumber}\`  ·  **Status:** \`COMPLETED\``,
    `**Buyer:** ${customerMention}  ·  **Staff:** \`${actorName}\``,
    `**Completed In:** \`${durationLabel}\`  ·  **Total Paid:** ${
      order.totalCents > 0 ? `**${formatCents(order.totalCents)}**` : 'Verified Settlement'
    }`,
    ...(paymentLine ? [paymentLine] : []),
    ...(txRefLine ? [txRefLine] : []),
    ...(ticketChannelId && !forBuyerDm ? [`**Ticket:** <#${ticketChannelId}>`] : []),
  ];

  const headerBlock = headerLines.join('\n');

  if (heroMedia) {
    container.addSectionComponents(
      new SectionBuilder()
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(headerBlock))
        .setThumbnailAccessory(
          new ThumbnailBuilder().setURL(heroMedia.url).setDescription(`Receipt ${order.orderNumber}`)
        )
    );
  } else {
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(headerBlock));
  }

  container.addSeparatorComponents(
    new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
  );

  container.addTextDisplayComponents(
    new TextDisplayBuilder().setContent(
      ['### Itemized Summary & Catalog Sync', ...(itemLines.length > 0 ? itemLines : ['• Verified VortexShop Item'])].join('\n')
    )
  );

  if (galleryEntries.length > 0) {
    container.addMediaGalleryComponents(
      new MediaGalleryBuilder().addItems(
        ...galleryEntries.map((entry) =>
          new MediaGalleryItemBuilder().setURL(entry.url).setDescription(entry.description)
        )
      )
    );
  }

  const actionButtons = [];
  if (order.status === 'COMPLETED' && !order.orderNumber.includes('TEST')) {
    actionButtons.push(
      new ButtonBuilder()
        .setCustomId(`vs_vouch:OPEN:${order.orderNumber}`)
        .setLabel('Leave Review / Vouch')
        .setStyle(ButtonStyle.Primary)
    );
  }
  if (WEBSITE_URL) {
    actionButtons.push(
      new ButtonBuilder()
        .setLabel('Open Printable / PNG Receipt')
        .setStyle(ButtonStyle.Link)
        .setURL(`${WEBSITE_URL}/orders`)
    );
  }
  if (forBuyerDm && order.discordChannelUrl) {
    actionButtons.push(
      new ButtonBuilder()
        .setLabel('View Ticket Channel')
        .setStyle(ButtonStyle.Link)
        .setURL(order.discordChannelUrl)
    );
  }
  if (actionButtons.length > 0) {
    container.addActionRowComponents(new ActionRowBuilder().addComponents(...actionButtons));
  }

  container.addTextDisplayComponents(
    new TextDisplayBuilder().setContent(
      `-# Verified VortexShop Ledger · Issued ${new Date(completedAt).toUTCString()}`
    )
  );

  return { container, files };
}

function buildV2SetupPanelContainer() {
  const activeProducts = state.products.filter((p) => p.status !== 'unavailable').slice(0, 25);
  const activeCategories = state.categories.filter((c) => c.isEnabled);

  const container = new ContainerBuilder().setAccentColor(0x7c3aed);

  container.addTextDisplayComponents(
    new TextDisplayBuilder().setContent(
      [
        '# VortexShop — Holiday Purchase & Ticket Vault',
        'Merry Christmas! Pick any item below or type an item name to open a private order ticket with **live price, stock & image auto-tracking**.',
      ].join('\n')
    )
  );

  container.addSeparatorComponents(
    new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
  );

  const guideText = [
    '### How to Buy Stuff',
    '1. Choose an item from the **Quick-Buy Menu** below, **or** click **Buy / Type Item Name**.',
    '2. VortexShop Bot opens a private ticket channel and sends the **Item Name, Category, Price, Stock & Image** automatically.',
    '3. Staff confirm payment and deliver right inside your ticket — synced live with the website.',
    `-# **${activeProducts.length}** active items across **${activeCategories.length}** categories`,
  ].join('\n');

  if (WEBSITE_URL) {
    container.addSectionComponents(
      new SectionBuilder()
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(guideText))
        .setButtonAccessory(
          new ButtonBuilder()
            .setLabel('Open Storefront')
            .setStyle(ButtonStyle.Link)
            .setURL(WEBSITE_URL)
        )
    );
  } else {
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(guideText));
  }

  if (activeProducts.length > 0) {
    const select = new StringSelectMenuBuilder()
      .setCustomId('vs_select:QUICK_BUY')
      .setPlaceholder('Select an item to buy & open private ticket...')
      .addOptions(
        activeProducts.map((p) =>
          new StringSelectMenuOptionBuilder()
            .setLabel(p.name.slice(0, 100))
            .setDescription(
              `${p.categoryName || 'General'} · ${formatCents(p.priceCents)} · ${
                p.stock > 0 ? `${p.stock} in stock` : 'Out of stock'
              }`.slice(0, 100)
            )
            .setValue(p.id.slice(0, 100))
        )
      );
    container.addActionRowComponents(new ActionRowBuilder().addComponents(select));
  }

  container.addActionRowComponents(
    new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId('vs_support:OPEN_ITEM')
        .setLabel('Buy / Type Item Name')
        .setStyle(ButtonStyle.Primary),
      new ButtonBuilder()
        .setCustomId('vs_support:STOCK_PREVIEW')
        .setLabel('Browse Live Stock')
        .setStyle(ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId('vs_support:OPEN')
        .setLabel('General Support')
        .setStyle(ButtonStyle.Secondary)
    )
  );
  return container;
}

function buildV2StockPreviewContainer(query = '') {
  const matched = findCatalogMatches(query).slice(0, 8);
  const container = new ContainerBuilder().setAccentColor(0x3b82f6);

  if (matched.length === 0) {
    container.addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        query
          ? `## VortexShop Stock\nNo active catalog items matched **${query}**. Click **Buy / Type Item Name** to submit a custom item request.`
          : '## VortexShop Live Inventory\nNo active items have been synced yet. Sync or add items on your VortexShop website Admin Dashboard.'
      )
    );
    container.addActionRowComponents(
      new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId('vs_support:OPEN_ITEM')
          .setLabel('Request Custom Item Ticket')
          .setStyle(ButtonStyle.Primary)
      )
    );
    return container;
  }

  container.addTextDisplayComponents(
    new TextDisplayBuilder().setContent(
      query ? `# VortexShop Stock — "${query}"` : '# VortexShop Live Inventory'
    )
  );
  container.addSeparatorComponents(
    new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
  );

  for (const p of matched.slice(0, 5)) {
    const text = [
      `**${p.name}** (${p.categoryName || 'General'})`,
      `Price: **${formatCents(p.priceCents)}** · Stock: \`${p.stock}\` · ${
        p.stock > 0 ? 'In Stock' : 'Out of Stock'
      }`,
    ].join('\n');

    container.addSectionComponents(
      new SectionBuilder()
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(text))
        .setButtonAccessory(
          new ButtonBuilder()
            .setCustomId(`vs_quickbuy:${p.id}`)
            .setLabel('Buy Now')
            .setStyle(ButtonStyle.Primary)
        )
    );
  }

  if (matched.length > 5) {
    const more = matched
      .slice(5)
      .map((p) => `• **${p.name}** (${p.categoryName}) — ${formatCents(p.priceCents)}`)
      .join('\n');
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(more));
  }
  return container;
}

function buildOpenItemTicketModal(
  customId = 'vs_modal:OPEN_ITEM_TICKET',
  title = 'VortexShop — Buy / Track Item'
) {
  const modal = new ModalBuilder().setCustomId(customId).setTitle(title);

  const itemInput = new TextInputBuilder()
    .setCustomId('item_name')
    .setLabel('Item Name (auto-tracked from VortexShop)')
    .setPlaceholder('Type the exact or partial item name you want to buy...')
    .setStyle(TextInputStyle.Short)
    .setRequired(true)
    .setMaxLength(120);

  const qtyInput = new TextInputBuilder()
    .setCustomId('quantity')
    .setLabel('Quantity')
    .setPlaceholder('1')
    .setValue('1')
    .setStyle(TextInputStyle.Short)
    .setRequired(false)
    .setMaxLength(4);

  const noteInput = new TextInputBuilder()
    .setCustomId('notes')
    .setLabel('In-Game Username / Payment Note (Optional)')
    .setPlaceholder('e.g. IGN, payment method, or middleman request')
    .setStyle(TextInputStyle.Paragraph)
    .setRequired(false)
    .setMaxLength(350);

  modal.addComponents(
    new ActionRowBuilder().addComponents(itemInput),
    new ActionRowBuilder().addComponents(qtyInput),
    new ActionRowBuilder().addComponents(noteInput)
  );
  return modal;
}

function buildVouchModal(orderNumber = 'GENERAL') {
  const modal = new ModalBuilder()
    .setCustomId(`vs_modal:VOUCH:${orderNumber}`)
    .setTitle('VortexShop — Submit Buyer Vouch');

  const ratingInput = new TextInputBuilder()
    .setCustomId('rating')
    .setLabel('Star Rating (1 to 5)')
    .setValue('5')
    .setStyle(TextInputStyle.Short)
    .setRequired(true)
    .setMaxLength(1);

  const productInput = new TextInputBuilder()
    .setCustomId('product_name')
    .setLabel('Product Purchased')
    .setPlaceholder('Leave blank to auto-fill from order')
    .setStyle(TextInputStyle.Short)
    .setRequired(false)
    .setMaxLength(100);

  const commentInput = new TextInputBuilder()
    .setCustomId('comment')
    .setLabel('Your Review / Experience')
    .setPlaceholder('Fast delivery, legit items, trusted middleman...')
    .setStyle(TextInputStyle.Paragraph)
    .setRequired(true)
    .setMaxLength(400);

  modal.addComponents(
    new ActionRowBuilder().addComponents(ratingInput),
    new ActionRowBuilder().addComponents(productInput),
    new ActionRowBuilder().addComponents(commentInput)
  );
  return modal;
}

function buildSetupStockInteractiveMessage() {
  const stockAddedId = getCfg('stockAddedChannelId');
  const soldLogId = getCfg('soldLogChannelId');

  const container = new ContainerBuilder()
    .setAccentColor(0x7c3aed)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        [
          '# VortexShop — Stock & Sales Channel Setup',
          'Pick which Discord channels should receive automatic **Stock Added** alerts and **Sold Item** notifications.',
          `**Stock Added Channel:** ${stockAddedId ? `<#${stockAddedId}>` : '`Not set yet`'}`,
          `**Sold Items Channel:** ${soldLogId ? `<#${soldLogId}>` : '`Not set yet`'}`,
          '-# Or pass channels directly: `$setup-stock #stock-added #sold-items`',
        ].join('\n')
      )
    )
    .addSeparatorComponents(
      new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
    )
    .addActionRowComponents(
      new ActionRowBuilder().addComponents(
        new ChannelSelectMenuBuilder()
          .setCustomId('vs_cfg_select:stockAddedChannelId')
          .setPlaceholder('Select channel for Stock Added alerts...')
          .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
      )
    )
    .addActionRowComponents(
      new ActionRowBuilder().addComponents(
        new ChannelSelectMenuBuilder()
          .setCustomId('vs_cfg_select:soldLogChannelId')
          .setPlaceholder('Select channel for Sold Item announcements...')
          .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
      )
    );

  return container;
}

let autoTxTimerHandle = null;
let standaloneNextAutoTxAt = null;
let standaloneAutoTxBusy = false;
let lastStandaloneAutoTxMemberId = null;

function isStandaloneAutoTxEnabled() {
  if (typeof state.dynamicConfig?.autoTxEnabled === 'boolean') {
    return state.dynamicConfig.autoTxEnabled;
  }
  if (typeof state.remoteConfig?.autoTxEnabled === 'boolean') {
    return state.remoteConfig.autoTxEnabled;
  }
  return AUTO_TX_ENABLED;
}

function computeStandaloneAutoTxDelayMs() {
  const minMin = Math.max(1, Math.min(9, Math.round(getCfgNum('autoTxMinMinutes', AUTO_TX_MIN_MINUTES))));
  const maxMin = Math.max(minMin, Math.min(9, Math.round(getCfgNum('autoTxMaxMinutes', AUTO_TX_MAX_MINUTES))));
  const minMs = Math.max(45_000, minMin * 60_000);
  const rawMaxMs = minMin === maxMin ? minMs + 25_000 : maxMin * 60_000;
  const maxMs = Math.min(585_000, Math.max(minMs + 15_000, rawMaxMs));
  return Math.floor(minMs + Math.random() * (maxMs - minMs));
}

function scheduleNextStandaloneAutoTx() {
  if (autoTxTimerHandle) {
    clearTimeout(autoTxTimerHandle);
    autoTxTimerHandle = null;
  }
  standaloneNextAutoTxAt = null;
  if (!isStandaloneAutoTxEnabled()) return;

  const targetChannelId =
    getCfg('autoTxChannelId') ||
    getCfg('soldLogChannelId') ||
    getCfg('orderNotificationChannelId') ||
    getCfg('supportChannelId');
  if (!targetChannelId) return;

  const delayMs = computeStandaloneAutoTxDelayMs();
  standaloneNextAutoTxAt = Date.now() + delayMs;
  autoTxTimerHandle = setTimeout(() => {
    runStandaloneAutoTx({ triggeredBy: 'VortexAutoDesk' })
      .catch((err) => console.warn('[VortexBot] AutoTx warning:', err?.message || err))
      .finally(() => scheduleNextStandaloneAutoTx());
  }, delayMs);
}

async function runStandaloneAutoTx(opts = {}) {
  if (!client.isReady() || !WEBSITE_URL || !VORTEX_BRIDGE_SECRET) {
    return { ok: false, error: 'Website bridge or Discord bot client is not ready.' };
  }
  if (!opts.force && state.builtInBotOnline) {
    return { ok: false, error: 'Built-in website bot is handling scheduled runs.' };
  }
  if (standaloneAutoTxBusy) {
    return { ok: false, error: 'An automated transaction dispatch is already in progress.' };
  }
  const targetChannelId =
    opts.channelId ||
    getCfg('autoTxChannelId') ||
    getCfg('soldLogChannelId') ||
    getCfg('orderNotificationChannelId') ||
    getCfg('supportChannelId');
  if (!targetChannelId) {
    return { ok: false, error: 'Select a target channel first.' };
  }

  const guild = await getTargetGuild();
  if (!guild) return { ok: false, error: 'Target Discord server not found.' };
  const ch = await guild.channels.fetch(targetChannelId).catch(() => null);
  if (!ch || !ch.isTextBased()) {
    return { ok: false, error: 'Selected Discord channel is not reachable or text-based.' };
  }

  standaloneAutoTxBusy = true;
  try {
    const rawActor = opts.triggeredBy || 'VortexAutoDesk';
    const realisticDesks = [
      'VortexShop Escrow Desk',
      'Verified Trade Desk',
      'VortexShop Settlement',
    ];
    const actorName =
      rawActor === 'VortexAutoDesk'
        ? realisticDesks[Math.floor(Math.random() * realisticDesks.length)]
        : rawActor;
    const candidates = new Map();
    for (const m of guild.members.cache.values()) {
      if (!m.user.bot && !state.blacklistedDiscordIds.has(m.user.id)) {
        candidates.set(m.user.id, m.displayName || m.user.username);
      }
    }
    if (candidates.size < 5) {
      const fetched = await guild.members.fetch({ limit: 80 }).catch(() => null);
      if (fetched) {
        for (const m of fetched.values()) {
          if (!m.user.bot && !state.blacklistedDiscordIds.has(m.user.id)) {
            candidates.set(m.user.id, m.displayName || m.user.username);
          }
        }
      }
    }
    if ('messages' in ch) {
      const recent = await ch.messages.fetch({ limit: 30 }).catch(() => null);
      if (recent) {
        for (const msg of recent.values()) {
          if (!msg.author.bot && !state.blacklistedDiscordIds.has(msg.author.id)) {
            candidates.set(msg.author.id, msg.author.globalName || msg.author.username);
          }
        }
      }
    }
    const all = Array.from(candidates.entries()).map(([discordId, username]) => ({ discordId, username }));
    const pool =
      all.length > 1 && lastStandaloneAutoTxMemberId
        ? all.filter((m) => m.discordId !== lastStandaloneAutoTxMemberId)
        : all;
    const picked = pool[Math.floor(Math.random() * pool.length)] || {
      discordId: '',
      username: 'Verified Member',
    };
    if (picked.discordId) lastStandaloneAutoTxMemberId = picked.discordId;

    const res = await bridgeRequestDetailed('/api/bot-bridge/auto-tx/run', 'POST', {
      discordId: picked.discordId,
      discordUsername: picked.username,
      mode: 'AUTO',
    });
    if (!res.ok || !res.data?.ok) {
      return { ok: false, error: res.error || res.data?.error || 'Auto-tx bridge request failed.' };
    }

    const allowedMentions = picked.discordId ? { users: [picked.discordId] } : undefined;
    const memberMention = picked.discordId ? `<@${picked.discordId}>` : `**${picked.username}**`;

    if (res.data.type === 'PRODUCT_CRYPTO' && res.data.order) {
      if (Array.isArray(res.data.products)) {
        state.products = res.data.products;
      }
      state.dispatchedReceipts.add(res.data.order.orderNumber);
      const receiptBuilt = await buildV2CompletionReceiptContainer({
        order: res.data.order,
        appliedSales: res.data.appliedSales || [],
        actorName,
        forBuyerDm: false,
        filePrefix: 'autotx',
      });
      await ch.send({
        components: [receiptBuilt.container],
        files: receiptBuilt.files.length > 0 ? receiptBuilt.files : undefined,
        flags: MessageFlags.IsComponentsV2,
        allowedMentions,
      });
      await notifyItemSold(res.data.order, res.data.appliedSales || [], actorName, {
        skipChannelId: ch.id,
      }).catch(() => {});
      const itemText = (res.data.order.items || []).map((i) => `${i.productName} x${i.quantity}`).join(', ');
      return {
        ok: true,
        type: 'PRODUCT_CRYPTO',
        reference: res.data.order.orderNumber,
        memberUsername: picked.username,
        summary: `${itemText} (${res.data.order.expectedCryptoAmount || ''} ${res.data.order.paymentAsset || 'Crypto'}) · Mentioned ${memberMention}`,
      };
    }

    if (res.data.type === 'CRYPTO_EXCHANGE' && res.data.exchange) {
      const ex = res.data.exchange;
      const exBuilt = buildV2CryptoExchangeReceiptContainer({
        exchange: ex,
        actorName,
        sendChainLabel: res.data.sendChainLabel,
        receiveChainLabel: res.data.receiveChainLabel,
        forBuyerDm: false,
        filePrefix: 'autotx',
      });
      await ch.send({
        components: [exBuilt.container],
        files: exBuilt.files.length > 0 ? exBuilt.files : undefined,
        flags: MessageFlags.IsComponentsV2,
        allowedMentions,
      });

      const soldLogId = getCfg('soldLogChannelId');
      if (soldLogId && soldLogId !== ch.id) {
        const soldCh = await guild.channels.fetch(soldLogId).catch(() => null);
        if (soldCh && soldCh.isTextBased?.()) {
          const mirrorBuilt = buildV2CryptoExchangeReceiptContainer({
            exchange: ex,
            actorName,
            sendChainLabel: res.data.sendChainLabel,
            receiveChainLabel: res.data.receiveChainLabel,
            forBuyerDm: false,
            filePrefix: 'ex_sold',
          });
          await soldCh
            .send({
              components: [mirrorBuilt.container],
              files: mirrorBuilt.files.length > 0 ? mirrorBuilt.files : undefined,
              flags: MessageFlags.IsComponentsV2,
              allowedMentions,
            })
            .catch(() => {});
        }
      }

      return {
        ok: true,
        type: 'CRYPTO_EXCHANGE',
        reference: ex.exchangeNumber,
        memberUsername: picked.username,
        summary: `${formatCryptoPrecision(ex.sendAmount, ex.sendAsset)} ${ex.sendAsset} → ${formatCryptoPrecision(ex.receiveAmount, ex.receiveAsset)} ${ex.receiveAsset} (${Number(ex.serviceFeePercent).toFixed(2)}% fee) · Mentioned ${memberMention}`,
      };
    }

    return { ok: false, error: 'Unsupported auto-tx response.' };
  } finally {
    standaloneAutoTxBusy = false;
  }
}

function buildSetupAutoSenderDashboard(lastResultText = '') {
  const autoTxEnabled =
    typeof state.dynamicConfig?.autoTxEnabled === 'boolean'
      ? state.dynamicConfig.autoTxEnabled
      : typeof state.remoteConfig?.autoTxEnabled === 'boolean'
        ? state.remoteConfig.autoTxEnabled
        : AUTO_TX_ENABLED;
  const minMin = Math.max(1, Math.min(9, Math.round(getCfgNum('autoTxMinMinutes', AUTO_TX_MIN_MINUTES))));
  const maxMin = Math.max(minMin, Math.min(9, Math.round(getCfgNum('autoTxMaxMinutes', AUTO_TX_MAX_MINUTES))));
  const boundChId = state.dynamicConfig?.autoTxChannelId || state.remoteConfig?.autoTxChannelId || '';
  const effectiveChId =
    boundChId ||
    getCfg('soldLogChannelId') ||
    getCfg('orderNotificationChannelId') ||
    getCfg('supportChannelId') ||
    '';
  const inStockCount = (state.products || []).filter(
    (p) => p.status === 'available' && Number(p.stock) > 0 && Number(p.priceCents) > 0
  ).length;
  const etaSec =
    autoTxEnabled && standaloneNextAutoTxAt
      ? Math.max(0, Math.round((standaloneNextAutoTxAt - Date.now()) / 1000))
      : null;
  const etaLabel =
    autoTxEnabled && etaSec !== null
      ? `in \`${Math.floor(etaSec / 60)}m ${etaSec % 60}s\``
      : autoTxEnabled
        ? 'Pending channel binding'
        : 'Paused';

  const container = new ContainerBuilder()
    .setAccentColor(autoTxEnabled ? 0x10b981 : 0x7c3aed)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        [
          '# VortexShop · Auto Transaction Sender Dashboard',
          'Select a target channel below to bind it, enable the **< 10 minute** randomized loop, and **automatically send the first transaction receipt** right away (product auto-sold + crypto, or crypto swap + member mention).',
          '',
          `**Status:** ${autoTxEnabled ? '`ACTIVE (< 10m Random)`' : '`PAUSED`'}  ·  **Cadence:** \`${minMin}–${maxMin} min\` (< 10m cap)`,
          `**Target Channel:** ${boundChId ? `<#${boundChId}>` : effectiveChId ? `<#${effectiveChId}> *(fallback)*` : '`Not Selected Yet`'}`,
          `**In-Stock Items Ready:** \`${inStockCount}\`  ·  **Next Scheduled Drop:** ${etaLabel}`,
          ...(lastResultText ? ['', `**Last Dispatch:** ${lastResultText}`] : []),
        ].join('\n')
      )
    )
    .addSeparatorComponents(
      new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
    )
    .addActionRowComponents(
      new ActionRowBuilder().addComponents(
        new ChannelSelectMenuBuilder()
          .setCustomId('vs_cfg_select:autoTxChannelId')
          .setPlaceholder('Select channel (auto-binds & sends 1st transaction)...')
          .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
      )
    )
    .addActionRowComponents(
      new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId('vs_autosender:SEND_FIRST')
          .setLabel('Send First Transaction Now')
          .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
          .setCustomId('vs_autosender:TOGGLE')
          .setLabel(autoTxEnabled ? 'Pause Auto-Sender' : 'Enable Auto-Sender')
          .setStyle(autoTxEnabled ? ButtonStyle.Secondary : ButtonStyle.Primary)
      )
    );

  return container;
}

function buildMyOrdersContainer(discordId, username) {
  const myOrders = Object.values(state.orders)
    .filter((o) => o.discordId === discordId)
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

  const completed = myOrders.filter((o) => o.status === 'COMPLETED');
  const totalSpentCents = completed.reduce((sum, o) => sum + (Number(o.totalCents) || 0), 0);

  const container = new ContainerBuilder().setAccentColor(0x3b82f6);
  if (myOrders.length === 0) {
    container.addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        [
          `# VortexShop Orders — @${username}`,
          'You do not have any orders linked to this Discord account yet.',
          `Run \`/ticket\` or \`${COMMAND_PREFIX}ticket\` to open an order ticket.`,
        ].join('\n')
      )
    );
    return container;
  }

  const lines = myOrders.slice(0, 8).map((o) => {
    const itemsSummary = (o.items || []).map((i) => `${i.productName} ×${i.quantity}`).join(', ').slice(0, 60);
    const total = o.totalCents > 0 ? formatCents(o.totalCents) : 'Pending';
    const ch = o.discordChannelId ? ` · <#${o.discordChannelId}>` : '';
    return `• \`${o.orderNumber}\` — **${itemsSummary || 'Order'}** · ${total} · \`${o.status}\`${ch}`;
  });

  container.addTextDisplayComponents(
    new TextDisplayBuilder().setContent(
      [
        `# Your VortexShop Orders (${myOrders.length})`,
        `**Completed:** \`${completed.length}\` · **Lifetime Spend:** **${formatCents(totalSpentCents)}**`,
        '',
        ...lines,
      ].join('\n')
    )
  );
  return container;
}

function buildPointsContainer(discordId, username) {
  const profile = (state.userProfiles || []).find((p) => p.discordId === discordId);
  const myOrders = Object.values(state.orders).filter(
    (o) => o.discordId === discordId && o.status === 'COMPLETED'
  );
  const totalSpentCents = myOrders.reduce((s, o) => s + (Number(o.totalCents) || 0), 0);
  const estimatedPoints = profile?.loyaltyPoints ?? Math.floor(totalSpentCents / 100) * 10;
  const minSpenderCents = getCfgNum('bigSpenderMinCents', BIG_SPENDER_MIN_CENTS);
  const tier =
    totalSpentCents >= minSpenderCents
      ? 'Big Spender VIP'
      : myOrders.length >= 1
        ? 'Verified Buyer'
        : 'Explorer';

  return new ContainerBuilder()
    .setAccentColor(0x10b981)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        [
          `# VortexShop Rewards — @${username}`,
          `**Loyalty Points:** \`${estimatedPoints.toLocaleString()} pts\` (Worth **${formatCents(Math.floor(estimatedPoints / 100) * 100)}** credit)`,
          `**Buyer Tier:** \`${tier}\` · **Completed Orders:** \`${myOrders.length}\` · **Spend:** **${formatCents(totalSpentCents)}**`,
          ...(profile?.referralCode ? [`**Referral Code:** \`${profile.referralCode}\``] : []),
          ...(!profile
            ? ['', '-# Sign in on the website `/account` page and link Discord to sync live points.']
            : []),
        ].join('\n')
      )
    );
}

// ============================================================================
// DISCORD CLIENT & SLASH + PREFIX ($) COMMANDS
// ============================================================================
let client = createClientInstance(true);

function createClientInstance(enableMessageContent) {
  const intents = [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages,
  ];
  if (enableMessageContent) {
    intents.push(GatewayIntentBits.MessageContent);
  }
  return new Client({ intents });
}

function getSlashCommandsJson() {
  return [
    new SlashCommandBuilder()
      .setName('setup')
      .setDescription('Deploy the VortexShop Components V2 purchase & ticket panel (Staff only)')
      .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels),
    new SlashCommandBuilder()
      .setName('setup-stock')
      .setDescription('Configure Stock Added & Sold Items announcement channels (Staff only)')
      .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels)
      .addChannelOption((opt) =>
        opt
          .setName('stock_added')
          .setDescription('Channel for automatic stock-added announcements')
          .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
          .setRequired(false)
      )
      .addChannelOption((opt) =>
        opt
          .setName('sold_items')
          .setDescription('Channel for automatic sold-item notifications')
          .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
          .setRequired(false)
      ),
    new SlashCommandBuilder()
      .setName('setup-autosender')
      .setDescription('Drop Auto-Sender dashboard: pick channel & auto-send first transaction (<10m loop)')
      .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels)
      .addChannelOption((opt) =>
        opt
          .setName('channel')
          .setDescription('Target Discord channel (binds & auto-sends the first transaction immediately)')
          .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
          .setRequired(false)
      ),
    new SlashCommandBuilder()
      .setName('ticket')
      .setDescription('Open a private ticket and auto-track an item from VortexShop')
      .addStringOption((opt) =>
        opt
          .setName('item')
          .setDescription('Type the item name to automatically send price, stock & image')
          .setAutocomplete(true)
          .setRequired(false)
      )
      .addIntegerOption((opt) =>
        opt
          .setName('quantity')
          .setDescription('Quantity requested (default: 1)')
          .setMinValue(1)
          .setMaxValue(99)
          .setRequired(false)
      )
      .addStringOption((opt) =>
        opt
          .setName('note')
          .setDescription('Optional note or payment preference')
          .setRequired(false)
      ),
    new SlashCommandBuilder()
      .setName('track')
      .setDescription('Auto-track and post an item card (name, price, stock & image) into this channel')
      .addStringOption((opt) =>
        opt
          .setName('item')
          .setDescription('Name of the item to track')
          .setAutocomplete(true)
          .setRequired(true)
      )
      .addIntegerOption((opt) =>
        opt
          .setName('quantity')
          .setDescription('Quantity (default: 1)')
          .setMinValue(1)
          .setMaxValue(99)
          .setRequired(false)
      ),
    new SlashCommandBuilder()
      .setName('order')
      .setDescription('View VortexShop order details by Order ID')
      .addStringOption((opt) =>
        opt
          .setName('order_id')
          .setDescription('Order ID such as #VS-1024 or VS-1024')
          .setRequired(true)
      ),
    new SlashCommandBuilder()
      .setName('myorders')
      .setDescription('Check your recent VortexShop orders and lifetime spend'),
    new SlashCommandBuilder()
      .setName('points')
      .setDescription('Check your VortexShop loyalty points, VIP tier & referral code'),
    new SlashCommandBuilder()
      .setName('vouch')
      .setDescription('Submit a verified buyer review / vouch into #vouches')
      .addIntegerOption((opt) =>
        opt
          .setName('rating')
          .setDescription('Star rating (1 to 5)')
          .setMinValue(1)
          .setMaxValue(5)
          .setRequired(true)
      )
      .addStringOption((opt) =>
        opt
          .setName('comment')
          .setDescription('Your review comment')
          .setRequired(true)
      )
      .addStringOption((opt) =>
        opt
          .setName('order_id')
          .setDescription('Optional Order ID (e.g. #VS-1024)')
          .setRequired(false)
      ),
    new SlashCommandBuilder()
      .setName('stock')
      .setDescription('Check live product availability and price in VortexShop')
      .addStringOption((opt) =>
        opt
          .setName('query')
          .setDescription('Product name or category to check')
          .setRequired(false)
      ),
    new SlashCommandBuilder()
      .setName('drop')
      .setDescription('Post a promo drop or new release alert into announcements (Staff only)')
      .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels)
      .addStringOption((opt) =>
        opt.setName('title').setDescription('Headline for the promo drop').setRequired(true)
      )
      .addStringOption((opt) =>
        opt.setName('message').setDescription('Promo description').setRequired(false)
      )
      .addStringOption((opt) =>
        opt.setName('promo_code').setDescription('Optional discount promo code').setRequired(false)
      )
      .addStringOption((opt) =>
        opt
          .setName('item')
          .setDescription('Optional featured item to highlight')
          .setAutocomplete(true)
          .setRequired(false)
      ),
    new SlashCommandBuilder()
      .setName('giveaway')
      .setDescription('Start an interactive timed giveaway in Discord (Staff only)')
      .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels)
      .addStringOption((opt) =>
        opt.setName('prize').setDescription('Prize to give away').setRequired(true)
      )
      .addIntegerOption((opt) =>
        opt
          .setName('minutes')
          .setDescription('Duration in minutes (default: 60)')
          .setMinValue(1)
          .setMaxValue(10080)
          .setRequired(false)
      )
      .addIntegerOption((opt) =>
        opt
          .setName('winners')
          .setDescription('Number of winners (default: 1)')
          .setMinValue(1)
          .setMaxValue(10)
          .setRequired(false)
      ),
    new SlashCommandBuilder()
      .setName('flashsale')
      .setDescription('Launch a timed flash sale on a catalog item (Staff only)')
      .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels)
      .addStringOption((opt) =>
        opt
          .setName('item')
          .setDescription('Product to discount')
          .setAutocomplete(true)
          .setRequired(true)
      )
      .addIntegerOption((opt) =>
        opt
          .setName('discount_percent')
          .setDescription('Discount percentage (e.g. 20)')
          .setMinValue(5)
          .setMaxValue(90)
          .setRequired(true)
      )
      .addIntegerOption((opt) =>
        opt
          .setName('minutes')
          .setDescription('Duration in minutes (default: 30)')
          .setMinValue(1)
          .setMaxValue(1440)
          .setRequired(false)
      ),
    new SlashCommandBuilder()
      .setName('help')
      .setDescription('Display all available VortexShop Bot commands'),
    new SlashCommandBuilder()
      .setName('close')
      .setDescription('Archive transcript and close the current VortexShop ticket channel'),
    new SlashCommandBuilder()
      .setName('addstaff')
      .setDescription('Add an authorized staff member to this ticket (Staff only)')
      .addUserOption((opt) =>
        opt.setName('member').setDescription('Staff member to add').setRequired(true)
      ),
    new SlashCommandBuilder()
      .setName('remove')
      .setDescription('Remove a member from this ticket channel (Staff only)')
      .addUserOption((opt) =>
        opt.setName('member').setDescription('Member to remove').setRequired(true)
      ),
    new SlashCommandBuilder()
      .setName('status')
      .setDescription('Inspect VortexShop Bot connection & catalog sync telemetry (Staff only)'),
    new SlashCommandBuilder()
      .setName('exchange')
      .setDescription('Swap crypto with live auto-generated service fee & private swap ticket')
      .addStringOption((opt) =>
        opt
          .setName('from_asset')
          .setDescription('Coin you are sending')
          .addChoices(
            { name: 'USDT (Tether)', value: 'USDT' },
            { name: 'BTC (Bitcoin)', value: 'BTC' },
            { name: 'ETH (Ethereum)', value: 'ETH' },
            { name: 'SOL (Solana)', value: 'SOL' },
            { name: 'BNB (BNB Smart Chain)', value: 'BNB' },
            { name: 'TRX (Tron)', value: 'TRX' },
            { name: 'POL (Polygon)', value: 'POL' },
            { name: 'HYPE (HyperEVM)', value: 'HYPE' }
          )
          .setRequired(true)
      )
      .addStringOption((opt) =>
        opt
          .setName('to_asset')
          .setDescription('Coin you want to receive')
          .addChoices(
            { name: 'USDT (Tether)', value: 'USDT' },
            { name: 'BTC (Bitcoin)', value: 'BTC' },
            { name: 'ETH (Ethereum)', value: 'ETH' },
            { name: 'SOL (Solana)', value: 'SOL' },
            { name: 'BNB (BNB Smart Chain)', value: 'BNB' },
            { name: 'TRX (Tron)', value: 'TRX' },
            { name: 'POL (Polygon)', value: 'POL' },
            { name: 'HYPE (HyperEVM)', value: 'HYPE' }
          )
          .setRequired(true)
      )
      .addNumberOption((opt) =>
        opt
          .setName('amount')
          .setDescription('Amount to swap (up to $250,000 USD value)')
          .setMinValue(0.0001)
          .setMaxValue(100000000)
          .setRequired(true)
      )
      .addStringOption((opt) =>
        opt
          .setName('amount_type')
          .setDescription('Interpret amount as USD value (e.g. 225000) or Coin units')
          .addChoices(
            { name: 'USD Value (e.g. 225000 = $225K)', value: 'USD' },
            { name: 'Coin Units (e.g. 2.5 BTC)', value: 'COIN' }
          )
          .setRequired(false)
      )
      .addStringOption((opt) =>
        opt
          .setName('from_network')
          .setDescription('Optional source network (defaults automatically)')
          .addChoices(
            { name: 'BNB Smart Chain (BEP-20)', value: 'CRYPTO_BNB' },
            { name: 'Ethereum (ERC-20)', value: 'CRYPTO_ETH' },
            { name: 'Solana (SPL)', value: 'CRYPTO_SOL' },
            { name: 'Bitcoin (Mainnet)', value: 'CRYPTO_BTC' },
            { name: 'Tron (TRC-20)', value: 'CRYPTO_TRX' },
            { name: 'Polygon (PoS)', value: 'CRYPTO_POL' },
            { name: 'Hyperliquid (HyperEVM)', value: 'CRYPTO_HYPE' }
          )
          .setRequired(false)
      )
      .addStringOption((opt) =>
        opt
          .setName('to_network')
          .setDescription('Optional destination network (defaults automatically)')
          .addChoices(
            { name: 'BNB Smart Chain (BEP-20)', value: 'CRYPTO_BNB' },
            { name: 'Ethereum (ERC-20)', value: 'CRYPTO_ETH' },
            { name: 'Solana (SPL)', value: 'CRYPTO_SOL' },
            { name: 'Bitcoin (Mainnet)', value: 'CRYPTO_BTC' },
            { name: 'Tron (TRC-20)', value: 'CRYPTO_TRX' },
            { name: 'Polygon (PoS)', value: 'CRYPTO_POL' },
            { name: 'Hyperliquid (HyperEVM)', value: 'CRYPTO_HYPE' }
          )
          .setRequired(false)
      )
      .addStringOption((opt) =>
        opt
          .setName('payout_address')
          .setDescription('Optional destination wallet to open private swap ticket immediately')
          .setRequired(false)
      )
      .addStringOption((opt) =>
        opt
          .setName('tx_hash')
          .setDescription('Optional deposit TX hash if you already sent funds')
          .setRequired(false)
      ),
  ].map((c) => c.toJSON());
}

function isStaffMember(member) {
  if (!member) return false;
  const staffRoleId = getCfg('staffRoleId');
  if (staffRoleId && member.roles?.cache?.has(staffRoleId)) return true;
  if (member.permissions?.has(PermissionFlagsBits.ManageChannels)) return true;
  if (member.permissions?.has(PermissionFlagsBits.Administrator)) return true;
  return false;
}

function isStaffInteraction(interaction) {
  return isStaffMember(interaction.member);
}

async function getTargetGuild() {
  if (GUILD_ID) {
    const cached = client.guilds.cache.get(GUILD_ID);
    if (cached) return cached;
    return await client.guilds.fetch(GUILD_ID).catch(() => null);
  }
  return client.guilds.cache.first() || null;
}

function createOrderFromDiscordItem({ discordId, discordUsername, itemName, productId, quantity }) {
  const now = new Date().toISOString();
  const orderNumber = `#VS-${Math.floor(1000 + Math.random() * 9000)}`;
  const orderId = `ord_dc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const matched = findBestCatalogProduct(itemName, productId);
  const qty = Math.max(1, Math.min(99, Math.floor(quantity || 1)));
  const unitPrice = matched?.priceCents ?? 0;
  const total = unitPrice * qty;

  return {
    id: orderId,
    orderNumber,
    userId: `discord_${discordId}`,
    customerName: discordUsername,
    discordId,
    discordUsername,
    idempotencyKey: `dc_${orderId}`,
    items: [
      {
        productId: matched?.id || 'custom_request',
        productName: matched?.name || itemName.trim(),
        categoryName: matched?.categoryName || 'Ticket Request',
        imageUrl: matched?.primaryImageUrl || '',
        unitPriceCents: unitPrice,
        quantity: qty,
      },
    ],
    subtotalCents: total,
    totalCents: total,
    status: 'PENDING',
    paymentStatus: 'UNPAID',
    ticketStatus: 'CREATING',
    createdAt: now,
    updatedAt: now,
  };
}

async function createPurchaseTicket(order, buyerNote, syncOrderCreationBack = true) {
  const cleanBuyerId = String(order.discordId || '').trim();
  if (cleanBuyerId && state.blacklistedDiscordIds.has(cleanBuyerId)) {
    return {
      ticketStatus: 'FAILED',
      note: 'This Discord ID is blacklisted by Anti-Scam Guard and cannot open purchase tickets.',
    };
  }

  const enrichedItems = (order.items || []).map((item) => {
    const matched = findBestCatalogProduct(item.productName, item.productId);
    if (!matched) return item;
    return {
      productId: matched.id,
      productName: matched.name,
      categoryName: matched.categoryName,
      imageUrl: item.imageUrl || matched.primaryImageUrl || '',
      unitPriceCents: item.unitPriceCents > 0 ? item.unitPriceCents : matched.priceCents,
      quantity: item.quantity,
    };
  });

  const recomputedTotal =
    order.totalCents > 0
      ? order.totalCents
      : enrichedItems.reduce((sum, i) => sum + i.unitPriceCents * i.quantity, 0);

  const enrichedOrder = {
    ...order,
    items: enrichedItems,
    subtotalCents: order.subtotalCents > 0 ? order.subtotalCents : recomputedTotal,
    totalCents: recomputedTotal,
  };

  state.orders[enrichedOrder.orderNumber] = enrichedOrder;
  state.dispatchedOrderNumbers.add(enrichedOrder.orderNumber);
  saveLocalState();

  const guild = await getTargetGuild();
  if (!guild) {
    return { ticketStatus: 'FAILED', note: 'Target Discord guild not found. Check GUILD_ID in .env.' };
  }

  try {
    const overwrites = [
      { id: guild.roles.everyone.id, deny: [PermissionFlagsBits.ViewChannel] },
    ];
    if (/^\d{15,22}$/.test(String(enrichedOrder.discordId || ''))) {
      overwrites.push({
        id: enrichedOrder.discordId,
        allow: [
          PermissionFlagsBits.ViewChannel,
          PermissionFlagsBits.SendMessages,
          PermissionFlagsBits.ReadMessageHistory,
        ],
      });
    }
    const staffRoleId = getCfg('staffRoleId');
    if (staffRoleId) {
      overwrites.push({
        id: staffRoleId,
        allow: [
          PermissionFlagsBits.ViewChannel,
          PermissionFlagsBits.SendMessages,
          PermissionFlagsBits.ReadMessageHistory,
          PermissionFlagsBits.ManageMessages,
        ],
      });
    }

    const channelSlug = enrichedOrder.orderNumber.replace('#', '').toLowerCase();
    const channel = await guild.channels.create({
      name: `ticket-${channelSlug}`,
      type: ChannelType.GuildText,
      parent: getCfg('ticketCategoryId') || undefined,
      topic: `VortexShop Order ${enrichedOrder.orderNumber} | Item: ${enrichedItems[0]?.productName || 'Order'} | Customer: ${enrichedOrder.discordUsername}`,
      permissionOverwrites: overwrites,
    });

    const v2Ticket = await buildV2PurchaseTicketContainer({
      order: enrichedOrder,
      items: enrichedItems,
      buyerNote,
    });

    await channel.send({
      components: [v2Ticket.container],
      files: v2Ticket.files.length > 0 ? v2Ticket.files : undefined,
      flags: MessageFlags.IsComponentsV2,
    });

    const channelUrl = `https://discord.com/channels/${guild.id}/${channel.id}`;
    enrichedOrder.ticketStatus = 'OPEN';
    enrichedOrder.discordChannelId = channel.id;
    enrichedOrder.discordChannelUrl = channelUrl;
    state.orders[enrichedOrder.orderNumber] = enrichedOrder;
    state.ticketActivity[channel.id] = {
      channelId: channel.id,
      orderNumber: enrichedOrder.orderNumber,
      buyerDiscordId: enrichedOrder.discordId,
      lastMessageAt: new Date().toISOString(),
    };
    saveLocalState();

    await sendNotificationChannelOrderCard({
      guild,
      order: enrichedOrder,
      items: enrichedItems,
      ticketChannelId: channel.id,
      mode: 'CREATED',
    });

    if (syncOrderCreationBack) {
      await bridgeRequest('/api/bot-bridge/order-created', 'POST', { order: enrichedOrder });
    } else {
      await bridgeRequest('/api/bot-bridge/ticket-created', 'POST', {
        orderNumber: enrichedOrder.orderNumber,
        channelId: channel.id,
        channelUrl,
      });
    }

    return {
      channelId: channel.id,
      channelUrl,
      ticketStatus: 'OPEN',
      note: 'Private Discord purchase ticket created.',
    };
  } catch (err) {
    return {
      ticketStatus: 'FAILED',
      note: err instanceof Error ? err.message : 'Ticket channel creation failed.',
    };
  }
}

async function sendNotificationChannelOrderCard({
  guild,
  order,
  items = [],
  ticketChannelId,
  mode = 'CREATED',
  appliedSales = [],
  actorName,
}) {
  const notifChannelId = getCfg('orderNotificationChannelId');
  if (!notifChannelId) return false;
  const targetGuild = guild || (await getTargetGuild());
  if (!targetGuild) return false;

  const notifChannel = await targetGuild.channels
    .fetch(notifChannelId)
    .catch(() => null);
  if (!notifChannel || !notifChannel.isTextBased()) return false;

  if (mode === 'COMPLETED') {
    const receiptBuilt = await buildV2CompletionReceiptContainer({
      order,
      appliedSales,
      actorName: actorName || 'Staff',
      ticketChannelId,
      forBuyerDm: false,
      filePrefix: 'notif_rcpt',
    });
    return await notifChannel
      .send({
        components: [receiptBuilt.container],
        files: receiptBuilt.files.length > 0 ? receiptBuilt.files : undefined,
        flags: MessageFlags.IsComponentsV2,
      })
      .then(() => true)
      .catch(() => false);
  }

  const customerMention = /^\d{15,22}$/.test(String(order.discordId || ''))
    ? `<@${order.discordId}>`
    : order.discordUsername;

  const media = await collectOrderMediaGallery(
    items,
    `notif_${mode.toLowerCase()}_${String(order.orderNumber || 'order')}`
  );

  const itemSummary = items
    .map((i) => `${i.productName} × ${i.quantity}`)
    .join(', ')
    .slice(0, 240);

  const notifContainer = new ContainerBuilder().setAccentColor(0x7c3aed);

  const notifLines = [
    `### New Purchase Ticket \`${order.orderNumber}\``,
    `**Customer:** ${customerMention}`,
    `**Items:** ${itemSummary || 'Ticket Item'}`,
    `**Payment:** \`${
      order.paymentMethod === 'OTHER_PAYMENT'
        ? 'Other Payment (Custom)'
        : order.paymentLabel || 'Crypto / Ticket'
    }\` · **Policy:** \`Buyer Pays First\``,
    ...(order.paymentMethod === 'OTHER_PAYMENT' && order.paymentDescription
      ? [`**Payment Note:** ${String(order.paymentDescription).slice(0, 180)}`]
      : []),
    `**Total:** ${
      order.totalCents > 0 ? `**${formatCents(order.totalCents)}**` : 'Pending Quote'
    }${ticketChannelId ? `  ·  **Channel:** <#${ticketChannelId}>` : ''}`,
  ];

  const heroMedia = media.entries[0];
  if (heroMedia) {
    notifContainer.addSectionComponents(
      new SectionBuilder()
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(notifLines.join('\n')))
        .setThumbnailAccessory(
          new ThumbnailBuilder().setURL(heroMedia.url).setDescription(heroMedia.description)
        )
    );
    notifContainer.addMediaGalleryComponents(
      new MediaGalleryBuilder().addItems(
        ...media.entries.map((entry) =>
          new MediaGalleryItemBuilder().setURL(entry.url).setDescription(entry.description)
        )
      )
    );
  } else {
    notifContainer.addTextDisplayComponents(
      new TextDisplayBuilder().setContent(notifLines.join('\n'))
    );
  }

  return await notifChannel
    .send({
      components: [notifContainer],
      files: media.files.length > 0 ? media.files : undefined,
      flags: MessageFlags.IsComponentsV2,
    })
    .then(() => true)
    .catch(() => false);
}

async function sendBuyerReceiptDM({ order, appliedSales = [], actorName = 'Staff' }) {
  const discordUserId = String(order?.discordId || '').trim();
  if (!/^\d{15,22}$/.test(discordUserId)) {
    return { sent: false, reason: 'No Discord user ID linked to order.' };
  }
  try {
    const buyerUser = await client.users.fetch(discordUserId);
    if (!buyerUser) {
      return { sent: false, reason: 'Discord buyer user not found.' };
    }
    const dmBuilt = await buildV2CompletionReceiptContainer({
      order,
      appliedSales,
      actorName,
      forBuyerDm: true,
      filePrefix: 'dm_rcpt',
    });
    await buyerUser.send({
      components: [dmBuilt.container],
      files: dmBuilt.files.length > 0 ? dmBuilt.files : undefined,
      flags: MessageFlags.IsComponentsV2,
    });
    return { sent: true };
  } catch (err) {
    return {
      sent: false,
      reason: err instanceof Error ? err.message : 'Buyer has DMs disabled.',
    };
  }
}

async function notifyStockAdded(entries = []) {
  if (!entries.length || !client.isReady()) return false;
  const targetChannelIds = Array.from(
    new Set(
      [getCfg('stockAddedChannelId'), getCfg('autoTxChannelId')].filter(
        (id) => Boolean(id && /^\d{15,22}$/.test(String(id)))
      )
    )
  );
  if (targetChannelIds.length === 0) return false;
  const guild = await getTargetGuild();
  if (!guild) return false;

  let sentAny = false;
  for (const channelId of targetChannelIds) {
    const ch = await guild.channels.fetch(channelId).catch(() => null);
    if (!ch || !ch.isTextBased?.()) continue;

    for (const entry of entries.slice(0, 6)) {
      const { product, addedQty, previousStock, isNewProduct } = entry;
      const container = new ContainerBuilder().setAccentColor(0x10b981);
      const media = product.primaryImageUrl
        ? await prepareDiscordMedia(product.primaryImageUrl, `stock_${String(product.id).slice(0, 12)}`)
        : null;
      const files = media?.file ? [media.file] : [];

      const headline = isNewProduct
        ? `### New Product Posted: ${product.name}`
        : `### Stock Replenished: ${product.name}`;
      const bodyLines = [
        headline,
        `**Category:** ${product.categoryName || 'General'}  ·  **Price:** **${formatCents(product.priceCents)}**`,
        `**Added:** \`+${addedQty}\` unit(s) (was \`${previousStock}\`)  ·  **Live Stock:** \`${product.stock}\` available`,
      ];

      if (media) {
        container.addSectionComponents(
          new SectionBuilder()
            .addTextDisplayComponents(new TextDisplayBuilder().setContent(bodyLines.join('\n')))
            .setThumbnailAccessory(new ThumbnailBuilder().setURL(media.url).setDescription(product.name))
        );
      } else {
        container.addTextDisplayComponents(new TextDisplayBuilder().setContent(bodyLines.join('\n')));
      }

      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(`vs_quickbuy:${product.id}`)
          .setLabel('Buy Now (Open Ticket)')
          .setStyle(ButtonStyle.Primary)
      );
      if (WEBSITE_URL && product.slug) {
        row.addComponents(
          new ButtonBuilder()
            .setLabel('View on Storefront')
            .setStyle(ButtonStyle.Link)
            .setURL(`${WEBSITE_URL}/product/${product.slug}`)
        );
      }
      container.addActionRowComponents(row);

      await ch
        .send({
          components: [container],
          files: files.length > 0 ? files : undefined,
          flags: MessageFlags.IsComponentsV2,
        })
        .then(() => {
          sentAny = true;
        })
        .catch(() => {});
    }
  }
  return sentAny;
}

async function notifyItemSold(order, appliedSales = [], actorName = 'Staff', opts = {}) {
  if (!order || !client.isReady()) return false;
  const targetChannelIds = Array.from(
    new Set(
      [getCfg('soldLogChannelId'), getCfg('autoTxChannelId')].filter(
        (id) => Boolean(id && /^\d{15,22}$/.test(String(id)) && id !== opts?.skipChannelId)
      )
    )
  );
  if (targetChannelIds.length === 0) return false;
  const guild = await getTargetGuild();
  if (!guild) return false;

  const allowedMentions = /^\d{15,22}$/.test(String(order.discordId || ''))
    ? { users: [String(order.discordId)] }
    : undefined;

  let sentAny = false;
  for (const channelId of targetChannelIds) {
    const ch = await guild.channels.fetch(channelId).catch(() => null);
    if (!ch || !ch.isTextBased?.()) continue;

    const receiptBuilt = await buildV2CompletionReceiptContainer({
      order,
      appliedSales,
      actorName,
      ticketChannelId: order.discordChannelId,
      forBuyerDm: false,
      filePrefix: 'sold_rcpt',
    });

    await ch
      .send({
        components: [receiptBuilt.container],
        files: receiptBuilt.files.length > 0 ? receiptBuilt.files : undefined,
        flags: MessageFlags.IsComponentsV2,
        allowedMentions,
      })
      .then(() => {
        sentAny = true;
      })
      .catch(() => {});
  }
  return sentAny;
}

async function archiveTicketTranscript(channel, order, closedBy) {
  if (!channel || !client.isReady()) return false;
  if (state.ticketActivity[channel.id]) {
    delete state.ticketActivity[channel.id];
    saveLocalState();
  }
  const targetChannelId = getCfg('transcriptChannelId') || getCfg('orderNotificationChannelId');
  if (!targetChannelId) return false;

  const messages = await channel.messages.fetch({ limit: 100 }).catch(() => null);
  if (!messages) return false;

  const sorted = Array.from(messages.values()).sort((a, b) => a.createdTimestamp - b.createdTimestamp);
  const lines = [
    '========================================================================',
    'VORTEXSHOP TICKET TRANSCRIPT',
    `Channel: #${channel.name} (${channel.id})`,
    `Order: ${order ? `${order.orderNumber} (${order.status})` : 'Support Ticket'}`,
    `Customer: ${order ? `${order.discordUsername} (${order.discordId})` : 'N/A'}`,
    `Closed By: ${closedBy}`,
    `Archived At: ${new Date().toUTCString()}`,
    `Messages Captured: ${sorted.length}`,
    '========================================================================',
    '',
  ];

  for (const msg of sorted) {
    const ts = new Date(msg.createdTimestamp).toISOString().replace('T', ' ').slice(0, 19);
    const author = `${msg.author.username}${msg.author.bot ? ' [BOT]' : ''}`;
    const bodyParts = [];
    if (msg.content?.trim()) bodyParts.push(msg.content.trim());
    if (msg.attachments.size > 0) {
      bodyParts.push(
        `[Attachments: ${Array.from(msg.attachments.values())
          .map((a) => a.url)
          .join(', ')}]`
      );
    }
    if (msg.embeds.length > 0) {
      bodyParts.push(
        `[Embed: ${msg.embeds
          .map((e) => e.title || e.description || '')
          .filter(Boolean)
          .join(' | ')}]`
      );
    }
    lines.push(`[${ts} UTC] ${author}: ${bodyParts.join(' ') || '[Interactive V2 Card]'}`);
  }

  const transcriptBuffer = Buffer.from(lines.join('\n'), 'utf8');
  const fileAttachment = new AttachmentBuilder(transcriptBuffer, {
    name: `transcript-${channel.name}.txt`,
  });

  const guild = await getTargetGuild();
  const logCh = await guild?.channels.fetch(targetChannelId).catch(() => null);
  if (logCh && logCh.isTextBased()) {
    const summary = new ContainerBuilder()
      .setAccentColor(0x64748b)
      .addTextDisplayComponents(
        new TextDisplayBuilder().setContent(
          [
            `### Ticket Transcript Saved · \`#${channel.name}\``,
            `**Order:** ${order ? `\`${order.orderNumber}\` (${order.status})` : 'Support Ticket'}`,
            `**Closed By:** \`${closedBy}\` · **Messages:** \`${sorted.length}\``,
          ].join('\n')
        )
      );
    await logCh
      .send({
        components: [summary],
        files: [fileAttachment],
        flags: MessageFlags.IsComponentsV2,
      })
      .catch(() => {});
  }

  if (order?.discordId && /^\d{15,22}$/.test(order.discordId)) {
    const buyer = await client.users.fetch(order.discordId).catch(() => null);
    if (buyer) {
      await buyer
        .send({
          content: `Transcript copy for VortexShop ticket **#${channel.name}** (${order.orderNumber}).`,
          files: [
            new AttachmentBuilder(transcriptBuffer, { name: `transcript-${channel.name}.txt` }),
          ],
        })
        .catch(() => {});
    }
  }
  return true;
}

async function postVouchToChannel(vouch, avatarUrl, syncBack = true) {
  state.vouches.unshift(vouch);
  if (state.vouches.length > 100) state.vouches = state.vouches.slice(0, 100);
  saveLocalState();
  if (syncBack) {
    await bridgeRequest('/api/bot-bridge/vouch', 'POST', { vouch });
  }

  const channelId = getCfg('vouchChannelId');
  if (!channelId || !client.isReady()) return false;
  const guild = await getTargetGuild();
  const ch = await guild?.channels.fetch(channelId).catch(() => null);
  if (!ch || !ch.isTextBased()) return false;

  const stars = '★'.repeat(Math.min(5, Math.max(1, vouch.rating))) + '☆'.repeat(Math.max(0, 5 - vouch.rating));
  const buyerTag =
    vouch.discordId && /^\d{15,22}$/.test(vouch.discordId)
      ? `<@${vouch.discordId}>`
      : `**${vouch.authorName}**`;

  const container = new ContainerBuilder().setAccentColor(0x10b981);
  const content = [
    `### Verified Buyer Vouch · ${stars} (${vouch.rating}/5)`,
    `> "${vouch.comment}"`,
    '',
    `**Buyer:** ${buyerTag}  ·  **Item:** ${vouch.productName}`,
    `**Order:** \`${vouch.orderNumber}\`  ·  **Source:** \`${String(vouch.source || 'discord').toUpperCase()}\``,
  ].join('\n');

  if (avatarUrl && avatarUrl.startsWith('https://')) {
    container.addSectionComponents(
      new SectionBuilder()
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(content))
        .setThumbnailAccessory(new ThumbnailBuilder().setURL(avatarUrl).setDescription(vouch.authorName))
    );
  } else {
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(content));
  }

  await ch
    .send({
      components: [container],
      flags: MessageFlags.IsComponentsV2,
    })
    .catch(() => {});
  return true;
}

async function sendRestockDmAlerts(product, discordIds = []) {
  if (!client.isReady() || !discordIds.length) return 0;
  let sentCount = 0;
  const uniqueIds = Array.from(new Set(discordIds.filter((id) => /^\d{15,22}$/.test(id))));

  for (const discordId of uniqueIds) {
    try {
      const user = await client.users.fetch(discordId);
      if (!user) continue;
      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(`vs_quickbuy:${product.id}`)
          .setLabel('Open Ticket to Buy')
          .setStyle(ButtonStyle.Primary)
      );
      if (WEBSITE_URL && product.slug) {
        row.addComponents(
          new ButtonBuilder()
            .setLabel('View Product')
            .setStyle(ButtonStyle.Link)
            .setURL(`${WEBSITE_URL}/product/${product.slug}`)
        );
      }
      const container = new ContainerBuilder()
        .setAccentColor(0x7c3aed)
        .addTextDisplayComponents(
          new TextDisplayBuilder().setContent(
            [
              `# Wishlist Restock Alert — ${product.name}`,
              'Good news! An item on your **VortexShop Wishlist** just came back in stock.',
              `**Price:** **${formatCents(product.priceCents)}**  ·  **Stock Available:** \`${product.stock}\``,
            ].join('\n')
          )
        )
        .addActionRowComponents(row);

      await user.send({ components: [container], flags: MessageFlags.IsComponentsV2 });
      sentCount += 1;
    } catch {
      // DMs disabled
    }
  }
  return sentCount;
}

async function grantBuyerVipRoles(order) {
  if (!client.isReady() || !order) return;
  const discordId = String(order.discordId || '').trim();
  if (!/^\d{15,22}$/.test(discordId)) return;

  const vipRoleId = getCfg('vipRoleId');
  const bigRoleId = getCfg('bigSpenderRoleId');
  if (!vipRoleId && !bigRoleId) return;

  const guild = await getTargetGuild();
  const member = await guild?.members.fetch(discordId).catch(() => null);
  if (!member) return;

  const completedOrders = Object.values(state.orders).filter(
    (o) => o.discordId === discordId && o.status === 'COMPLETED'
  );
  const totalSpendCents = completedOrders.reduce((s, o) => s + (Number(o.totalCents) || 0), 0);
  const minSpend = getCfgNum('bigSpenderMinCents', BIG_SPENDER_MIN_CENTS);

  if (vipRoleId && completedOrders.length >= 1 && !member.roles.cache.has(vipRoleId)) {
    await member.roles.add(vipRoleId, 'VortexShop Verified Buyer auto-role').catch(() => {});
  }
  if (bigRoleId && totalSpendCents >= minSpend && !member.roles.cache.has(bigRoleId)) {
    await member.roles.add(bigRoleId, 'VortexShop Big Spender VIP auto-role').catch(() => {});
  }
}

async function postPromoDropAlert({ title, message, promoCode, product, channelId }) {
  if (!client.isReady()) return false;
  const targetChannelId = channelId || getCfg('promoDropChannelId');
  if (!targetChannelId) return false;
  const guild = await getTargetGuild();
  const ch = await guild?.channels.fetch(targetChannelId).catch(() => null);
  if (!ch || !ch.isTextBased()) return false;

  const container = new ContainerBuilder().setAccentColor(0xec4899);
  const lines = [
    `# ${title}`,
    ...(message ? [message] : []),
    ...(promoCode ? [`**Promo Code:** \`${promoCode}\``] : []),
    ...(product
      ? [`**Featured Item:** **${product.name}** — **${formatCents(product.priceCents)}** (${product.stock} in stock)`]
      : []),
  ];

  const media = product?.primaryImageUrl
    ? await prepareDiscordMedia(product.primaryImageUrl, `drop_${String(product.id).slice(0, 12)}`)
    : null;
  if (media) {
    container.addSectionComponents(
      new SectionBuilder()
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(lines.join('\n')))
        .setThumbnailAccessory(new ThumbnailBuilder().setURL(media.url).setDescription(title))
    );
  } else {
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(lines.join('\n')));
  }

  const row = new ActionRowBuilder().addComponents(
    product
      ? new ButtonBuilder()
          .setCustomId(`vs_quickbuy:${product.id}`)
          .setLabel('Buy Now')
          .setStyle(ButtonStyle.Primary)
      : new ButtonBuilder()
          .setCustomId('vs_support:STOCK_PREVIEW')
          .setLabel('Browse Live Stock')
          .setStyle(ButtonStyle.Primary)
  );
  if (WEBSITE_URL) {
    row.addComponents(
      new ButtonBuilder().setLabel('Open VortexShop').setStyle(ButtonStyle.Link).setURL(WEBSITE_URL)
    );
  }
  container.addActionRowComponents(row);

  await ch
    .send({
      components: [container],
      files: media?.file ? [media.file] : undefined,
      flags: MessageFlags.IsComponentsV2,
    })
    .catch(() => {});
  return true;
}

function buildGiveawayContainer(gw) {
  const endsUnix = Math.floor(new Date(gw.endsAt).getTime() / 1000);
  const ended = gw.status === 'ENDED';
  const winnerLine =
    ended && gw.winners.length > 0
      ? `**Winner(s):** ${gw.winners.map((w) => `<@${w}>`).join(', ')}`
      : ended
        ? '**Winner(s):** No entries submitted'
        : `**Ends:** <t:${endsUnix}:R> (<t:${endsUnix}:t>)`;

  const container = new ContainerBuilder()
    .setAccentColor(ended ? 0x64748b : 0x7c3aed)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        [
          ended ? `# Giveaway Ended — ${gw.prize}` : `# VortexShop Giveaway — ${gw.prize}`,
          `**Winners:** \`${gw.winnerCount}\`  ·  **Entries:** \`${gw.entries.length}\``,
          `**Hosted by:** ${gw.hostDiscordId ? `<@${gw.hostDiscordId}>` : gw.hostName}`,
          winnerLine,
        ].join('\n')
      )
    );

  if (!ended) {
    container.addActionRowComponents(
      new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(`vs_giveaway:JOIN:${gw.id}`)
          .setLabel(`Enter Giveaway (${gw.entries.length})`)
          .setStyle(ButtonStyle.Success)
      )
    );
  }
  return container;
}

async function startGiveaway({ prize, durationMinutes, winnerCount, channelId, hostDiscordId, hostName }) {
  if (!client.isReady()) return null;
  const targetChannelId = channelId || getCfg('promoDropChannelId') || getCfg('supportChannelId');
  if (!targetChannelId) return null;
  const guild = await getTargetGuild();
  const ch = await guild?.channels.fetch(targetChannelId).catch(() => null);
  if (!ch || !ch.isTextBased()) return null;

  const now = Date.now();
  const gw = {
    id: `gw_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    guildId: guild.id,
    channelId: ch.id,
    prize,
    winnerCount: Math.min(10, Math.max(1, winnerCount || 1)),
    endsAt: new Date(now + Math.max(1, durationMinutes) * 60_000).toISOString(),
    hostDiscordId,
    hostName,
    entries: [],
    winners: [],
    status: 'ACTIVE',
    createdAt: new Date(now).toISOString(),
  };

  const msg = await ch
    .send({
      components: [buildGiveawayContainer(gw)],
      flags: MessageFlags.IsComponentsV2,
    })
    .catch(() => null);
  if (!msg) return null;

  gw.messageId = msg.id;
  state.giveaways.unshift(gw);
  saveLocalState();
  return gw;
}

function buildFlashSaleContainer(sale) {
  const endsUnix = Math.floor(new Date(sale.endsAt).getTime() / 1000);
  const ended = sale.status === 'ENDED';
  const container = new ContainerBuilder()
    .setAccentColor(ended ? 0x64748b : 0xef4444)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        [
          ended
            ? `# Flash Sale Ended — ${sale.productName}`
            : `# FLASH SALE (${sale.discountPercent}% OFF) — ${sale.productName}`,
          `**Flash Price:** **${formatCents(sale.flashPriceCents)}** ~~${formatCents(sale.originalPriceCents)}~~`,
          ended
            ? `**Total Claimed:** \`${sale.claimedCount}\``
            : `**Ends:** <t:${endsUnix}:R>  ·  **Claimed:** \`${sale.claimedCount}\``,
        ].join('\n')
      )
    );

  if (!ended) {
    container.addActionRowComponents(
      new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(`vs_flashsale:CLAIM:${sale.id}`)
          .setLabel(`Claim Flash Deal (${formatCents(sale.flashPriceCents)})`)
          .setStyle(ButtonStyle.Danger)
      )
    );
  }
  return container;
}

async function startFlashSale({ product, discountPercent, durationMinutes, channelId }) {
  if (!client.isReady()) return null;
  const targetChannelId = channelId || getCfg('promoDropChannelId') || getCfg('supportChannelId');
  if (!targetChannelId) return null;
  const guild = await getTargetGuild();
  const ch = await guild?.channels.fetch(targetChannelId).catch(() => null);
  if (!ch || !ch.isTextBased()) return null;

  const pct = Math.min(90, Math.max(5, discountPercent));
  const flashPrice = Math.max(50, Math.round(product.priceCents * (1 - pct / 100)));
  const now = Date.now();
  const sale = {
    id: `fs_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    guildId: guild.id,
    channelId: ch.id,
    productId: product.id,
    productName: product.name,
    imageUrl: product.primaryImageUrl,
    originalPriceCents: product.priceCents,
    flashPriceCents: flashPrice,
    discountPercent: pct,
    endsAt: new Date(now + Math.max(1, durationMinutes) * 60_000).toISOString(),
    claimedCount: 0,
    status: 'ACTIVE',
    createdAt: new Date(now).toISOString(),
  };

  const msg = await ch
    .send({
      components: [buildFlashSaleContainer(sale)],
      flags: MessageFlags.IsComponentsV2,
    })
    .catch(() => null);
  if (!msg) return null;

  sale.messageId = msg.id;
  state.flashSales.unshift(sale);
  saveLocalState();
  return sale;
}

async function dispatchCompletionReceipts({
  guild,
  order,
  appliedSales = [],
  actorName = 'Staff',
  ticketChannel = null,
  postToTicketChannel = true,
}) {
  if (!order) return { ticketSent: false, notificationSent: false, buyerDmSent: false };

  state.dispatchedReceipts.add(order.orderNumber);
  saveLocalState();

  const targetGuild = guild || (await getTargetGuild());
  let ticketSent = false;

  if (postToTicketChannel) {
    let ch = ticketChannel;
    if (!ch && targetGuild && order.discordChannelId) {
      ch = await targetGuild.channels.fetch(order.discordChannelId).catch(() => null);
    }
    if (ch && ch.isTextBased?.()) {
      try {
        const ticketBuilt = await buildV2CompletionReceiptContainer({
          order,
          appliedSales,
          actorName,
          forBuyerDm: false,
          filePrefix: 'tkt_rcpt',
        });
        await ch.send({
          components: [ticketBuilt.container],
          files: ticketBuilt.files.length > 0 ? ticketBuilt.files : undefined,
          flags: MessageFlags.IsComponentsV2,
        });
        ticketSent = true;
      } catch {
        ticketSent = false;
      }
    }
  }

  const notificationSent = await sendNotificationChannelOrderCard({
    guild: targetGuild,
    order,
    items: order.items || [],
    ticketChannelId: ticketChannel?.id || order.discordChannelId,
    mode: 'COMPLETED',
    appliedSales,
    actorName,
  });

  const dmResult = await sendBuyerReceiptDM({
    order,
    appliedSales,
    actorName,
  });

  await notifyItemSold(order, appliedSales, actorName, {
    skipChannelId: notificationSent ? getCfg('orderNotificationChannelId') : undefined,
  }).catch(() => {});
  await grantBuyerVipRoles(order).catch(() => {});

  return {
    ticketSent,
    notificationSent,
    buyerDmSent: dmResult.sent,
    buyerDmReason: dmResult.reason,
  };
}

async function createSupportTicketChannel(discordUserId, username) {
  const guild = await getTargetGuild();
  if (!guild) return null;

  const cleanName = username.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 12) || 'customer';
  const overwrites = [
    { id: guild.roles.everyone.id, deny: [PermissionFlagsBits.ViewChannel] },
    {
      id: discordUserId,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
      ],
    },
  ];
  const staffRoleId = getCfg('staffRoleId');
  if (staffRoleId) {
    overwrites.push({
      id: staffRoleId,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
        PermissionFlagsBits.ManageMessages,
      ],
    });
  }

  const channel = await guild.channels.create({
    name: `ticket-support-${cleanName}`,
    type: ChannelType.GuildText,
    parent: getCfg('ticketCategoryId') || undefined,
    permissionOverwrites: overwrites,
  });

  const v2Welcome = new ContainerBuilder()
    .setAccentColor(0x3b82f6)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        [
          '# VortexShop · Support Ticket',
          `Welcome <@${discordUserId}>. A verified staff member or middleman will assist you shortly.`,
          'Want to track or buy an item inside this ticket? Click **Track / Pull Item Card** below or type `/track <item>`.',
        ].join('\n')
      )
    )
    .addSeparatorComponents(
      new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
    )
    .addActionRowComponents(
      new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId('vs_ticket:TRACK_ITEM:SUPPORT')
          .setLabel('Track / Pull Item Card')
          .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
          .setCustomId('vs_support:STOCK_PREVIEW')
          .setLabel('Browse Live Stock')
          .setStyle(ButtonStyle.Secondary)
      )
    );

  await channel.send({
    components: [v2Welcome],
    flags: MessageFlags.IsComponentsV2,
  });
  state.ticketActivity[channel.id] = {
    channelId: channel.id,
    buyerDiscordId: discordUserId,
    lastMessageAt: new Date().toISOString(),
  };
  saveLocalState();
  return channel;
}

// ============================================================================
// WEBSITE SYNC POLLER & BACKGROUND AUTOMATIONS
// ============================================================================
let syncBusy = false;
let lastIdleCheckAt = 0;

async function postPaymentProofToTicketChannel(payload) {
  if (!payload?.channelId || !client.isReady()) return false;
  try {
    const channel = await client.channels.fetch(payload.channelId).catch(() => null);
    if (!channel || !channel.isTextBased()) return false;
    const staffRoleId = getCfg('staffRoleId');
    const staffPing = staffRoleId ? `<@&${staffRoleId}>` : '**Staff**';
    const buyerMention = /^\d{15,22}$/.test(String(payload.discordId || ''))
      ? `<@${payload.discordId}>`
      : 'Buyer';
    const proofContainer = new ContainerBuilder().setAccentColor(0x10b981);
    const lines = [
      `## On-Chain Payment Verified · \`${payload.orderNumber || 'ORDER'}\``,
      `${staffPing} — ${buyerMention}'s crypto payment has been **verified on-chain** and marked **PAID**. Ready for delivery!`,
      `**Network:** \`${payload.chainLabel || 'Crypto'}\``,
      ...(payload.amountDetected ? [`**Verified Amount:** \`${payload.amountDetected}\``] : []),
      ...(payload.txHash ? [`**TX Hash:** \`${String(payload.txHash).slice(0, 140)}\``] : []),
      ...(payload.explorerUrl ? [`**Explorer Link:** ${payload.explorerUrl}`] : []),
    ];
    proofContainer.addTextDisplayComponents(
      new TextDisplayBuilder().setContent(lines.join('\n'))
    );
    await channel.send({
      components: [proofContainer],
      flags: MessageFlags.IsComponentsV2,
    });
    return true;
  } catch {
    return false;
  }
}

async function sendVaultDeliveryDmToBuyer(payload) {
  if (!payload?.discordId || !Array.isArray(payload.items) || payload.items.length === 0 || !client.isReady()) {
    return false;
  }
  const cleanId = String(payload.discordId).trim();
  if (!/^\d{15,22}$/.test(cleanId)) return false;
  try {
    const user = await client.users.fetch(cleanId).catch(() => null);
    if (!user) return false;
    const vaultContainer = new ContainerBuilder().setAccentColor(0x10b981);
    const lines = [
      `## Instant Digital Delivery · \`${payload.orderNumber || 'ORDER'}\``,
      `Your crypto payment was confirmed! Here are your unlocked items from the VortexShop Digital Vault:`,
    ];
    for (const item of payload.items) {
      lines.push(`\n**${item.productName}**`);
      for (const val of item.values || []) {
        lines.push(`\`${val}\``);
      }
    }
    lines.push(`\n-# You can also view & copy these anytime inside **My Orders** on VortexShop.`);
    vaultContainer.addTextDisplayComponents(
      new TextDisplayBuilder().setContent(lines.join('\n').slice(0, 3900))
    );
    await user.send({
      components: [vaultContainer],
      flags: MessageFlags.IsComponentsV2,
    });
    return true;
  } catch {
    return false;
  }
}

async function processBridgeEvents(events = []) {
  if (!events.length || !client.isReady()) return;
  const processedIds = [];
  for (const evt of events) {
    try {
      const p = evt.payload || {};
      if (evt.type === 'STOCK_ADDED' && Array.isArray(p.entries)) {
        await notifyStockAdded(p.entries);
      } else if (evt.type === 'ITEM_SOLD' && p.order) {
        await notifyItemSold(p.order, p.appliedSales || [], p.actorName || 'Website Staff');
        await grantBuyerVipRoles(p.order);
      } else if (evt.type === 'RESTOCK_ALERT' && p.product && Array.isArray(p.discordIds)) {
        await sendRestockDmAlerts(p.product, p.discordIds);
      } else if (evt.type === 'VOUCH_POST' && p.vouch) {
        await postVouchToChannel(p.vouch, undefined, false);
      } else if (evt.type === 'PROMO_DROP' && p.title) {
        await postPromoDropAlert(p);
      } else if (evt.type === 'PAYMENT_PROOF_POST' && p.channelId) {
        await postPaymentProofToTicketChannel(p);
      } else if (evt.type === 'VAULT_DELIVERY_DM' && p.discordId && Array.isArray(p.items)) {
        await sendVaultDeliveryDmToBuyer(p);
      } else if (evt.type === 'EXCHANGE_TICKET_CREATE' && p.exchange) {
        if (!state.cryptoExchanges[p.exchange.exchangeNumber]?.discordChannelId) {
          await createExchangeTicketChannel(p.exchange, true);
        }
      } else if (evt.type === 'EXCHANGE_RECEIPT_DM' && p.exchange) {
        await dispatchExchangeCompletionReceipts({
          exchange: p.exchange,
          actorName: p.actorName || 'VortexShop Crypto Desk',
        });
      }
      processedIds.push(evt.id);
    } catch (err) {
      console.warn('[VortexBot] Bridge event warning:', err?.message || err);
    }
  }
  if (processedIds.length > 0) {
    await bridgeRequest('/api/bot-bridge/ack-events', 'POST', { eventIds: processedIds });
  }
}

async function runBotBackgroundTasks() {
  if (!client.isReady()) return;
  const now = Date.now();
  let changed = false;

  for (const gw of state.giveaways) {
    if (gw.status !== 'ACTIVE' || now < new Date(gw.endsAt).getTime()) continue;
    const pool = [...gw.entries];
    const winners = [];
    while (pool.length > 0 && winners.length < gw.winnerCount) {
      const idx = Math.floor(Math.random() * pool.length);
      winners.push(pool.splice(idx, 1)[0]);
    }
    gw.winners = winners;
    gw.status = 'ENDED';
    changed = true;

    const ch = await client.channels.fetch(gw.channelId).catch(() => null);
    if (ch && ch.isTextBased()) {
      if (gw.messageId) {
        const msg = await ch.messages.fetch(gw.messageId).catch(() => null);
        if (msg) {
          await msg.edit({ components: [buildGiveawayContainer(gw)], flags: MessageFlags.IsComponentsV2 }).catch(() => {});
        }
      }
      await ch
        .send(
          winners.length > 0
            ? `Congratulations ${winners.map((w) => `<@${w}>`).join(', ')}! You won **${gw.prize}**!`
            : `Giveaway for **${gw.prize}** ended with no participants.`
        )
        .catch(() => {});
    }
  }

  for (const sale of state.flashSales) {
    if (sale.status !== 'ACTIVE' || now < new Date(sale.endsAt).getTime()) continue;
    sale.status = 'ENDED';
    changed = true;
    const ch = await client.channels.fetch(sale.channelId).catch(() => null);
    if (ch && sale.messageId) {
      const msg = await ch.messages.fetch(sale.messageId).catch(() => null);
      if (msg) {
        await msg.edit({ components: [buildFlashSaleContainer(sale)], flags: MessageFlags.IsComponentsV2 }).catch(() => {});
      }
    }
  }

  const idleHours = getCfgNum('idleTicketReminderHours', IDLE_TICKET_REMINDER_HOURS);
  if (idleHours > 0 && now - lastIdleCheckAt >= 5 * 60_000) {
    lastIdleCheckAt = now;
    const idleMs = idleHours * 3600_000;
    const staffRoleId = getCfg('staffRoleId');
    for (const order of Object.values(state.orders)) {
      if (order.ticketStatus !== 'OPEN' || !order.discordChannelId) continue;
      const act = state.ticketActivity[order.discordChannelId] || {
        channelId: order.discordChannelId,
        orderNumber: order.orderNumber,
        buyerDiscordId: order.discordId,
        lastMessageAt: order.updatedAt || order.createdAt,
      };
      const lastActivity = new Date(act.lastMessageAt).getTime();
      const lastReminded = act.lastRemindedAt ? new Date(act.lastRemindedAt).getTime() : 0;
      if (now - lastActivity < idleMs) continue;
      if (lastReminded && now - lastReminded < idleMs) continue;

      const ch = await client.channels.fetch(order.discordChannelId).catch(() => null);
      if (ch && ch.isTextBased()) {
        const buyerPing = /^\d{15,22}$/.test(String(order.discordId || '')) ? `<@${order.discordId}>` : 'Buyer';
        const staffPing = staffRoleId ? `<@&${staffRoleId}>` : 'Staff';
        await ch
          .send(`Friendly reminder: ${buyerPing} / ${staffPing} — this ticket has had no new messages for **${idleHours}+ hours**. Reply to proceed or run \`${COMMAND_PREFIX}close\` if finished.`)
          .catch(() => {});
        act.lastRemindedAt = new Date(now).toISOString();
        state.ticketActivity[order.discordChannelId] = act;
        changed = true;
      }
    }
  }

  if (changed) saveLocalState();
}

async function syncWithWebsite() {
  if (syncBusy || !WEBSITE_URL || !VORTEX_BRIDGE_SECRET) return;
  syncBusy = true;
  try {
    const data = await bridgeRequest('/api/bot-bridge/bootstrap', 'GET');
    if (!data) return;

    if (Array.isArray(data.categories)) state.categories = data.categories;
    if (Array.isArray(data.products)) state.products = data.products;
    if (data.discordConfig && typeof data.discordConfig === 'object') {
      state.remoteConfig = data.discordConfig;
    }
    if (typeof data.builtInBotOnline === 'boolean') {
      state.builtInBotOnline = data.builtInBotOnline;
    }
    if (Array.isArray(data.userProfiles)) {
      state.userProfiles = data.userProfiles;
    }
    if (Array.isArray(data.blacklistedDiscordIds)) {
      state.blacklistedDiscordIds = new Set(
        data.blacklistedDiscordIds.map((id) => String(id).trim()).filter(Boolean)
      );
    }

    const newlyCompletedOrders = [];
    if (Array.isArray(data.orders)) {
      const hadExistingOrders = Object.keys(state.orders).length > 0;
      for (const ord of data.orders) {
        const prev = state.orders[ord.orderNumber];
        state.orders[ord.orderNumber] = ord;
        if (ord.status === 'COMPLETED' && !state.dispatchedReceipts.has(ord.orderNumber)) {
          if (prev && prev.status !== 'COMPLETED') {
            newlyCompletedOrders.push(ord);
          } else if (!hadExistingOrders) {
            state.dispatchedReceipts.add(ord.orderNumber);
          }
        }
      }
    }

    if (Array.isArray(data.pendingOrders) && client.isReady()) {
      for (const pending of data.pendingOrders) {
        if (state.dispatchedOrderNumbers.has(pending.orderNumber)) continue;
        console.log(`[VortexBot] Auto-opening Discord ticket for website order ${pending.orderNumber}`);
        await createPurchaseTicket(pending, pending.buyerNote, false);
      }
    }

    if (newlyCompletedOrders.length > 0 && client.isReady()) {
      for (const completedOrd of newlyCompletedOrders) {
        console.log(`[VortexBot] Dispatching receipt for website-completed order ${completedOrd.orderNumber}`);
        await dispatchCompletionReceipts({
          order: completedOrd,
          appliedSales: [],
          actorName: 'Website Staff',
          postToTicketChannel: true,
        });
      }
    }

    if (Array.isArray(data.botEvents) && data.botEvents.length > 0 && client.isReady()) {
      await processBridgeEvents(data.botEvents);
    }
    if (data.cryptoExchangeConfig) {
      state.cryptoExchangeConfig = data.cryptoExchangeConfig;
    }
    if (Array.isArray(data.cryptoExchanges)) {
      for (const ex of data.cryptoExchanges) {
        if (ex?.exchangeNumber) state.cryptoExchanges[ex.exchangeNumber] = ex;
      }
    }
    if (data.cryptoPrices && typeof data.cryptoPrices === 'object') {
      state.cryptoPrices = data.cryptoPrices;
    }

    saveLocalState();
  } finally {
    syncBusy = false;
  }
}

let lastMetricsPushAt = 0;

async function pushGuildMetricsToBridge(force = false) {
  if (!WEBSITE_URL || !VORTEX_BRIDGE_SECRET || !client?.isReady()) return;
  const now = Date.now();
  if (!force && now - lastMetricsPushAt < 25_000) return;
  lastMetricsPushAt = now;
  try {
    const guild = await getTargetGuild();
    if (!guild) return;
    const withCounts = await guild.fetch({ withCounts: true }).catch(() => guild);
    const tktCat = getCfg('ticketCategoryId');
    const channels = guild.channels.cache;
    const textChannelsCount = channels.filter(
      (c) => c.type === ChannelType.GuildText || c.type === ChannelType.GuildAnnouncement
    ).size;
    const voiceChannelsCount = channels.filter(
      (c) => c.type === ChannelType.GuildVoice || c.type === ChannelType.GuildStageVoice
    ).size;
    const liveTicketChannelsCount = channels.filter(
      (c) =>
        (c.type === ChannelType.GuildText || c.type === ChannelType.GuildAnnouncement) &&
        (String(c.name || '').toLowerCase().startsWith('ticket-') || (tktCat && c.parentId === tktCat))
    ).size;

    await bridgeRequest('/api/bot-bridge/metrics', 'POST', {
      guildId: withCounts.id,
      guildName: withCounts.name,
      description: withCounts.description || null,
      memberCount: withCounts.approximateMemberCount ?? withCounts.memberCount ?? 0,
      onlineMemberCount: withCounts.approximatePresenceCount ?? 0,
      liveTicketChannelsCount,
      textChannelsCount,
      voiceChannelsCount,
      rolesCount: Math.max(0, guild.roles.cache.size - 1),
      boostLevel: withCounts.premiumTier ?? 0,
      boostCount: withCounts.premiumSubscriptionCount ?? 0,
      iconUrl: withCounts.iconURL({ size: 256 }) || null,
      bannerUrl: withCounts.bannerURL({ size: 1024 }) || null,
      splashUrl: withCounts.splashURL({ size: 1024 }) || null,
      vanityUrlCode: withCounts.vanityURLCode || null,
      verified: Boolean(withCounts.verified),
      partnered: Boolean(withCounts.partnered),
    });
  } catch {
    // Non-fatal metrics telemetry
  }
}

// ============================================================================
// EVENT HANDLERS
// ============================================================================
function bindClientListeners(activeClient) {
activeClient.once('clientReady', async () => {
  console.log(`[VortexBot] Logged in as ${activeClient.user.tag} (Prefix: "${COMMAND_PREFIX}")`);

  const guild = await getTargetGuild();
  try {
    const rest = new REST({ version: '10' }).setToken(BOT_TOKEN);
    const commands = getSlashCommandsJson();
    if (guild) {
      await rest.put(Routes.applicationGuildCommands(activeClient.user.id, guild.id), {
        body: commands,
      });
      console.log(`[VortexBot] Registered ${commands.length} slash commands to guild "${guild.name}".`);
    } else {
      await rest.put(Routes.applicationCommands(activeClient.user.id), { body: commands });
      console.log(`[VortexBot] Registered ${commands.length} global slash commands.`);
    }
  } catch (err) {
    console.error('[VortexBot] Slash command registration warning:', err.message);
  }

  await syncWithWebsite();
  await pushGuildMetricsToBridge(true);
  setInterval(syncWithWebsite, SYNC_INTERVAL_MS);
  setInterval(() => pushGuildMetricsToBridge(false), 30_000);
  setInterval(runBotBackgroundTasks, 15_000);
  scheduleNextStandaloneAutoTx();
});

activeClient.on('messageCreate', async (message) => {
  try {
    if (!message.guild || message.author.bot) return;

    if (message.channel?.name?.startsWith('ticket-')) {
      const linkedOrder = Object.values(state.orders).find(
        (o) => o.discordChannelId === message.channelId
      );
      state.ticketActivity[message.channelId] = {
        channelId: message.channelId,
        orderNumber: linkedOrder?.orderNumber,
        buyerDiscordId: linkedOrder?.discordId || state.ticketActivity[message.channelId]?.buyerDiscordId,
        lastMessageAt: new Date().toISOString(),
      };
      saveLocalState();
    }

    if (!message.content || !message.content.startsWith(COMMAND_PREFIX)) return;

    const rawBody = message.content.slice(COMMAND_PREFIX.length).trim();
    if (!rawBody) return;

    const parts = rawBody.split(/\s+/);
    const cmd = (parts[0] || '').toLowerCase();
    const restArgs = rawBody.slice(cmd.length).trim();

    console.log(`[VortexBot] Prefix command "${COMMAND_PREFIX}${cmd}" from @${message.author.username}`);

    if (cmd === 'exchange') {
      const tokens = restArgs.split(/\s+/).filter(Boolean);
      if (tokens.length < 3) {
        await message.reply(
          `Usage: \`${COMMAND_PREFIX}exchange <amount or $usd> <from_coin> <to_coin> [payout_address]\` — Example: \`${COMMAND_PREFIX}exchange $225k usdt btc\``
        );
        return;
      }
      const rawAmt = tokens[0].trim();
      const amountMode = rawAmt.startsWith('$') ? 'USD' : 'COIN';
      let numStr = rawAmt.replace(/[$,]/g, '').toLowerCase();
      let mult = 1;
      if (numStr.endsWith('k')) {
        mult = 1000;
        numStr = numStr.slice(0, -1);
      } else if (numStr.endsWith('m')) {
        mult = 1_000_000;
        numStr = numStr.slice(0, -1);
      }
      const parsedAmount = Number(numStr) * mult;
      const fromAsset = tokens[1].toUpperCase();
      const toAsset = tokens[2].toUpperCase();
      const payoutAddress = tokens[3] ? tokens[3].trim() : '';

      const quoteResp = await bridgeRequestDetailed('/api/bot-bridge/exchange-quote', 'POST', {
        sendAsset: fromAsset,
        receiveAsset: toAsset,
        amount: parsedAmount,
        amountMode,
      });
      if (!quoteResp.ok || !quoteResp.data?.quote) {
        await message.reply(quoteResp.error || 'Unable to compute crypto exchange quote.');
        return;
      }
      const quote = quoteResp.data.quote;
      if (payoutAddress) {
        const created = await bridgeRequestDetailed('/api/bot-bridge/exchange-created', 'POST', {
          discordId: message.author.id,
          discordUsername: message.author.username,
          sendChainId: quote.sendChainId,
          sendAsset: quote.sendAsset,
          receiveChainId: quote.receiveChainId,
          receiveAsset: quote.receiveAsset,
          amount: parsedAmount,
          amountMode,
          payoutAddress,
        });
        if (!created.ok || !created.data?.exchange) {
          await message.reply(created.error || 'Could not open crypto exchange ticket.');
          return;
        }
        const ticket = await createExchangeTicketChannel(created.data.exchange, true);
        await message.reply(
          ticket.channelId
            ? `Crypto Exchange **${created.data.exchange.exchangeNumber}** opened (${Number(created.data.exchange.serviceFeePercent).toFixed(2)}% auto-fee): <#${ticket.channelId}>`
            : `Crypto Exchange **${created.data.exchange.exchangeNumber}** logged.`
        );
        return;
      }

      const quoteId = cachePendingExchangeQuote({
        sendChainId: quote.sendChainId,
        sendAsset: quote.sendAsset,
        receiveChainId: quote.receiveChainId,
        receiveAsset: quote.receiveAsset,
        amount: parsedAmount,
        amountMode,
      });
      await message.reply({
        components: [buildV2ExchangeQuoteContainer(quote, quoteId, amountMode)],
        flags: MessageFlags.IsComponentsV2,
      });
      return;
    }

    if (cmd === 'help') {
      const container = new ContainerBuilder()
        .setAccentColor(0x7c3aed)
        .addTextDisplayComponents(
          new TextDisplayBuilder().setContent(
            [
              `# VortexShop Bot — Commands (Prefix \`${COMMAND_PREFIX}\` & \`/\`)`,
              `• \`${COMMAND_PREFIX}exchange <amount|$usd> <from> <to>\` — Crypto swap quote + auto-generated fee %`,
              `• \`${COMMAND_PREFIX}ticket <item>\` — Open a private purchase ticket & auto-track an item`,
              `• \`${COMMAND_PREFIX}track <item>\` — Post a V2 item card with price, stock, image & Buy button`,
              `• \`${COMMAND_PREFIX}stock [query]\` — Browse live inventory with instant Buy buttons`,
              `• \`${COMMAND_PREFIX}order <order_id>\` / \`${COMMAND_PREFIX}myorders\` — Check order details or history`,
              `• \`${COMMAND_PREFIX}points\` — View your loyalty points, buyer tier & referral code`,
              `• \`${COMMAND_PREFIX}vouch [1-5] <review>\` — Post a verified buyer review to #vouches`,
              `• \`${COMMAND_PREFIX}close\` — Save chat transcript & close the active ticket channel`,
              `• \`${COMMAND_PREFIX}setup\` / \`${COMMAND_PREFIX}setup-stock [#added #sold]\` *(Staff)* — Panels & stock channels`,
              `• \`${COMMAND_PREFIX}setup-autosender [#channel]\` *(Staff)* — Auto-Sender dashboard (channel select + 2 buttons + auto 1st tx)`,
              `• \`${COMMAND_PREFIX}drop <title | msg | CODE>\` *(Staff)* — Post promo drop alert`,
              `• \`${COMMAND_PREFIX}giveaway [mins] [winners] <prize>\` / \`${COMMAND_PREFIX}flashsale <pct> <mins> <item>\` *(Staff)*`,
              `• \`${COMMAND_PREFIX}addstaff @user\` / \`${COMMAND_PREFIX}remove @user\` / \`${COMMAND_PREFIX}status\` *(Staff)*`,
            ].join('\n')
          )
        );
      await message.reply({ components: [container], flags: MessageFlags.IsComponentsV2 });
      return;
    }

    if (cmd === 'stock') {
      const container = buildV2StockPreviewContainer(restArgs);
      await message.reply({ components: [container], flags: MessageFlags.IsComponentsV2 });
      return;
    }

    if (cmd === 'myorders') {
      const container = buildMyOrdersContainer(message.author.id, message.author.username);
      await message.reply({ components: [container], flags: MessageFlags.IsComponentsV2 });
      return;
    }

    if (cmd === 'points') {
      const container = buildPointsContainer(message.author.id, message.author.username);
      await message.reply({ components: [container], flags: MessageFlags.IsComponentsV2 });
      return;
    }

    if (cmd === 'vouch') {
      if (!restArgs) {
        await message.reply(`Usage: \`${COMMAND_PREFIX}vouch 5 Fast delivery and great support!\``);
        return;
      }
      let rating = 5;
      let commentText = restArgs;
      const ratingMatch = restArgs.match(/^([1-5])\s+([\s\S]+)$/);
      if (ratingMatch) {
        rating = parseInt(ratingMatch[1], 10);
        commentText = ratingMatch[2].trim();
      }
      const userOrders = Object.values(state.orders)
        .filter((o) => o.discordId === message.author.id && o.status === 'COMPLETED')
        .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
      const latestOrder = userOrders[0];
      const vouch = {
        id: `vch_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        orderNumber: latestOrder?.orderNumber || 'VERIFIED',
        productId: latestOrder?.items?.[0]?.productId || 'general',
        productName: latestOrder?.items?.[0]?.productName || 'VortexShop Item',
        discordId: message.author.id,
        authorName: message.author.username,
        rating,
        comment: commentText.slice(0, 500),
        source: 'discord',
        createdAt: new Date().toISOString(),
      };
      const posted = await postVouchToChannel(vouch, message.author.displayAvatarURL({ extension: 'png', size: 128 }), true);
      await message.reply(
        posted
          ? `Thank you! Your ${rating}/5 vouch was posted to <#${getCfg('vouchChannelId')}>.`
          : 'Thank you! Your vouch was recorded (set VOUCH_CHANNEL_ID to auto-post to #vouches).'
      );
      return;
    }

    if (cmd === 'track') {
      if (!restArgs) {
        await message.reply(`Usage: \`${COMMAND_PREFIX}track <item name>\``);
        return;
      }
      const matched = findBestCatalogProduct(restArgs);
      if (!matched) {
        await message.reply(
          `No active catalog item matched "${restArgs}". Use \`${COMMAND_PREFIX}ticket ${restArgs}\` to open a custom item request.`
        );
        return;
      }
      const v2Card = await buildV2ItemTrackerContainer({
        item: {
          productId: matched.id,
          productName: matched.name,
          categoryName: matched.categoryName,
          imageUrl: matched.primaryImageUrl,
          unitPriceCents: matched.priceCents,
          quantity: 1,
        },
        liveProduct: matched,
        requestedByDiscordId: message.author.id,
      });
      await message.reply({
        components: [v2Card.container],
        files: v2Card.files.length > 0 ? v2Card.files : undefined,
        flags: MessageFlags.IsComponentsV2,
      });
      return;
    }

    if (cmd === 'ticket') {
      if (!restArgs) {
        const ch = await createSupportTicketChannel(message.author.id, message.author.username);
        if (!ch) {
          await message.reply('Ticket creation unavailable. Check GUILD_ID & TICKET_CATEGORY_ID.');
          return;
        }
        await message.reply(`Your ticket is ready: <#${ch.id}> (Use \`${COMMAND_PREFIX}ticket <item name>\` next time to auto-track an item!)`);
        return;
      }
      const order = createOrderFromDiscordItem({
        discordId: message.author.id,
        discordUsername: message.author.username,
        itemName: restArgs,
        quantity: 1,
      });
      const result = await createPurchaseTicket(order, undefined, true);
      if (!result.channelId) {
        await message.reply(`Unable to create ticket channel: ${result.note}`);
        return;
      }
      await message.reply(
        `Private auto-tracked ticket created for **${order.items[0].productName}**: <#${result.channelId}>`
      );
      return;
    }

    if (cmd === 'order') {
      if (!restArgs) {
        await message.reply(`Usage: \`${COMMAND_PREFIX}order #VS-1024\``);
        return;
      }
      const rawId = restArgs.trim().toUpperCase();
      const normalized = rawId.startsWith('#') ? rawId : `#${rawId}`;
      const order =
        Object.values(state.orders).find(
          (o) =>
            o.orderNumber.toUpperCase() === normalized ||
            o.orderNumber.toUpperCase() === rawId ||
            o.id === rawId
        ) || null;
      if (!order) {
        await message.reply(`Order \`${normalized}\` was not found.`);
        return;
      }
      if (!isStaffMember(message.member) && order.discordId !== message.author.id) {
        await message.reply('You can only view your own VortexShop orders.');
        return;
      }
      const container = new ContainerBuilder()
        .setAccentColor(0x7c3aed)
        .addTextDisplayComponents(
          new TextDisplayBuilder().setContent(
            [
              `## VortexShop Order \`${order.orderNumber}\``,
              `**Customer:** <@${order.discordId}> (${order.discordUsername})`,
              `**Status:** \`${order.status}\` · **Total:** ${
                order.totalCents > 0 ? `**${formatCents(order.totalCents)}**` : 'Pending Quote'
              }`,
              '',
              '**Items:**',
              ...order.items.map(
                (i) =>
                  `• **${i.productName}** (${i.categoryName}) × ${i.quantity} — ${
                    i.unitPriceCents > 0 ? formatCents(i.unitPriceCents * i.quantity) : 'Custom'
                  }`
              ),
            ].join('\n')
          )
        );
      await message.reply({ components: [container], flags: MessageFlags.IsComponentsV2 });
      return;
    }

    if (cmd === 'close') {
      const ch = message.channel;
      if (!ch || (!ch.name?.startsWith('ticket-') && !ch.name?.startsWith('ex-'))) {
        await message.reply('This command can only be used inside a ticket channel.');
        return;
      }
      const order = Object.values(state.orders).find((o) => o.discordChannelId === ch.id);
      if (order) {
        order.ticketStatus = 'CLOSED';
        saveLocalState();
        await bridgeRequest('/api/bot-bridge/order-status', 'POST', {
          orderNumber: order.orderNumber,
          ticketStatus: 'CLOSED',
          actor: `Discord:${message.author.username}`,
          note: `Closed via ${COMMAND_PREFIX}close command`,
        });
      }
      await archiveTicketTranscript(ch, order || null, message.author.username).catch(() => {});
      await message.reply('Transcript archived. Closing ticket channel in 3 seconds...');
      setTimeout(() => ch.delete('Ticket closed via $close').catch(() => {}), 3000);
      return;
    }

    // Staff-only prefix commands below
    if (
      ![
        'setup',
        'setup-stock',
        'setup-autosender',
        'status',
        'addstaff',
        'remove',
        'complete',
        'drop',
        'giveaway',
        'flashsale',
      ].includes(cmd)
    ) {
      return;
    }

    if (!isStaffMember(message.member)) {
      await message.reply('Restricted: Only authorized VortexShop staff can run this command.');
      return;
    }

    if (cmd === 'setup-autosender') {
      const mentioned = Array.from(message.mentions.channels.values()).filter((c) => c.isTextBased?.());
      const rawIds = parts
        .slice(1)
        .map((token) => token.replace(/[^0-9]/g, ''))
        .filter((id) => /^\d{15,22}$/.test(id));
      const targetId = mentioned[0]?.id || rawIds[0] || '';
      let lastNote = '';

      if (targetId) {
        state.dynamicConfig.autoTxChannelId = targetId;
        state.dynamicConfig.autoTxEnabled = true;
        saveLocalState();
        await bridgeRequest('/api/bot-bridge/config', 'POST', {
          autoTxChannelId: targetId,
          autoTxEnabled: true,
        });
        scheduleNextStandaloneAutoTx();

        if (!state.builtInBotOnline) {
          const firstRes = await runStandaloneAutoTx({
            force: true,
            channelId: targetId,
            triggeredBy: `Discord:${message.author.username}`,
          });
          lastNote = firstRes.ok
            ? `Sent \`${firstRes.reference}\` to <#${targetId}> (${firstRes.summary})`
            : firstRes.error || '';
        } else {
          lastNote = `Bound <#${targetId}> & scheduled (< 10m random loop)`;
        }
      }

      await message.reply({
        components: [buildSetupAutoSenderDashboard(lastNote)],
        flags: MessageFlags.IsComponentsV2,
      });
      return;
    }

    if (cmd === 'setup-stock') {
      const mentioned = Array.from(message.mentions.channels.values()).filter((c) => c.isTextBased?.());
      const rawIds = parts
        .slice(1)
        .map((token) => token.replace(/[^0-9]/g, ''))
        .filter((id) => /^\d{15,22}$/.test(id));
      const addedId = mentioned[0]?.id || rawIds[0] || '';
      const soldId = mentioned[1]?.id || rawIds[1] || '';

      if (!addedId && !soldId) {
        await message.reply({
          components: [buildSetupStockInteractiveMessage()],
          flags: MessageFlags.IsComponentsV2,
        });
        return;
      }

      const patch = {};
      if (addedId) {
        state.dynamicConfig.stockAddedChannelId = addedId;
        patch.stockAddedChannelId = addedId;
      }
      if (soldId) {
        state.dynamicConfig.soldLogChannelId = soldId;
        patch.soldLogChannelId = soldId;
      }
      saveLocalState();
      await bridgeRequest('/api/bot-bridge/config', 'POST', patch);
      await message.reply(
        `Saved stock announcement routing — **Stock Added:** ${
          getCfg('stockAddedChannelId') ? `<#${getCfg('stockAddedChannelId')}>` : '`Unchanged`'
        } · **Sold Items:** ${
          getCfg('soldLogChannelId') ? `<#${getCfg('soldLogChannelId')}>` : '`Unchanged`'
        }.`
      );
      return;
    }

    if (cmd === 'drop') {
      if (!restArgs) {
        await message.reply(`Usage: \`${COMMAND_PREFIX}drop <title> | [message] | [PROMO_CODE] | [item name]\``);
        return;
      }
      const segs = restArgs.split('|').map((s) => s.trim());
      const title = segs[0] || 'VortexShop Promo Drop';
      const bodyMsg = segs[1] || undefined;
      const promoCode = segs[2] ? segs[2].toUpperCase() : undefined;
      const itemQuery = segs[3] || '';
      const product = itemQuery ? findBestCatalogProduct(itemQuery) : undefined;
      const ok = await postPromoDropAlert({ title, message: bodyMsg, promoCode, product });
      await message.reply(
        ok
          ? `Promo drop posted to <#${getCfg('promoDropChannelId')}>.`
          : 'Could not send promo drop. Set PROMO_DROP_CHANNEL_ID or configure it on the Admin Dashboard.'
      );
      return;
    }

    if (cmd === 'giveaway') {
      const tokens = parts.slice(1);
      if (tokens.length === 0) {
        await message.reply(`Usage: \`${COMMAND_PREFIX}giveaway [minutes] [winners] <prize>\``);
        return;
      }
      let minutes = 60;
      let winners = 1;
      let idx = 0;
      if (/^\d+$/.test(tokens[idx] || '')) {
        minutes = Math.min(10080, Math.max(1, parseInt(tokens[idx], 10)));
        idx += 1;
      }
      if (/^\d+$/.test(tokens[idx] || '') && tokens.length > idx + 1) {
        winners = Math.min(10, Math.max(1, parseInt(tokens[idx], 10)));
        idx += 1;
      }
      const prize = tokens.slice(idx).join(' ').trim();
      if (!prize) {
        await message.reply(`Usage: \`${COMMAND_PREFIX}giveaway [minutes] [winners] <prize>\``);
        return;
      }
      const gw = await startGiveaway({
        prize,
        durationMinutes: minutes,
        winnerCount: winners,
        channelId: message.channelId,
        hostDiscordId: message.author.id,
        hostName: message.author.username,
      });
      if (!gw) {
        await message.reply('Failed to start giveaway in this channel.');
      }
      return;
    }

    if (cmd === 'flashsale') {
      const tokens = parts.slice(1);
      const pct = parseInt(tokens[0] || '', 10);
      if (!Number.isFinite(pct) || pct < 5 || pct > 90 || tokens.length < 2) {
        await message.reply(`Usage: \`${COMMAND_PREFIX}flashsale <discount_percent> [minutes] <item>\``);
        return;
      }
      let minutes = 30;
      let itemStart = 1;
      if (/^\d+$/.test(tokens[1] || '') && tokens.length >= 3) {
        minutes = Math.min(1440, Math.max(1, parseInt(tokens[1], 10)));
        itemStart = 2;
      }
      const itemQuery = tokens.slice(itemStart).join(' ').trim();
      const prod = findBestCatalogProduct(itemQuery);
      if (!prod) {
        await message.reply(`No active catalog product matched "${itemQuery}".`);
        return;
      }
      const sale = await startFlashSale({
        product: prod,
        discountPercent: pct,
        durationMinutes: minutes,
        channelId: message.channelId,
      });
      if (!sale) {
        await message.reply('Failed to launch flash sale.');
      }
      return;
    }

    if (cmd === 'complete') {
      const ch = message.channel;
      const order =
        Object.values(state.orders).find((o) => o.discordChannelId === ch?.id) || null;
      if (!order) {
        await message.reply('No active VortexShop order linked to this channel. Use the Complete button on the ticket card.');
        return;
      }
      const now = new Date().toISOString();
      order.status = 'COMPLETED';
      order.paymentStatus = 'PAID';
      order.completedAt = order.completedAt || now;
      order.updatedAt = now;
      const localApplied = applyCompletedSaleLocally(order);
      const synced = await bridgeRequest('/api/bot-bridge/order-status', 'POST', {
        orderNumber: order.orderNumber,
        status: 'COMPLETED',
        actor: `Discord:${message.author.username}`,
        note: `Completed via ${COMMAND_PREFIX}complete by ${message.author.username}`,
        orderSnapshot: order,
      });
      const updatedOrder = synced?.order || order;
      const appliedSales = synced?.appliedSales?.length ? synced.appliedSales : localApplied;
      const delivery = await dispatchCompletionReceipts({
        guild: ch.guild,
        order: updatedOrder,
        appliedSales,
        actorName: message.author.username,
        ticketChannel: ch,
        postToTicketChannel: true,
      });
      const deliveryNotes = [
        delivery.notificationSent ? 'notification channel' : null,
        delivery.buyerDmSent ? 'buyer DM' : null,
      ].filter(Boolean);
      if (deliveryNotes.length > 0) {
        await message.reply(`Transaction completed! Receipt sent to ticket, ${deliveryNotes.join(' & ')}.`);
      }
      return;
    }

    if (cmd === 'status') {
      const guild = await getTargetGuild();
      const activeTickets = Object.values(state.orders).filter((o) => o.ticketStatus === 'OPEN').length;
      const container = new ContainerBuilder()
        .setAccentColor(0x10b981)
        .addTextDisplayComponents(
          new TextDisplayBuilder().setContent(
            [
              '## VortexShop Self-Hosted Bot Telemetry',
              `**Status:** \`ONLINE\` · **Prefix:** \`${COMMAND_PREFIX}\` · **Guild:** ${guild?.name || 'Unlinked'}`,
              `**Active Tickets:** \`${activeTickets}\` · **Synced Items:** \`${state.products.length}\``,
              `**Stock Channels:** Added ${getCfg('stockAddedChannelId') ? `<#${getCfg('stockAddedChannelId')}>` : '`Not Set`'} · Sold ${getCfg('soldLogChannelId') ? `<#${getCfg('soldLogChannelId')}>` : '`Not Set`'}`,
              `**Website Bridge:** ${WEBSITE_URL ? `\`${WEBSITE_URL}\`` : '`Local Offline Mode`'}`,
            ].join('\n')
          )
        );
      await message.reply({ components: [container], flags: MessageFlags.IsComponentsV2 });
      return;
    }

    if (cmd === 'setup') {
      const targetChannelId = getCfg('supportChannelId') || message.channelId;
      const channel = await message.guild?.channels.fetch(targetChannelId).catch(() => null);
      if (!channel || !channel.isTextBased()) {
        await message.reply('Support channel not found. Verify SUPPORT_CHANNEL_ID or run `$setup` inside a text channel.');
        return;
      }
      await syncWithWebsite();
      const panelContainer = buildV2SetupPanelContainer();
      await channel.send({
        components: [panelContainer],
        flags: MessageFlags.IsComponentsV2,
      });
      await message.reply(`Components V2 Purchase & Item Ticket Panel deployed in <#${channel.id}>.`);
      return;
    }

    if (cmd === 'addstaff') {
      const targetMember = message.mentions.users.first();
      const ch = message.channel;
      if (!targetMember) {
        await message.reply(`Usage: \`${COMMAND_PREFIX}addstaff @user\``);
        return;
      }
      if (!ch || !ch.name?.startsWith('ticket-')) {
        await message.reply('Use inside a ticket channel.');
        return;
      }
      await ch.permissionOverwrites.edit(targetMember.id, {
        ViewChannel: true,
        SendMessages: true,
        ReadMessageHistory: true,
      });
      await message.reply(`Added <@${targetMember.id}> to <#${ch.id}>.`);
      return;
    }

    if (cmd === 'remove') {
      const targetMember = message.mentions.users.first();
      const ch = message.channel;
      if (!targetMember) {
        await message.reply(`Usage: \`${COMMAND_PREFIX}remove @user\``);
        return;
      }
      if (!ch || !ch.name?.startsWith('ticket-')) {
        await message.reply('Use inside a ticket channel.');
        return;
      }
      await ch.permissionOverwrites.delete(targetMember.id);
      await message.reply(`Removed <@${targetMember.id}> from <#${ch.id}>.`);
    }
  } catch (err) {
    console.error('[VortexBot] Prefix command error:', err);
    await message.reply(`Error: ${err instanceof Error ? err.message : 'Command failed'}`).catch(() => {});
  }
});

activeClient.on('interactionCreate', async (interaction) => {
  try {
    console.log(
      `[VortexBot] Interaction received: type=${interaction.type} name=${
        interaction.isChatInputCommand() ? interaction.commandName : interaction.customId || 'unknown'
      }`
    );
    if (interaction.isAutocomplete()) {
      const focused = interaction.options.getFocused(true);
      if (focused.name !== 'item') {
        await interaction.respond([]).catch(() => {});
        return;
      }
      const matches = findCatalogMatches(String(focused.value || '')).slice(0, 25);
      await interaction
        .respond(
          matches.map((p) => ({
            name: `${p.name} — ${formatCents(p.priceCents)} (${
              p.stock > 0 ? `${p.stock} left` : 'Out'
            })`.slice(0, 100),
            value: p.name.slice(0, 100),
          }))
        )
        .catch(() => {});
      return;
    }

    if (interaction.isChannelSelectMenu()) {
      if (interaction.customId.startsWith('vs_cfg_select:')) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        if (!isStaffInteraction(interaction)) {
          await interaction.editReply('Only authorized VortexShop staff can change channel routing.');
          return;
        }
        const field = interaction.customId.slice('vs_cfg_select:'.length);
        const selectedChannelId = interaction.values[0];
        if (!['stockAddedChannelId', 'soldLogChannelId', 'autoTxChannelId'].includes(field) || !selectedChannelId) {
          await interaction.editReply('Invalid channel selection.');
          return;
        }
        if (field === 'autoTxChannelId') {
          state.dynamicConfig.autoTxChannelId = selectedChannelId;
          state.dynamicConfig.autoTxEnabled = true;
          saveLocalState();
          await bridgeRequest('/api/bot-bridge/config', 'POST', {
            autoTxChannelId: selectedChannelId,
            autoTxEnabled: true,
          });
          scheduleNextStandaloneAutoTx();

          const firstRes = await runStandaloneAutoTx({
            force: true,
            channelId: selectedChannelId,
            triggeredBy: `Discord:${interaction.user.username}`,
          });
          scheduleNextStandaloneAutoTx();

          const statusNote = firstRes.ok
            ? `Sent \`${firstRes.reference}\` to <#${selectedChannelId}> (${firstRes.summary})`
            : `Bound <#${selectedChannelId}> · ${firstRes.error || 'Pending'}`;
          await interaction.message
            ?.edit({
              components: [buildSetupAutoSenderDashboard(statusNote)],
              flags: MessageFlags.IsComponentsV2,
            })
            .catch(() => {});

          await interaction.editReply(
            firstRes.ok
              ? `**Auto-Sender Channel** set to <#${selectedChannelId}> and enabled (< 10m random loop)!\nFirst transaction **${firstRes.reference}** automatically sent to <#${selectedChannelId}> (${firstRes.summary}).`
              : `**Auto-Sender Channel** set to <#${selectedChannelId}> and enabled, but first dispatch reported: ${firstRes.error || 'Pending'}`
          );
          return;
        }

        state.dynamicConfig[field] = selectedChannelId;
        saveLocalState();
        await bridgeRequest('/api/bot-bridge/config', 'POST', { [field]: selectedChannelId });
        const label = field === 'stockAddedChannelId' ? 'Stock Added Alerts' : 'Sold Items Log';
        await interaction.editReply(
          `**${label}** channel set to <#${selectedChannelId}> and synced with VortexShop Admin Dashboard.`
        );
      }
      return;
    }

    if (interaction.isChatInputCommand()) {
      const cmd = interaction.commandName;

      if (cmd === 'ticket') {
        const itemArg = (interaction.options.getString('item') || '').trim();
        if (!itemArg) {
          await interaction.showModal(buildOpenItemTicketModal());
          return;
        }
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const qtyArg = interaction.options.getInteger('quantity') ?? 1;
        const noteArg = (interaction.options.getString('note') || '').trim();
        const order = createOrderFromDiscordItem({
          discordId: interaction.user.id,
          discordUsername: interaction.user.username,
          itemName: itemArg,
          quantity: qtyArg,
        });
        const result = await createPurchaseTicket(order, noteArg || undefined, true);
        if (!result.channelId) {
          await interaction.editReply(`Unable to create ticket channel: ${result.note}`);
          return;
        }
        await interaction.editReply(
          `Private auto-tracked ticket created for **${order.items[0].productName}**: <#${result.channelId}>`
        );
        return;
      }

      if (cmd === 'exchange') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const fromAsset = interaction.options.getString('from_asset', true).trim().toUpperCase();
        const toAsset = interaction.options.getString('to_asset', true).trim().toUpperCase();
        const amount = interaction.options.getNumber('amount', true);
        const amountMode =
          (interaction.options.getString('amount_type') || 'COIN').toUpperCase() === 'USD'
            ? 'USD'
            : 'COIN';
        const fromNetwork = interaction.options.getString('from_network') || undefined;
        const toNetwork = interaction.options.getString('to_network') || undefined;
        const payoutAddress = (interaction.options.getString('payout_address') || '').trim();
        const txHash = (interaction.options.getString('tx_hash') || '').trim();

        const quoteResp = await bridgeRequestDetailed('/api/bot-bridge/exchange-quote', 'POST', {
          sendChainId: fromNetwork,
          sendAsset: fromAsset,
          receiveChainId: toNetwork,
          receiveAsset: toAsset,
          amount,
          amountMode,
        });
        if (!quoteResp.ok || !quoteResp.data?.quote) {
          await interaction.editReply(quoteResp.error || 'Unable to compute crypto exchange quote.');
          return;
        }
        const quote = quoteResp.data.quote;
        if (payoutAddress) {
          const created = await bridgeRequestDetailed('/api/bot-bridge/exchange-created', 'POST', {
            discordId: interaction.user.id,
            discordUsername: interaction.user.username,
            sendChainId: quote.sendChainId,
            sendAsset: quote.sendAsset,
            receiveChainId: quote.receiveChainId,
            receiveAsset: quote.receiveAsset,
            amount,
            amountMode,
            payoutAddress,
            txHash: txHash || undefined,
          });
          if (!created.ok || !created.data?.exchange) {
            await interaction.editReply(created.error || 'Could not create exchange ticket.');
            return;
          }
          const ticket = await createExchangeTicketChannel(created.data.exchange, true);
          await interaction.editReply(
            ticket.channelId
              ? `Crypto Exchange **${created.data.exchange.exchangeNumber}** opened (${Number(created.data.exchange.serviceFeePercent).toFixed(2)}% auto-fee): <#${ticket.channelId}>`
              : `Crypto Exchange **${created.data.exchange.exchangeNumber}** logged.`
          );
          return;
        }

        const quoteId = cachePendingExchangeQuote({
          sendChainId: quote.sendChainId,
          sendAsset: quote.sendAsset,
          receiveChainId: quote.receiveChainId,
          receiveAsset: quote.receiveAsset,
          amount,
          amountMode,
        });
        await interaction.editReply({
          components: [buildV2ExchangeQuoteContainer(quote, quoteId, amountMode)],
          flags: MessageFlags.IsComponentsV2,
        });
        return;
      }

      if (cmd === 'help') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const container = new ContainerBuilder()
          .setAccentColor(0x7c3aed)
          .addTextDisplayComponents(
            new TextDisplayBuilder().setContent(
              [
                '# VortexShop Bot — Command Reference',
                '• `/exchange` — Live crypto swap desk with auto-generated service fee % (up to $250K)',
                '• `/ticket [item]` — Open a private purchase ticket & auto-track an item',
                '• `/track <item>` — Post a V2 item card with price, stock, image & Buy button',
                '• `/stock [query]` — Browse live inventory with instant Buy buttons',
                '• `/order <order_id>` / `/myorders` — Inspect order details or history',
                '• `/points` — Check loyalty points, VIP tier & referral code',
                '• `/vouch` — Submit a verified buyer review into #vouches',
                '• `/close` — Archive transcript and close active ticket channel',
                '• `/setup` / `/setup-stock` *(Staff)* — Deploy panels & configure stock/sold channels',
                '• `/setup-autosender` *(Staff)* — Auto-Sender dashboard (channel select + 2 buttons + auto 1st tx)',
                '• `/drop` / `/giveaway` / `/flashsale` *(Staff)* — Announcements & timed drops',
                '• `/addstaff` / `/remove` / `/status` *(Staff)* — Ticket members & telemetry',
              ].join('\n')
            )
          );
        await interaction.editReply({
          components: [container],
          flags: MessageFlags.IsComponentsV2,
        });
        return;
      }

      if (cmd === 'stock') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const query = (interaction.options.getString('query') || '').trim();
        const container = buildV2StockPreviewContainer(query);
        await interaction.editReply({
          components: [container],
          flags: MessageFlags.IsComponentsV2,
        });
        return;
      }

      if (cmd === 'myorders') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const container = buildMyOrdersContainer(interaction.user.id, interaction.user.username);
        await interaction.editReply({
          components: [container],
          flags: MessageFlags.IsComponentsV2,
        });
        return;
      }

      if (cmd === 'points') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const container = buildPointsContainer(interaction.user.id, interaction.user.username);
        await interaction.editReply({
          components: [container],
          flags: MessageFlags.IsComponentsV2,
        });
        return;
      }

      if (cmd === 'vouch') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const rating = interaction.options.getInteger('rating', true);
        const comment = interaction.options.getString('comment', true).trim();
        const requestedOrder = (interaction.options.getString('order_id') || '').trim().toUpperCase();
        const userOrders = Object.values(state.orders)
          .filter((o) => o.discordId === interaction.user.id && o.status === 'COMPLETED')
          .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
        const matched = requestedOrder
          ? userOrders.find(
              (o) =>
                o.orderNumber.toUpperCase() === requestedOrder ||
                o.orderNumber.toUpperCase() === `#${requestedOrder}`
            )
          : userOrders[0];

        const vouch = {
          id: `vch_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
          orderNumber: matched?.orderNumber || requestedOrder || 'VERIFIED',
          productId: matched?.items?.[0]?.productId || 'general',
          productName: matched?.items?.[0]?.productName || 'VortexShop Item',
          discordId: interaction.user.id,
          authorName: interaction.user.username,
          rating,
          comment: comment.slice(0, 500),
          source: 'discord',
          createdAt: new Date().toISOString(),
        };
        const posted = await postVouchToChannel(
          vouch,
          interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
          true
        );
        await interaction.editReply(
          posted
            ? `Thank you! Your ${rating}/5 review has been posted to <#${getCfg('vouchChannelId')}>.`
            : 'Thank you! Your vouch was recorded (configure #vouches channel in Admin Dashboard to auto-post).'
        );
        return;
      }

      if (cmd === 'track') {
        await interaction.deferReply();
        const itemQuery = interaction.options.getString('item', true).trim();
        const quantity = interaction.options.getInteger('quantity') ?? 1;
        const matched = findBestCatalogProduct(itemQuery);
        if (!matched) {
          await interaction.editReply(
            `No active catalog item matched "${itemQuery}". Run \`/ticket\` to open a custom item request.`
          );
          return;
        }
        const v2Card = await buildV2ItemTrackerContainer({
          item: {
            productId: matched.id,
            productName: matched.name,
            categoryName: matched.categoryName,
            imageUrl: matched.primaryImageUrl,
            unitPriceCents: matched.priceCents,
            quantity,
          },
          liveProduct: matched,
          requestedByDiscordId: interaction.user.id,
        });
        await interaction.editReply({
          components: [v2Card.container],
          files: v2Card.files.length > 0 ? v2Card.files : undefined,
          flags: MessageFlags.IsComponentsV2,
        });
        return;
      }

      if (cmd === 'order') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const rawId = interaction.options.getString('order_id', true).trim().toUpperCase();
        const normalized = rawId.startsWith('#') ? rawId : `#${rawId}`;
        const order =
          Object.values(state.orders).find(
            (o) =>
              o.orderNumber.toUpperCase() === normalized ||
              o.orderNumber.toUpperCase() === rawId ||
              o.id === rawId
          ) || null;
        if (!order) {
          await interaction.editReply(`Order \`${normalized}\` was not found.`);
          return;
        }
        if (!isStaffInteraction(interaction) && order.discordId !== interaction.user.id) {
          await interaction.editReply('You can only view your own VortexShop orders.');
          return;
        }
        const container = new ContainerBuilder()
          .setAccentColor(0x7c3aed)
          .addTextDisplayComponents(
            new TextDisplayBuilder().setContent(
              [
                `## VortexShop Order \`${order.orderNumber}\``,
                `**Customer:** <@${order.discordId}> (${order.discordUsername})`,
                `**Status:** \`${order.status}\` · **Total:** ${
                  order.totalCents > 0 ? `**${formatCents(order.totalCents)}**` : 'Pending Quote'
                }`,
                '',
                '**Items:**',
                ...order.items.map(
                  (i) =>
                    `• **${i.productName}** (${i.categoryName}) × ${i.quantity} — ${
                      i.unitPriceCents > 0 ? formatCents(i.unitPriceCents * i.quantity) : 'Custom'
                    }`
                ),
              ].join('\n')
            )
          );
        await interaction.editReply({
          components: [container],
          flags: MessageFlags.IsComponentsV2,
        });
        return;
      }

      if (cmd === 'close') {
        await interaction.deferReply();
        const ch = interaction.channel;
        if (!ch || (!ch.name?.startsWith('ticket-') && !ch.name?.startsWith('ex-'))) {
          await interaction.editReply('This command can only be used inside a ticket channel.');
          return;
        }
        const order = Object.values(state.orders).find((o) => o.discordChannelId === ch.id);
        if (order) {
          order.ticketStatus = 'CLOSED';
          saveLocalState();
          await bridgeRequest('/api/bot-bridge/order-status', 'POST', {
            orderNumber: order.orderNumber,
            ticketStatus: 'CLOSED',
            actor: `Discord:${interaction.user.username}`,
            note: 'Closed via /close command',
          });
        }
        await archiveTicketTranscript(ch, order || null, interaction.user.username).catch(() => {});
        await interaction.editReply('Transcript archived. Closing ticket channel in 3 seconds...');
        setTimeout(() => ch.delete('Ticket closed via /close').catch(() => {}), 3000);
        return;
      }

      // Defer IMMEDIATELY within 3 seconds for all staff commands
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });

      if (!isStaffInteraction(interaction)) {
        await interaction.editReply('Restricted: Only authorized VortexShop staff can run this command.');
        return;
      }

      if (cmd === 'setup-stock') {
        const addedCh = interaction.options.getChannel('stock_added');
        const soldCh = interaction.options.getChannel('sold_items');
        if (!addedCh && !soldCh) {
          await interaction.editReply({
            components: [buildSetupStockInteractiveMessage()],
            flags: MessageFlags.IsComponentsV2,
          });
          return;
        }
        const patch = {};
        if (addedCh) {
          state.dynamicConfig.stockAddedChannelId = addedCh.id;
          patch.stockAddedChannelId = addedCh.id;
        }
        if (soldCh) {
          state.dynamicConfig.soldLogChannelId = soldCh.id;
          patch.soldLogChannelId = soldCh.id;
        }
        saveLocalState();
        await bridgeRequest('/api/bot-bridge/config', 'POST', patch);
        await interaction.editReply(
          `Saved stock routing — **Stock Added:** ${
            getCfg('stockAddedChannelId') ? `<#${getCfg('stockAddedChannelId')}>` : '`Unchanged`'
          } · **Sold Items:** ${
            getCfg('soldLogChannelId') ? `<#${getCfg('soldLogChannelId')}>` : '`Unchanged`'
          }.`
        );
        return;
      }

      if (cmd === 'setup-autosender') {
        const targetCh = interaction.options.getChannel('channel');
        let lastNote = '';
        if (targetCh) {
          state.dynamicConfig.autoTxChannelId = targetCh.id;
          state.dynamicConfig.autoTxEnabled = true;
          saveLocalState();
          await bridgeRequest('/api/bot-bridge/config', 'POST', {
            autoTxChannelId: targetCh.id,
            autoTxEnabled: true,
          });
          scheduleNextStandaloneAutoTx();
          const firstRes = await runStandaloneAutoTx({
            force: true,
            channelId: targetCh.id,
            triggeredBy: `Discord:${interaction.user.username}`,
          });
          scheduleNextStandaloneAutoTx();
          lastNote = firstRes.ok
            ? `Sent \`${firstRes.reference}\` to <#${targetCh.id}> (${firstRes.summary})`
            : firstRes.error || '';
        }
        await interaction.editReply({
          components: [buildSetupAutoSenderDashboard(lastNote)],
          flags: MessageFlags.IsComponentsV2,
        });
        return;
      }

      if (cmd === 'drop') {
        const title = interaction.options.getString('title', true).trim();
        const msgText = (interaction.options.getString('message') || '').trim();
        const promoCode = (interaction.options.getString('promo_code') || '').trim().toUpperCase();
        const itemQuery = (interaction.options.getString('item') || '').trim();
        const product = itemQuery ? findBestCatalogProduct(itemQuery) : undefined;
        const ok = await postPromoDropAlert({
          title,
          message: msgText || undefined,
          promoCode: promoCode || undefined,
          product,
        });
        await interaction.editReply(
          ok
            ? `Promo drop published in <#${getCfg('promoDropChannelId')}>.`
            : 'Failed to post drop. Set Promo Drops Channel ID on the Admin Dashboard first.'
        );
        return;
      }

      if (cmd === 'giveaway') {
        const prize = interaction.options.getString('prize', true).trim();
        const minutes = interaction.options.getInteger('minutes') ?? 60;
        const winners = interaction.options.getInteger('winners') ?? 1;
        const gw = await startGiveaway({
          prize,
          durationMinutes: minutes,
          winnerCount: winners,
          channelId: interaction.channelId,
          hostDiscordId: interaction.user.id,
          hostName: interaction.user.username,
        });
        await interaction.editReply(
          gw
            ? `Giveaway started in <#${gw.channelId}> for **${prize}** (${minutes}m, ${winners} winner(s)).`
            : 'Unable to start giveaway. Check bot channel permissions.'
        );
        return;
      }

      if (cmd === 'flashsale') {
        const itemQuery = interaction.options.getString('item', true).trim();
        const discountPercent = interaction.options.getInteger('discount_percent', true);
        const minutes = interaction.options.getInteger('minutes') ?? 30;
        const product = findBestCatalogProduct(itemQuery);
        if (!product) {
          await interaction.editReply(`No catalog product matched "${itemQuery}".`);
          return;
        }
        const sale = await startFlashSale({
          product,
          discountPercent,
          durationMinutes: minutes,
          channelId: interaction.channelId,
        });
        await interaction.editReply(
          sale
            ? `Flash sale launched in <#${sale.channelId}>: **${product.name}** at **${discountPercent}% OFF** (${formatCents(sale.flashPriceCents)}) for ${minutes}m.`
            : 'Failed to launch flash sale.'
        );
        return;
      }

      if (cmd === 'status') {
        const guild = await getTargetGuild();
        const activeTickets = Object.values(state.orders).filter((o) => o.ticketStatus === 'OPEN').length;
        const container = new ContainerBuilder()
          .setAccentColor(0x10b981)
          .addTextDisplayComponents(
            new TextDisplayBuilder().setContent(
              [
                '## VortexShop Self-Hosted Bot Telemetry',
                `**Status:** \`ONLINE\` · **Guild:** ${guild?.name || 'Unlinked'}`,
                `**Active Tickets:** \`${activeTickets}\` · **Synced Items:** \`${state.products.length}\``,
                `**Stock Channels:** Added ${getCfg('stockAddedChannelId') ? `<#${getCfg('stockAddedChannelId')}>` : '`Not Set`'} · Sold ${getCfg('soldLogChannelId') ? `<#${getCfg('soldLogChannelId')}>` : '`Not Set`'}`,
                `**Website Bridge:** ${WEBSITE_URL ? `\`${WEBSITE_URL}\`` : '`Local Offline Mode`'}`,
              ].join('\n')
            )
          );
        await interaction.editReply({
          components: [container],
          flags: MessageFlags.IsComponentsV2,
        });
        return;
      }

      if (cmd === 'setup') {
        const targetChannelId = getCfg('supportChannelId') || interaction.channelId;
        const channel = await interaction.guild?.channels.fetch(targetChannelId).catch(() => null);
        if (!channel || !channel.isTextBased()) {
          await interaction.editReply(
            'Support channel not found. Verify SUPPORT_CHANNEL_ID in .env or run /setup inside a text channel.'
          );
          return;
        }
        await syncWithWebsite();
        const panelContainer = buildV2SetupPanelContainer();
        await channel.send({
          components: [panelContainer],
          flags: MessageFlags.IsComponentsV2,
        });
        await interaction.editReply(
          `Components V2 Purchase & Item Ticket Panel deployed in <#${channel.id}>.`
        );
        return;
      }

      if (cmd === 'addstaff') {
        const member = interaction.options.getUser('member', true);
        const ch = interaction.channel;
        if (!ch || !ch.name?.startsWith('ticket-')) {
          await interaction.editReply('Use inside a ticket channel.');
          return;
        }
        await ch.permissionOverwrites.edit(member.id, {
          ViewChannel: true,
          SendMessages: true,
          ReadMessageHistory: true,
        });
        await interaction.editReply(`Added <@${member.id}> to <#${ch.id}>.`);
        return;
      }

      if (cmd === 'remove') {
        const member = interaction.options.getUser('member', true);
        const ch = interaction.channel;
        if (!ch || !ch.name?.startsWith('ticket-')) {
          await interaction.editReply('Use inside a ticket channel.');
          return;
        }
        await ch.permissionOverwrites.delete(member.id);
        await interaction.editReply(`Removed <@${member.id}> from <#${ch.id}>.`);
      }
      return;
    }

    if (interaction.isStringSelectMenu()) {
      if (interaction.customId !== 'vs_select:QUICK_BUY') return;
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const prod = findBestCatalogProduct('', interaction.values[0]);
      if (!prod) {
        await interaction.editReply('That item is no longer available in the catalog.');
        return;
      }
      const order = createOrderFromDiscordItem({
        discordId: interaction.user.id,
        discordUsername: interaction.user.username,
        itemName: prod.name,
        productId: prod.id,
        quantity: 1,
      });
      const result = await createPurchaseTicket(order, undefined, true);
      if (result.channelId) {
        await interaction.editReply(
          `Ticket **${order.orderNumber}** opened for **${prod.name}** (${formatCents(
            prod.priceCents
          )}): <#${result.channelId}>`
        );
      } else {
        await interaction.editReply(`Order ${order.orderNumber} logged. ${result.note}`);
      }
      return;
    }

    if (interaction.isModalSubmit()) {
      if (interaction.customId === 'vs_modal:OPEN_ITEM_TICKET') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const itemName = interaction.fields.getTextInputValue('item_name').trim();
        const rawQty = parseInt(interaction.fields.getTextInputValue('quantity').trim() || '1', 10);
        const quantity = Number.isFinite(rawQty) && rawQty > 0 ? Math.min(99, rawQty) : 1;
        const notes = interaction.fields.getTextInputValue('notes').trim();
        if (!itemName) {
          await interaction.editReply('Please enter an item name.');
          return;
        }
        const order = createOrderFromDiscordItem({
          discordId: interaction.user.id,
          discordUsername: interaction.user.username,
          itemName,
          quantity,
        });
        const result = await createPurchaseTicket(order, notes || undefined, true);
        if (result.channelId) {
          await interaction.editReply(
            `Ticket **${order.orderNumber}** opened for **${order.items[0].productName}**: <#${result.channelId}>`
          );
        } else {
          await interaction.editReply(`Order ${order.orderNumber} logged. ${result.note}`);
        }
        return;
      }

      if (interaction.customId.startsWith('vs_modal:VOUCH:')) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const orderNumber = interaction.customId.slice('vs_modal:VOUCH:'.length) || 'VERIFIED';
        const rawRating = parseInt(interaction.fields.getTextInputValue('rating').trim() || '5', 10);
        const rating = Number.isFinite(rawRating) ? Math.min(5, Math.max(1, rawRating)) : 5;
        const productInput = interaction.fields.getTextInputValue('product_name').trim();
        const comment = interaction.fields.getTextInputValue('comment').trim();
        const matchedOrder = state.orders[orderNumber];
        const vouch = {
          id: `vch_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
          orderNumber,
          productId: matchedOrder?.items?.[0]?.productId || 'general',
          productName: productInput || matchedOrder?.items?.[0]?.productName || 'VortexShop Item',
          discordId: interaction.user.id,
          authorName: interaction.user.username,
          rating,
          comment: comment.slice(0, 500),
          source: 'discord',
          createdAt: new Date().toISOString(),
        };
        const posted = await postVouchToChannel(
          vouch,
          interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
          true
        );
        await interaction.editReply(
          posted
            ? `Thank you! Your ${rating}/5 review was posted in <#${getCfg('vouchChannelId')}>.`
            : 'Thank you! Your vouch was recorded in VortexShop.'
        );
        return;
      }

      if (interaction.customId.startsWith('vs_modal:TRACK_ITEM:')) {
        await interaction.deferReply();
        const itemName = interaction.fields.getTextInputValue('item_name').trim();
        const rawQty = parseInt(interaction.fields.getTextInputValue('quantity').trim() || '1', 10);
        const quantity = Number.isFinite(rawQty) && rawQty > 0 ? Math.min(99, rawQty) : 1;
        const matched = findBestCatalogProduct(itemName);
        const v2Card = await buildV2ItemTrackerContainer({
          item: {
            productId: matched?.id || 'custom_request',
            productName: matched?.name || itemName,
            categoryName: matched?.categoryName || 'Ticket Request',
            imageUrl: matched?.primaryImageUrl || '',
            unitPriceCents: matched?.priceCents ?? 0,
            quantity,
          },
          liveProduct: matched,
          requestedByDiscordId: interaction.user.id,
        });
        await interaction.editReply({
          components: [v2Card.container],
          files: v2Card.files.length > 0 ? v2Card.files : undefined,
          flags: MessageFlags.IsComponentsV2,
        });
        return;
      }

      if (interaction.customId.startsWith('vs_modal:EXCHANGE_OPEN:')) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const quoteId = interaction.customId.slice('vs_modal:EXCHANGE_OPEN:'.length).trim();
        const pending = pendingExchangeQuotes.get(quoteId);
        if (!pending) {
          await interaction.editReply('This exchange quote expired. Run `/exchange` again for a fresh live rate.');
          return;
        }
        const payoutAddress = interaction.fields.getTextInputValue('payout_address').trim();
        const txHash = interaction.fields.getTextInputValue('tx_hash').trim();
        const note = interaction.fields.getTextInputValue('note').trim();

        const created = await bridgeRequestDetailed('/api/bot-bridge/exchange-created', 'POST', {
          discordId: interaction.user.id,
          discordUsername: interaction.user.username,
          sendChainId: pending.sendChainId,
          sendAsset: pending.sendAsset,
          receiveChainId: pending.receiveChainId,
          receiveAsset: pending.receiveAsset,
          amount: pending.amount,
          amountMode: pending.amountMode,
          payoutAddress,
          txHash: txHash || undefined,
          note: note || undefined,
        });
        if (!created.ok || !created.data?.exchange) {
          await interaction.editReply(created.error || 'Could not create crypto exchange.');
          return;
        }
        pendingExchangeQuotes.delete(quoteId);
        const ticket = await createExchangeTicketChannel(created.data.exchange, true);
        await interaction.editReply(
          ticket.channelId
            ? `Crypto Exchange **${created.data.exchange.exchangeNumber}** opened (${Number(created.data.exchange.serviceFeePercent).toFixed(2)}% auto-fee · Net: \`${formatCryptoPrecision(created.data.exchange.receiveAmount, created.data.exchange.receiveAsset)} ${created.data.exchange.receiveAsset}\`): <#${ticket.channelId}>`
            : `Crypto Exchange **${created.data.exchange.exchangeNumber}** saved.`
        );
      }
      return;
    }

    if (interaction.isButton()) {
      const id = interaction.customId;

      if (id === 'vs_support:OPEN_ITEM') {
        await interaction.showModal(buildOpenItemTicketModal());
        return;
      }

      if (id.startsWith('vs_vouch:OPEN:')) {
        const orderNum = id.slice('vs_vouch:OPEN:'.length) || 'GENERAL';
        await interaction.showModal(buildVouchModal(orderNum));
        return;
      }

      if (id.startsWith('vs_ticket:TRACK_ITEM:')) {
        const orderNum = id.split(':')[2] || '';
        await interaction.showModal(
          buildOpenItemTicketModal(
            `vs_modal:TRACK_ITEM:${orderNum}`,
            'Track / Add Item in Ticket'
          )
        );
        return;
      }

      if (id.startsWith('vs_ex_open:')) {
        const quoteId = id.slice('vs_ex_open:'.length).trim();
        const pending = pendingExchangeQuotes.get(quoteId);
        if (!pending) {
          await interaction.reply({
            content: 'This exchange quote expired. Run `/exchange` again for a fresh live rate.',
            flags: MessageFlags.Ephemeral,
          });
          return;
        }
        const modal = new ModalBuilder()
          .setCustomId(`vs_modal:EXCHANGE_OPEN:${quoteId}`)
          .setTitle(`Swap to ${pending.receiveAsset}`);
        modal.addComponents(
          new ActionRowBuilder().addComponents(
            new TextInputBuilder()
              .setCustomId('payout_address')
              .setLabel(`Your ${pending.receiveAsset} (${pending.receiveChainId}) Address`)
              .setStyle(TextInputStyle.Short)
              .setPlaceholder('Paste your destination payout wallet address')
              .setRequired(true)
          ),
          new ActionRowBuilder().addComponents(
            new TextInputBuilder()
              .setCustomId('tx_hash')
              .setLabel('Deposit TX Hash (Optional if sending in ticket)')
              .setStyle(TextInputStyle.Short)
              .setRequired(false)
          ),
          new ActionRowBuilder().addComponents(
            new TextInputBuilder()
              .setCustomId('note')
              .setLabel('Optional Swap Note')
              .setStyle(TextInputStyle.Paragraph)
              .setRequired(false)
          )
        );
        await interaction.showModal(modal);
        return;
      }

      if (id.startsWith('vs_giveaway:JOIN:')) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const gwId = id.slice('vs_giveaway:JOIN:'.length);
        const gw = state.giveaways.find((g) => g.id === gwId);
        if (!gw || gw.status !== 'ACTIVE' || Date.now() >= new Date(gw.endsAt).getTime()) {
          await interaction.editReply('This giveaway has already ended.');
          return;
        }
        if (gw.entries.includes(interaction.user.id)) {
          await interaction.editReply(`You are already entered in the **${gw.prize}** giveaway!`);
          return;
        }
        gw.entries.push(interaction.user.id);
        saveLocalState();
        await interaction.message
          ?.edit({ components: [buildGiveawayContainer(gw)], flags: MessageFlags.IsComponentsV2 })
          .catch(() => {});
        await interaction.editReply(
          `Entry confirmed for **${gw.prize}**! (${gw.entries.length} total participant${gw.entries.length === 1 ? '' : 's'}).`
        );
        return;
      }

      if (id.startsWith('vs_flashsale:CLAIM:')) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const saleId = id.slice('vs_flashsale:CLAIM:'.length);
        const sale = state.flashSales.find((s) => s.id === saleId);
        if (!sale || sale.status !== 'ACTIVE' || Date.now() >= new Date(sale.endsAt).getTime()) {
          await interaction.editReply('This flash sale has ended.');
          return;
        }
        sale.claimedCount += 1;
        saveLocalState();
        await interaction.message
          ?.edit({ components: [buildFlashSaleContainer(sale)], flags: MessageFlags.IsComponentsV2 })
          .catch(() => {});
        const order = createOrderFromDiscordItem({
          discordId: interaction.user.id,
          discordUsername: interaction.user.username,
          itemName: sale.productName,
          productId: sale.productId,
          quantity: 1,
        });
        if (order.items[0]) {
          order.items[0].unitPriceCents = sale.flashPriceCents;
        }
        order.subtotalCents = sale.flashPriceCents;
        order.totalCents = sale.flashPriceCents;
        const result = await createPurchaseTicket(
          order,
          `Flash Sale (${sale.discountPercent}% OFF · ${formatCents(sale.flashPriceCents)})`,
          true
        );
        await interaction.editReply(
          result.channelId
            ? `Flash Deal **${order.orderNumber}** claimed for **${formatCents(sale.flashPriceCents)}**! Ticket: <#${result.channelId}>`
            : `Flash Deal **${order.orderNumber}** logged! ${result.note}`
        );
        return;
      }

      if (id === 'vs_support:STOCK_PREVIEW') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const container = buildV2StockPreviewContainer('');
        await interaction.editReply({
          components: [container],
          flags: MessageFlags.IsComponentsV2,
        });
        return;
      }

      if (id.startsWith('vs_quickbuy:')) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const productId = id.slice('vs_quickbuy:'.length);
        const prod = findBestCatalogProduct('', productId);
        if (!prod) {
          await interaction.editReply('That item is no longer available.');
          return;
        }
        const order = createOrderFromDiscordItem({
          discordId: interaction.user.id,
          discordUsername: interaction.user.username,
          itemName: prod.name,
          productId: prod.id,
          quantity: 1,
        });
        const result = await createPurchaseTicket(order, undefined, true);
        if (result.channelId) {
          await interaction.editReply(
            `Ticket **${order.orderNumber}** opened for **${prod.name}**: <#${result.channelId}>`
          );
        } else {
          await interaction.editReply(`Order ${order.orderNumber} logged. ${result.note}`);
        }
        return;
      }

      if (id === 'vs_support:OPEN') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const ch = await createSupportTicketChannel(
          interaction.user.id,
          interaction.user.username
        );
        if (!ch) {
          await interaction.editReply(
            'Ticket creation unavailable. Check GUILD_ID & TICKET_CATEGORY_ID in .env.'
          );
          return;
        }
        await interaction.editReply(`Your support ticket is ready: <#${ch.id}>`);
        return;
      }

      if (id.startsWith('vs_order:') || id.startsWith('vs_ticket:')) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        if (!isStaffInteraction(interaction)) {
          await interaction.editReply(
            'Only authorized VortexShop staff can update order fulfillment states.'
          );
          return;
        }
        const [, action, orderNumber] = id.split(':');

        if (id.startsWith('vs_ticket:CLOSE')) {
          const linkedOrder = state.orders[orderNumber] || null;
          if (linkedOrder) {
            linkedOrder.ticketStatus = 'CLOSED';
            saveLocalState();
          }
          await bridgeRequest('/api/bot-bridge/order-status', 'POST', {
            orderNumber,
            ticketStatus: 'CLOSED',
            actor: `Discord:${interaction.user.username}`,
            note: 'Closed via Discord ticket button',
          });
          await interaction.editReply('Archiving transcript & closing ticket channel in 3 seconds...');
          const ch = interaction.channel;
          if (ch) {
            await archiveTicketTranscript(ch, linkedOrder, interaction.user.username).catch(() => {});
            await ch.send('Ticket closed by staff. Transcript archived — deleting channel in 3 seconds...').catch(() => {});
            setTimeout(() => ch.delete('Ticket closed by staff').catch(() => {}), 3000);
          }
          return;
        }

        const newStatus = action;
        const localOrder = state.orders[orderNumber];
        const now = new Date().toISOString();
        let localApplied = [];
        if (localOrder) {
          localOrder.status = newStatus;
          if (['PAID', 'PROCESSING', 'COMPLETED'].includes(newStatus)) {
            localOrder.paymentStatus = 'PAID';
          } else if (newStatus === 'AWAITING_PAYMENT') {
            localOrder.paymentStatus = 'AWAITING';
          } else if (newStatus === 'CANCELLED') {
            localOrder.paymentStatus = localOrder.paymentStatus === 'PAID' ? 'REFUNDED' : 'UNPAID';
          }
          if (newStatus === 'COMPLETED') {
            localOrder.completedAt = localOrder.completedAt || now;
            localApplied = applyCompletedSaleLocally(localOrder);
          }
          localOrder.updatedAt = now;
          saveLocalState();
        }

        const synced = await bridgeRequest('/api/bot-bridge/order-status', 'POST', {
          orderNumber,
          status: newStatus,
          actor: `Discord:${interaction.user.username}`,
          note: `Updated via Discord ticket button by ${interaction.user.username}`,
          orderSnapshot: localOrder || undefined,
        });

        const updatedOrder = synced?.order || localOrder;
        const appliedSales = synced?.appliedSales?.length ? synced.appliedSales : localApplied;

        if (synced?.appliedSales?.length) {
          for (const sale of synced.appliedSales) {
            const p = findBestCatalogProduct(sale.productName, sale.productId);
            if (p && !localApplied.some((x) => x.productId === p.id)) {
              const qty = Math.max(1, Number(sale.quantity) || 1);
              p.salesCount = (Number(p.salesCount) || 0) + qty;
              p.stock = Math.max(0, (Number(p.stock) || 0) - qty);
              p.status = p.stock === 0 ? 'out_of_stock' : 'available';
            }
          }
          saveLocalState();
        }

        let receiptDelivery = null;
        if (updatedOrder) {
          try {
            const refreshed = await buildV2PurchaseTicketContainer({
              order: updatedOrder,
              items: updatedOrder.items || [],
              buyerNote: updatedOrder.buyerNote,
            });
            await interaction.message.edit({
              components: [refreshed.container],
              ...(refreshed.files.length > 0 ? { files: refreshed.files, attachments: [] } : {}),
              flags: MessageFlags.IsComponentsV2,
            });
          } catch {
            // Ignore uneditable message errors
          }

          if (newStatus === 'COMPLETED') {
            receiptDelivery = await dispatchCompletionReceipts({
              guild: interaction.guild,
              order: updatedOrder,
              appliedSales,
              actorName: interaction.user.username,
              ticketChannel: interaction.channel,
              postToTicketChannel: true,
            }).catch(() => null);
          }
        }

        const soldNote =
          appliedSales.length > 0
            ? ` Catalog updated: ${appliedSales.map((s) => `${s.productName} (+${s.quantity} sold)`).join(', ')}.`
            : '';

        const receiptTargets = [];
        if (receiptDelivery?.ticketSent) receiptTargets.push('ticket');
        if (receiptDelivery?.notificationSent) receiptTargets.push('notification channel');
        if (receiptDelivery?.buyerDmSent) receiptTargets.push('buyer DM');
        const receiptNote =
          newStatus === 'COMPLETED'
            ? receiptTargets.length > 0
              ? ` Receipt sent to ${receiptTargets.join(', ')}.${
                  !receiptDelivery?.buyerDmSent ? ' (Buyer DM unavailable — DMs may be closed.)' : ''
                }`
              : ''
            : '';

        await interaction.editReply(
          `Order **${orderNumber}** updated to **${newStatus}**${
            synced ? ' and synced to VortexShop.' : '.'
          }${soldNote}${receiptNote}`
        );
        return;
      }

      if (id.startsWith('vs_ex_refresh:')) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const quoteId = id.slice('vs_ex_refresh:'.length).trim();
        const pending = pendingExchangeQuotes.get(quoteId);
        if (!pending) {
          await interaction.editReply('Quote expired. Run `/exchange` again.');
          return;
        }
        const refreshed = await bridgeRequestDetailed('/api/bot-bridge/exchange-quote', 'POST', pending);
        if (!refreshed.ok || !refreshed.data?.quote) {
          await interaction.editReply(refreshed.error || 'Could not refresh live rate.');
          return;
        }
        await interaction.editReply({
          components: [buildV2ExchangeQuoteContainer(refreshed.data.quote, quoteId, pending.amountMode)],
          flags: MessageFlags.IsComponentsV2,
        });
        return;
      }

      if (id.startsWith('vs_ex:') || id.startsWith('vs_ex_ticket:')) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        if (!isStaffInteraction(interaction)) {
          await interaction.editReply('Only authorized VortexShop staff can update crypto exchanges.');
          return;
        }
        const [, action, exchangeNumber] = id.split(':');
        if (id.startsWith('vs_ex_ticket:CLOSE')) {
          const ch = interaction.channel;
          if (ch) {
            await archiveTicketTranscript(ch, null, interaction.user.username).catch(() => {});
            await ch.send('Exchange ticket archived by staff. Deleting channel in 3 seconds...').catch(() => {});
            setTimeout(() => ch.delete('Exchange ticket closed by staff').catch(() => {}), 3000);
          }
          await interaction.editReply('Archiving swap ticket transcript & closing channel in 3 seconds...');
          return;
        }

        const synced = await bridgeRequestDetailed('/api/bot-bridge/exchange-status', 'POST', {
          exchangeNumber,
          status: action,
          actor: `Discord:${interaction.user.username}`,
          note: `Updated via Discord swap ticket by ${interaction.user.username}`,
        });
        if (!synced.ok || !synced.data?.exchange) {
          await interaction.editReply(synced.error || `Exchange ${exchangeNumber} not found.`);
          return;
        }
        const updatedEx = synced.data.exchange;
        state.cryptoExchanges[updatedEx.exchangeNumber] = updatedEx;
        saveLocalState();

        await interaction.message
          ?.edit({ components: [buildV2ExchangeTicketContainer(updatedEx)], flags: MessageFlags.IsComponentsV2 })
          .catch(() => {});

        if (action === 'COMPLETED') {
          await dispatchExchangeCompletionReceipts({
            exchange: updatedEx,
            actorName: interaction.user.username,
            ticketChannel: interaction.channel,
          });
        }

        await interaction.editReply(
          action === 'COMPLETED'
            ? `Exchange **${updatedEx.exchangeNumber}** marked **COMPLETED**. Service fee profit of **${formatCents(updatedEx.feeUsdCents)}** (${Number(updatedEx.serviceFeePercent).toFixed(2)}%) recorded!`
            : `Exchange **${updatedEx.exchangeNumber}** updated to **${action}**.`
        );
        return;
      }

      if (id.startsWith('vs_autosender:')) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        if (!isStaffInteraction(interaction)) {
          await interaction.editReply('Restricted: Only authorized VortexShop staff can control Auto-Sender.');
          return;
        }
        const action = id.slice('vs_autosender:'.length);

        if (action === 'TOGGLE') {
          const nextEnabled = !isStandaloneAutoTxEnabled();
          state.dynamicConfig.autoTxEnabled = nextEnabled;
          const patch = { autoTxEnabled: nextEnabled };
          if (nextEnabled && !getCfg('autoTxChannelId') && interaction.channelId) {
            state.dynamicConfig.autoTxChannelId = interaction.channelId;
            patch.autoTxChannelId = interaction.channelId;
          }
          saveLocalState();
          await bridgeRequest('/api/bot-bridge/config', 'POST', patch);
          scheduleNextStandaloneAutoTx();

          const note = nextEnabled
            ? `Auto-Sender enabled by ${interaction.user.username} (< 10m random loop)`
            : `Auto-Sender paused by ${interaction.user.username}`;
          await interaction.message
            ?.edit({
              components: [buildSetupAutoSenderDashboard(note)],
              flags: MessageFlags.IsComponentsV2,
            })
            .catch(() => {});

          await interaction.editReply(
            nextEnabled
              ? '**Auto Transaction Sender ENABLED** (< 10m random interval).'
              : '**Auto Transaction Sender PAUSED**.'
          );
          return;
        }

        if (action === 'SEND_FIRST') {
          const fallbackCh =
            getCfg('autoTxChannelId') ||
            getCfg('soldLogChannelId') ||
            getCfg('orderNotificationChannelId') ||
            getCfg('supportChannelId') ||
            interaction.channelId;
          if (!getCfg('autoTxChannelId') && fallbackCh) {
            state.dynamicConfig.autoTxChannelId = fallbackCh;
          }
          state.dynamicConfig.autoTxEnabled = true;
          saveLocalState();
          await bridgeRequest('/api/bot-bridge/config', 'POST', {
            autoTxChannelId: getCfg('autoTxChannelId') || fallbackCh,
            autoTxEnabled: true,
          });

          const firstRes = await runStandaloneAutoTx({
            force: true,
            channelId: fallbackCh,
            triggeredBy: `Discord:${interaction.user.username}`,
          });
          scheduleNextStandaloneAutoTx();

          const note = firstRes.ok
            ? `Sent \`${firstRes.reference}\`${fallbackCh ? ` to <#${fallbackCh}>` : ''} (${firstRes.summary})`
            : firstRes.error || 'Could not dispatch transaction';
          await interaction.message
            ?.edit({
              components: [buildSetupAutoSenderDashboard(note)],
              flags: MessageFlags.IsComponentsV2,
            })
            .catch(() => {});

          await interaction.editReply(
            firstRes.ok
              ? `First transaction **${firstRes.reference}** sent${fallbackCh ? ` to <#${fallbackCh}>` : ''}! (${firstRes.summary})`
              : `Unable to send transaction: ${firstRes.error || 'Unknown error'}`
          );
        }
      }
    }
  } catch (err) {
    console.error('[VortexBot] Interaction error:', err);
    if (interaction.isRepliable()) {
      const msg = err instanceof Error ? err.message : 'Interaction error';
      if (interaction.deferred || interaction.replied) {
        await interaction.editReply(`Error: ${msg}`).catch(() => {});
      } else {
        await interaction
          .reply({ content: `Error: ${msg}`, flags: MessageFlags.Ephemeral })
          .catch(() => {});
      }
    }
  }
});
}

// Render.com Web Service Health Check Server (binds immediately when PORT is provided)
const HEALTH_PORT = process.env.PORT ? Number(process.env.PORT) : 0;
if (HEALTH_PORT > 0) {
  const healthServer = http.createServer((req, res) => {
    if (req.url === '/' || req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          service: 'vortexshop-discord-bot',
          prefix: COMMAND_PREFIX,
          botReady: client.isReady(),
          botTag: client.user?.tag || null,
          guilds: client.guilds.cache.size,
          syncedItems: state.products.length,
          websiteBridgeConfigured: Boolean(WEBSITE_URL && VORTEX_BRIDGE_SECRET),
          uptimeSeconds: Math.floor(process.uptime()),
        })
      );
      return;
    }
    res.writeHead(404);
    res.end('Not Found');
  });
  healthServer.listen(HEALTH_PORT, '0.0.0.0', () => {
    console.log(`[VortexBot] Render health check server listening on 0.0.0.0:${HEALTH_PORT}`);
  });
}

process.on('SIGTERM', () => {
  console.log('[VortexBot] Received SIGTERM, shutting down gracefully...');
  client.destroy();
  process.exit(0);
});

process.on('unhandledRejection', (err) => {
  console.error('[VortexBot] Unhandled promise rejection:', err);
});

process.on('uncaughtException', (err) => {
  console.error('[VortexBot] Uncaught exception:', err);
});

async function startBot(withMessageContent = true) {
  client = createClientInstance(withMessageContent);
  bindClientListeners(client);
  try {
    await client.login(BOT_TOKEN);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (withMessageContent && /disallowed intents/i.test(msg)) {
      console.warn(
        `[VortexBot] Message Content Intent is disabled in Discord Developer Portal -> Bot. Retrying without prefix (${COMMAND_PREFIX}) listener. Enable "Message Content Intent" to use ${COMMAND_PREFIX} commands!`
      );
      await client.destroy().catch(() => {});
      return startBot(false);
    }
    console.error('[VortexBot] Login failed:', msg);
    process.exit(1);
  }
}

startBot(true);
