import fs from 'fs';
import http from 'http';
import path from 'path';
import dotenv from 'dotenv';
import {
  ActionRowBuilder,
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
// CONFIGURATION
// ============================================================================
const BOT_TOKEN = sanitizeSecret(process.env.DISCORD_BOT_TOKEN || '');
const GUILD_ID = (process.env.GUILD_ID || '').trim();
const TICKET_CATEGORY_ID = (process.env.TICKET_CATEGORY_ID || '').trim();
const ORDER_NOTIFICATION_CHANNEL_ID = (process.env.ORDER_NOTIFICATION_CHANNEL_ID || '').trim();
const RECEIPT_CHANNEL_ID = (process.env.RECEIPT_CHANNEL_ID || '').trim();
const STAFF_ROLE_ID = (process.env.STAFF_ROLE_ID || '').trim();
const SUPPORT_CHANNEL_ID = (process.env.SUPPORT_CHANNEL_ID || '').trim();
const WEBSITE_URL = (process.env.WEBSITE_URL || '').trim().replace(/\/$/, '');
const VORTEX_BRIDGE_SECRET = (process.env.VORTEX_BRIDGE_SECRET || '').trim();
const SYNC_INTERVAL_MS = Math.max(2500, Number(process.env.SYNC_INTERVAL_MS || 4000));
const COMMAND_PREFIX = (process.env.COMMAND_PREFIX || '$').trim() || '$';

if (!BOT_TOKEN) {
  console.error('[VortexBot] Missing DISCORD_BOT_TOKEN in .env');
  process.exit(1);
}

// ============================================================================
// LOCAL STATE + AUTO-NOTIFY STATE + WEBSITE BRIDGE SYNC
// ============================================================================
const DATA_DIR = path.resolve(process.cwd(), 'data');
const LOCAL_STATE_PATH = path.join(DATA_DIR, 'bot-state.json');

const state = {
  categories: [],
  products: [],
  orders: {},
  dispatchedOrderNumbers: new Set(),
  notify: {
    enabled: false,
    channelId: ORDER_NOTIFICATION_CHANNEL_ID || SUPPORT_CHANNEL_ID || '',
    hasBaseline: false,
    productStockMap: {},
    soldOrderMap: {},
  },
};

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
    if (raw.notify && typeof raw.notify === 'object') {
      state.notify = {
        enabled: Boolean(raw.notify.enabled),
        channelId: String(
          raw.notify.channelId || ORDER_NOTIFICATION_CHANNEL_ID || SUPPORT_CHANNEL_ID || ''
        ),
        hasBaseline: Boolean(raw.notify.hasBaseline),
        productStockMap:
          raw.notify.productStockMap && typeof raw.notify.productStockMap === 'object'
            ? raw.notify.productStockMap
            : {},
        soldOrderMap:
          raw.notify.soldOrderMap && typeof raw.notify.soldOrderMap === 'object'
            ? raw.notify.soldOrderMap
            : {},
      };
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
          notify: state.notify,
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

function resolvePublicImageUrl(imageUrl) {
  if (!imageUrl || typeof imageUrl !== 'string') return undefined;
  const trimmed = imageUrl.trim();
  let fullUrl = trimmed;
  if (WEBSITE_URL && trimmed.startsWith('/')) {
    fullUrl = `${WEBSITE_URL}${trimmed}`;
  }
  try {
    const parsed = new URL(fullUrl);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
  } catch {
    return undefined;
  }
  return undefined;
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

// ============================================================================
// INPUT PARSING & STRICT STOCK VALIDATION
// ============================================================================
function parseItemAndQuantity(rawInput, defaultQty = 1) {
  const trimmed = String(rawInput || '').trim();
  const safeDefault = Math.max(1, Math.min(99, Math.floor(defaultQty || 1)));
  if (!trimmed) {
    return { itemQuery: '', quantity: safeDefault };
  }

  const trailingMatch = trimmed.match(/^(.*?)(?:\s+x|\s+)(\d{1,2})$/i);
  if (trailingMatch) {
    const possibleName = trailingMatch[1].trim();
    const possibleQty = parseInt(trailingMatch[2], 10);
    if (
      possibleName.length > 0 &&
      Number.isFinite(possibleQty) &&
      possibleQty >= 1 &&
      possibleQty <= 99
    ) {
      return { itemQuery: possibleName, quantity: possibleQty };
    }
  }

  return { itemQuery: trimmed, quantity: safeDefault };
}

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
    const byId = active.find((p) => String(p.id) === String(productId));
    if (byId) return byId;
  }
  if (!query) return undefined;
  return findCatalogMatches(query)[0];
}

function checkStockAvailability({ query = '', productId = '', requestedQty = 1 }) {
  const cleanQuery = String(query || '').trim();
  const qty = Math.max(1, Math.min(99, Math.floor(requestedQty || 1)));
  const matched = findBestCatalogProduct(cleanQuery, productId);

  if (!matched) {
    return {
      ok: false,
      matched: null,
      quantity: qty,
      reason: `Ticket declined — **no available stock** for **${
        cleanQuery || 'this item'
      }**. This item is not on the website.`,
    };
  }

  const availableStock = Number(matched.stock ?? 0);
  if (availableStock <= 0) {
    return {
      ok: false,
      matched,
      quantity: qty,
      reason: `Ticket declined — **no available stock** for **${
        matched.name
      }**. It is currently out of stock on the website.`,
    };
  }

  if (availableStock < qty) {
    return {
      ok: false,
      matched,
      quantity: qty,
      reason: `Ticket declined — **no available stock** for **${
        matched.name
      } × ${qty}**. Only \`${availableStock}\` left in stock on the website.`,
    };
  }

  return {
    ok: true,
    matched,
    quantity: qty,
    reason: null,
  };
}

function formatPriceText(unitPrice, liveProduct) {
  if (unitPrice <= 0) return 'Pending Staff Quote';
  if (liveProduct?.compareAtPriceCents && liveProduct.compareAtPriceCents > unitPrice) {
    return `**${formatCents(unitPrice)}** ~~${formatCents(liveProduct.compareAtPriceCents)}~~`;
  }
  return `**${formatCents(unitPrice)}**`;
}

function formatStockText(liveProduct) {
  if (!liveProduct || Number(liveProduct.stock ?? 0) <= 0) return 'No available stock';
  return `In Stock (${liveProduct.stock} left)`;
}

// ============================================================================
// STOCK DEDUCTION ON COMPLETED ORDERS
// ============================================================================
async function applyCompletedOrderStockDeduction(order) {
  if (!order || String(order.status || '').toUpperCase() !== 'COMPLETED') return false;
  if (order.stockDeducted) return false;

  const items = Array.isArray(order.items) ? order.items : [];
  if (items.length === 0) {
    order.stockDeducted = true;
    saveLocalState();
    return false;
  }

  const adjustments = [];

  for (const item of items) {
    const qty = Math.max(1, Math.min(99, Math.floor(Number(item.quantity || 1))));
    const matched = findBestCatalogProduct(item.productName, item.productId);
    if (matched) {
      const prevStock = Number(matched.stock ?? 0);
      const nextStock = Math.max(0, prevStock - qty);
      matched.stock = nextStock;
      if (state.notify?.productStockMap && matched.id !== undefined) {
        state.notify.productStockMap[String(matched.id)] = nextStock;
      }
      adjustments.push({
        productId: matched.id,
        productName: matched.name,
        soldQuantity: qty,
        previousStock: prevStock,
        newStock: nextStock,
      });
    }
  }

  order.stockDeducted = true;
  order.stockDeductedAt = new Date().toISOString();
  state.orders[order.orderNumber] = order;
  saveLocalState();

  if (adjustments.length > 0) {
    await bridgeRequest('/api/bot-bridge/stock-adjust', 'POST', {
      orderNumber: order.orderNumber,
      adjustments,
    }).catch(() => {});
  }

  return adjustments.length > 0;
}

// ============================================================================
// TICKET CLOSE RECEIPT + IMAGE EXTRACTOR + BUYER DM RECEIPT
// ============================================================================
async function extractImageFromChannelMessages(channel) {
  if (!channel || !channel.messages) return undefined;
  try {
    const messages = await channel.messages.fetch({ limit: 35 });
    const sorted = Array.from(messages.values()).sort(
      (a, b) => Number(b.createdTimestamp || 0) - Number(a.createdTimestamp || 0)
    );

    for (const msg of sorted) {
      if (msg.attachments && msg.attachments.size > 0) {
        for (const att of msg.attachments.values()) {
          const ct = String(att.contentType || '').toLowerCase();
          const url = resolvePublicImageUrl(att.url || att.proxyURL || '');
          if (url && (ct.startsWith('image/') || /\.(png|jpe?g|webp|gif)(\?|$)/i.test(url))) {
            return url;
          }
        }
      }

      if (msg.embeds && msg.embeds.length > 0) {
        for (const emb of msg.embeds) {
          const embImg = resolvePublicImageUrl(emb.image?.url || emb.thumbnail?.url || '');
          if (embImg) return embImg;
        }
      }

      const rawUrlMatch = String(msg.content || '').match(
        /https?:\/\/[^\s<>()]+?\.(?:png|jpe?g|webp|gif)(?:\?[^\s<>()]*)?/i
      );
      if (rawUrlMatch) {
        const directUrl = resolvePublicImageUrl(rawUrlMatch[0]);
        if (directUrl) return directUrl;
      }
    }
  } catch (err) {
    console.warn('[VortexBot] Could not scan channel for image:', err.message);
  }
  return undefined;
}

function buildTicketCloseReceiptContainer({
  channel,
  order,
  closedByUser,
  pictureUrl,
  buyerNote,
  forBuyerDm = false,
}) {
  const container = new ContainerBuilder().setAccentColor(0x10b981);
  const ticketRef = order?.orderNumber || channel?.name || 'Ticket';
  const receiptCode = `RCPT-${String(Date.now()).slice(-6)}`;
  const hasBuyerId = /^\d{15,22}$/.test(String(order?.discordId || ''));
  const buyerLabel = hasBuyerId
    ? `<@${order.discordId}> (${order.discordUsername || 'Buyer'})`
    : order?.discordUsername || 'Support Ticket';
  const closedByLabel = closedByUser ? `<@${closedByUser.id}> (${closedByUser.username})` : 'Staff';
  const closedAtText = new Date().toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
  const orderStatusText = order?.status || 'CLOSED';
  const paymentStatusText =
    order?.paymentStatus ||
    (['COMPLETED', 'PAID', 'PROCESSING'].includes(orderStatusText) ? 'PAID' : 'UNPAID');

  const lines = [
    `# VortexShop · Official Receipt \`${receiptCode}\``,
    `**Order / Ticket:** \`${ticketRef}\`  ·  **Channel:** \`#${channel?.name || 'closed-ticket'}\``,
    `**Buyer:** ${buyerLabel}${hasBuyerId ? `  ·  **Buyer ID:** \`${order.discordId}\`` : ''}`,
    `**Payment:** \`${paymentStatusText}\`  ·  **Order Status:** \`${orderStatusText}\``,
    `**Closed By:** ${closedByLabel}  ·  **Closed At:** \`${closedAtText}\``,
  ];

  if (buyerNote) {
    lines.push(`**Note / Delivery:** ${String(buyerNote).slice(0, 250)}`);
  }

  if (order && Array.isArray(order.items) && order.items.length > 0) {
    const itemsSummary = order.items
      .map((i) => {
        const liveProd = findBestCatalogProduct(i.productName, i.productId);
        const stockLeftText = liveProd ? ` · \`${Number(liveProd.stock ?? 0)} left\`` : '';
        const linePrice =
          i.unitPriceCents > 0 ? formatCents(i.unitPriceCents * i.quantity) : 'Pending Quote';
        return `• **${i.productName}** (${i.categoryName || 'General'}) × \`${i.quantity}\` — ${linePrice}${stockLeftText}`;
      })
      .join('\n');

    lines.push(
      `**Total Amount:** ${
        order.totalCents > 0 ? `**${formatCents(order.totalCents)}**` : 'Pending Quote'
      }`
    );
    lines.push(`**Items Sold:**\n${itemsSummary}`);
  } else {
    lines.push('**Type:** Support / General Ticket');
  }

  lines.push(
    forBuyerDm
      ? '-# Thank you for purchasing at VortexShop. Keep this receipt for your records.'
      : pictureUrl
        ? '-# Receipt image sourced from order notification / ticket channel'
        : '-# No receipt image found in order notification or ticket channel'
  );

  container.addTextDisplayComponents(new TextDisplayBuilder().setContent(lines.join('\n')));

  if (pictureUrl) {
    container.addSeparatorComponents(
      new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
    );
    container.addMediaGalleryComponents(
      new MediaGalleryBuilder().addItems(
        new MediaGalleryItemBuilder()
          .setURL(pictureUrl)
          .setDescription(`Receipt image for #${channel?.name || 'ticket'}`.slice(0, 120))
      )
    );
  }

  return container;
}

async function sendBuyerReceiptDm({ order, channel, closedByUser, pictureUrl, buyerNote }) {
  const buyerId = String(order?.discordId || '').trim();
  if (!/^\d{15,22}$/.test(buyerId)) return false;

  try {
    const buyerUser = await client.users.fetch(buyerId);
    if (!buyerUser) return false;

    const dmContainer = buildTicketCloseReceiptContainer({
      channel,
      order,
      closedByUser,
      pictureUrl,
      buyerNote,
      forBuyerDm: true,
    });

    await buyerUser.send({
      components: [dmContainer],
      flags: MessageFlags.IsComponentsV2,
    });
    return true;
  } catch (err) {
    if (err?.code === 50007) {
      console.log(`[VortexBot] Buyer ${buyerId} has DMs disabled; skipped DM receipt.`);
    } else {
      console.warn(`[VortexBot] Failed to send DM receipt to buyer ${buyerId}:`, err.message);
    }
    return false;
  }
}

async function sendTicketCloseReceipt({ channel, closedByUser, fallbackGuild = null }) {
  if (!channel) return;
  const guild = await getTargetGuild(fallbackGuild || channel.guild);
  const targetChannelId =
    ORDER_NOTIFICATION_CHANNEL_ID ||
    RECEIPT_CHANNEL_ID ||
    state.notify.channelId ||
    SUPPORT_CHANNEL_ID ||
    '';

  const order = Object.values(state.orders).find((o) => o.discordChannelId === channel.id) || null;
  if (order && String(order.status || '').toUpperCase() === 'COMPLETED') {
    await applyCompletedOrderStockDeduction(order);
  }

  const notifChannel =
    ORDER_NOTIFICATION_CHANNEL_ID &&
    ((guild && (await guild.channels.fetch(ORDER_NOTIFICATION_CHANNEL_ID).catch(() => null))) ||
      (await client.channels.fetch(ORDER_NOTIFICATION_CHANNEL_ID).catch(() => null)));

  const notifChannelPicture = await extractImageFromChannelMessages(notifChannel);
  const ticketChannelPicture = await extractImageFromChannelMessages(channel);
  const fallbackOrderPicture = resolvePublicImageUrl(order?.items?.[0]?.imageUrl || '');
  const pictureUrl = notifChannelPicture || ticketChannelPicture || fallbackOrderPicture;
  const buyerNote = order?.buyerNote || '';

  if (targetChannelId) {
    const receiptChannel =
      (guild && (await guild.channels.fetch(targetChannelId).catch(() => null))) ||
      (await client.channels.fetch(targetChannelId).catch(() => null));

    if (receiptChannel && receiptChannel.isTextBased()) {
      const receiptContainer = buildTicketCloseReceiptContainer({
        channel,
        order,
        closedByUser,
        pictureUrl,
        buyerNote,
        forBuyerDm: false,
      });

      await receiptChannel
        .send({
          components: [receiptContainer],
          flags: MessageFlags.IsComponentsV2,
        })
        .catch((err) => {
          console.warn('[VortexBot] Failed to send ticket close receipt:', err.message);
        });
    }
  }

  await sendBuyerReceiptDm({
    order,
    channel,
    closedByUser,
    pictureUrl,
    buyerNote,
  });
}

// ============================================================================
// AUTO-NOTIFY STOCK ADDED & STUFF SOLD ENGINE
// ============================================================================
function buildStockAddedNotifyContainer(product, addedQty, newStock) {
  const title = (product.name || 'Item').slice(0, 100);
  const category = product.categoryName || 'General';
  const publicImg = resolvePublicImageUrl(product.primaryImageUrl || '');
  const container = new ContainerBuilder().setAccentColor(0x10b981);

  const lines = [
    '## Auto-Notify · Stock Added',
    `**Item:** **${title}** (${category})`,
    `**Added:** \`+${addedQty}\`  ·  **New Stock:** \`${newStock}\`  ·  **Price:** ${formatCents(
      product.priceCents
    )}`,
    '-# Live synced from VortexShop Website',
  ];

  if (publicImg) {
    container.addSectionComponents(
      new SectionBuilder()
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(lines.join('\n')))
        .setThumbnailAccessory(
          new ThumbnailBuilder().setURL(publicImg).setDescription(title.slice(0, 120))
        )
    );
  } else {
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(lines.join('\n')));
  }

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`vs_quickbuy:${product.id}`)
      .setLabel('Buy Now')
      .setStyle(ButtonStyle.Success)
  );
  if (product.slug && WEBSITE_URL) {
    row.addComponents(
      new ButtonBuilder()
        .setLabel('View on Website')
        .setStyle(ButtonStyle.Link)
        .setURL(`${WEBSITE_URL}/product/${product.slug}`)
    );
  }
  container.addActionRowComponents(row);
  return container;
}

function buildStuffSoldNotifyContainer({
  title,
  category,
  soldQty,
  remainingStock,
  totalCents,
  orderNumber,
  imageUrl,
}) {
  const publicImg = resolvePublicImageUrl(imageUrl || '');
  const container = new ContainerBuilder().setAccentColor(0xf59e0b);

  const lines = [
    '## Auto-Notify · Stuff Sold',
    `**Item / Sale:** **${title}**${category ? ` (${category})` : ''}`,
    `**Sold:** \`${soldQty}\`  ·  **Remaining Stock:** \`${Math.max(0, remainingStock)}\`${
      totalCents > 0 ? `  ·  **Total:** **${formatCents(totalCents)}**` : ''
    }${orderNumber ? `  ·  **Order:** \`${orderNumber}\`` : ''}`,
    '-# Live synced from VortexShop Website',
  ];

  if (publicImg) {
    container.addSectionComponents(
      new SectionBuilder()
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(lines.join('\n')))
        .setThumbnailAccessory(
          new ThumbnailBuilder().setURL(publicImg).setDescription(title.slice(0, 120))
        )
    );
  } else {
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(lines.join('\n')));
  }

  return container;
}

function buildNotifyDashboardContainer() {
  const channelLabel = state.notify.channelId
    ? `<#${state.notify.channelId}>`
    : '`Not Selected`';
  const statusLabel = state.notify.enabled ? '`RUNNING (ACTIVE)`' : '`STOPPED (PAUSED)`';

  const container = new ContainerBuilder().setAccentColor(
    state.notify.enabled ? 0x10b981 : 0x7c3aed
  );

  container.addTextDisplayComponents(
    new TextDisplayBuilder().setContent(
      [
        '# VortexShop · Auto-Notify Dashboard',
        'Automatically broadcasts whenever **Stock is Added** or **Stuff is Sold** on your website.',
        `**Status:** ${statusLabel}  ·  **Notify Channel:** ${channelLabel}`,
      ].join('\n')
    )
  );

  container.addSeparatorComponents(
    new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
  );

  const channelSelect = new ChannelSelectMenuBuilder()
    .setCustomId('vs_notify:SELECT_CHANNEL')
    .setPlaceholder('1. Select the channel where notifications will be sent...')
    .setChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement);

  container.addActionRowComponents(new ActionRowBuilder().addComponents(channelSelect));

  container.addActionRowComponents(
    new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId('vs_notify:START')
        .setLabel('Start')
        .setStyle(ButtonStyle.Success),
      new ButtonBuilder()
        .setCustomId('vs_notify:STOP')
        .setLabel('Stop')
        .setStyle(ButtonStyle.Danger)
    )
  );

  container.addTextDisplayComponents(
    new TextDisplayBuilder().setContent(
      '-# Select a channel first, then click **Start** to enable live Stock Added & Stuff Sold alerts.'
    )
  );

  return container;
}

async function sendAutoNotifyContainer(container, fallbackGuild = null) {
  if (!state.notify.enabled || !state.notify.channelId) return;
  const guild = await getTargetGuild(fallbackGuild);
  const channel =
    (guild && (await guild.channels.fetch(state.notify.channelId).catch(() => null))) ||
    (await client.channels.fetch(state.notify.channelId).catch(() => null));

  if (!channel || !channel.isTextBased()) return;
  await channel
    .send({
      components: [container],
      flags: MessageFlags.IsComponentsV2,
    })
    .catch((err) => {
      console.warn('[VortexBot] Failed to send auto-notify message:', err.message);
    });
}

async function processStockAndSalesAutoNotify(productsList, ordersList) {
  const nextProductStockMap = {};
  for (const p of productsList) {
    if (!p || !p.id) continue;
    nextProductStockMap[String(p.id)] = Number(p.stock ?? 0);
  }

  const nextSoldOrderMap = {};
  const completedLike = new Set(['COMPLETED', 'PAID', 'CONFIRMED']);
  for (const ord of ordersList) {
    if (!ord || !ord.orderNumber) continue;
    nextSoldOrderMap[ord.orderNumber] = String(ord.status || '').toUpperCase();
  }

  if (!state.notify.hasBaseline) {
    state.notify.productStockMap = nextProductStockMap;
    state.notify.soldOrderMap = nextSoldOrderMap;
    state.notify.hasBaseline = true;
    saveLocalState();
    return;
  }

  const stockDecreasedByProductId = new Map();
  for (const p of productsList) {
    if (!p || !p.id || p.status === 'unavailable') continue;
    const pid = String(p.id);
    const prevStock = state.notify.productStockMap[pid];
    const currStock = Number(p.stock ?? 0);

    if (prevStock === undefined) {
      if (currStock > 0) {
        await sendAutoNotifyContainer(buildStockAddedNotifyContainer(p, currStock, currStock));
      }
    } else if (currStock > prevStock) {
      const added = currStock - prevStock;
      await sendAutoNotifyContainer(buildStockAddedNotifyContainer(p, added, currStock));
    } else if (currStock < prevStock) {
      const soldQty = prevStock - currStock;
      stockDecreasedByProductId.set(pid, soldQty);
    }
  }

  for (const ord of ordersList) {
    if (!ord || !ord.orderNumber) continue;
    const currStatus = String(ord.status || '').toUpperCase();
    const prevStatus = String(state.notify.soldOrderMap[ord.orderNumber] || '').toUpperCase();

    if (completedLike.has(currStatus) && !completedLike.has(prevStatus)) {
      const items = Array.isArray(ord.items) ? ord.items : [];
      const firstItem = items[0] || {};
      const totalSoldQty = items.reduce((sum, i) => sum + Number(i.quantity || 1), 0) || 1;
      const summaryTitle =
        items.length > 1
          ? `${firstItem.productName || 'Item'} (+${items.length - 1} more)`
          : firstItem.productName || 'Order Item';
      const liveProd = findBestCatalogProduct(firstItem.productName, firstItem.productId);
      const remainingStock = liveProd ? Number(liveProd.stock ?? 0) : 0;

      await sendAutoNotifyContainer(
        buildStuffSoldNotifyContainer({
          title: summaryTitle,
          category: firstItem.categoryName || liveProd?.categoryName || 'General',
          soldQty: totalSoldQty,
          remainingStock,
          totalCents: Number(ord.totalCents || 0),
          orderNumber: ord.orderNumber,
          imageUrl: firstItem.imageUrl || liveProd?.primaryImageUrl || '',
        })
      );
    }
  }

  for (const [pid, soldQty] of stockDecreasedByProductId.entries()) {
    const p = productsList.find((item) => String(item.id) === pid);
    if (!p) continue;
    await sendAutoNotifyContainer(
      buildStuffSoldNotifyContainer({
        title: p.name,
        category: p.categoryName || 'General',
        soldQty,
        remainingStock: Number(p.stock ?? 0),
        totalCents: Number(p.priceCents || 0) * soldQty,
        orderNumber: '',
        imageUrl: p.primaryImageUrl || '',
      })
    );
  }

  state.notify.productStockMap = nextProductStockMap;
  state.notify.soldOrderMap = nextSoldOrderMap;
  saveLocalState();
}

// ============================================================================
// COMPONENTS V2 BUILDERS
// ============================================================================
function buildV2DeclineStockContainer({ itemName, reason, requestedByDiscordId }) {
  const container = new ContainerBuilder().setAccentColor(0xef4444);
  const lines = [
    '## Ticket Declined — No available stock',
    reason || `Ticket declined — **no available stock** for **${itemName}**.`,
    'You cannot open a ticket for an item that is out of stock or not listed on the website.',
  ];
  if (requestedByDiscordId) {
    lines.push(`-# Requested by <@${requestedByDiscordId}> · VortexShop Stock Guard`);
  }

  container.addTextDisplayComponents(new TextDisplayBuilder().setContent(lines.join('\n')));
  container.addSeparatorComponents(
    new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
  );
  container.addActionRowComponents(
    new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId('vs_support:STOCK_PREVIEW')
        .setLabel('Browse Live Stock')
        .setStyle(ButtonStyle.Primary),
      new ButtonBuilder()
        .setCustomId('vs_support:OPEN')
        .setLabel('General Support')
        .setStyle(ButtonStyle.Secondary)
    )
  );
  return container;
}

function buildV2ItemTrackerContainer({ item, liveProduct, requestedByDiscordId }) {
  const title = (liveProduct?.name || item.productName || 'Item').slice(0, 100);
  const category = liveProduct?.categoryName || item.categoryName || 'General';
  const unitPrice = item.unitPriceCents > 0 ? item.unitPriceCents : liveProduct?.priceCents ?? 0;
  const lineTotal = unitPrice * item.quantity;
  const publicImg = resolvePublicImageUrl(item.imageUrl || liveProduct?.primaryImageUrl || '');

  const container = new ContainerBuilder().setAccentColor(0x7c3aed);

  const lines = [
    `## ${title}`,
    `**Category:** ${category}  ·  **Price:** ${formatPriceText(unitPrice, liveProduct)}  ·  **Qty:** \`${item.quantity}\``,
    `**Total:** ${unitPrice > 0 ? `**${formatCents(lineTotal)}**` : 'Pending Quote'}  ·  **Availability:** ${formatStockText(liveProduct)}`,
  ];
  if (liveProduct?.description) {
    lines.push(liveProduct.description.slice(0, 320));
  }
  if (requestedByDiscordId) {
    lines.push(`-# Requested by <@${requestedByDiscordId}> · VortexShop Auto-Tracker`);
  }

  if (publicImg) {
    container.addSectionComponents(
      new SectionBuilder()
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(lines.join('\n')))
        .setThumbnailAccessory(
          new ThumbnailBuilder().setURL(publicImg).setDescription(title.slice(0, 120))
        )
    );
    container.addMediaGalleryComponents(
      new MediaGalleryBuilder().addItems(
        new MediaGalleryItemBuilder().setURL(publicImg).setDescription(title.slice(0, 120))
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
  }

  if (liveProduct?.slug && WEBSITE_URL) {
    row.addComponents(
      new ButtonBuilder()
        .setLabel('View on Storefront')
        .setStyle(ButtonStyle.Link)
        .setURL(`${WEBSITE_URL}/product/${liveProduct.slug}`)
    );
  }

  if (row.components.length > 0) {
    container.addSeparatorComponents(
      new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
    );
    container.addActionRowComponents(row);
  }
  return container;
}

function buildV2PurchaseTicketContainer({ order, items, buyerNote }) {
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
  ];
  if (buyerNote) {
    headerLines.push(`**Buyer Note:** ${buyerNote.slice(0, 350)}`);
  }

  container.addTextDisplayComponents(new TextDisplayBuilder().setContent(headerLines.join('\n')));
  container.addSeparatorComponents(
    new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
  );

  const visibleItems = items.slice(0, 3);
  let heroImageUrl;

  for (const item of visibleItems) {
    const liveProd = findBestCatalogProduct(item.productName, item.productId);
    const title = liveProd?.name || item.productName;
    const category = liveProd?.categoryName || item.categoryName || 'General';
    const unitPrice = item.unitPriceCents > 0 ? item.unitPriceCents : liveProd?.priceCents ?? 0;
    const lineTotal = unitPrice * item.quantity;
    const publicImg = resolvePublicImageUrl(item.imageUrl || liveProd?.primaryImageUrl || '');
    if (!heroImageUrl && publicImg) heroImageUrl = publicImg;

    const itemLines = [
      `### ${title}`,
      `**Category:** ${category}  ·  **Price:** ${formatPriceText(unitPrice, liveProd)}  ·  **Qty:** \`${item.quantity}\``,
      `**Subtotal:** ${unitPrice > 0 ? `**${formatCents(lineTotal)}**` : 'Quote in Ticket'}  ·  **Stock:** ${formatStockText(liveProd)}`,
    ];
    if (liveProd?.description) {
      itemLines.push(`> ${liveProd.description.slice(0, 180)}`);
    }

    if (publicImg) {
      container.addSectionComponents(
        new SectionBuilder()
          .addTextDisplayComponents(new TextDisplayBuilder().setContent(itemLines.join('\n')))
          .setThumbnailAccessory(
            new ThumbnailBuilder().setURL(publicImg).setDescription(title.slice(0, 120))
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

  if (heroImageUrl) {
    container.addMediaGalleryComponents(
      new MediaGalleryBuilder().addItems(
        new MediaGalleryItemBuilder()
          .setURL(heroImageUrl)
          .setDescription((visibleItems[0]?.productName || 'Order Item').slice(0, 120))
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

  const staffPing = STAFF_ROLE_ID ? `<@&${STAFF_ROLE_ID}>` : 'Staff';
  container.addTextDisplayComponents(
    new TextDisplayBuilder().setContent(
      `-# ${staffPing} notified · Live synced with VortexShop Website · Use \`/track <item>\` anytime`
    )
  );
  return container;
}

function buildV2SetupPanelContainer() {
  const activeProducts = state.products.filter((p) => p.status !== 'unavailable').slice(0, 25);
  const activeCategories = state.categories.filter((c) => c.isEnabled);

  const container = new ContainerBuilder().setAccentColor(0x7c3aed);

  container.addTextDisplayComponents(
    new TextDisplayBuilder().setContent(
      [
        '# VortexShop — Purchase & Ticket Vault',
        'Pick an in-stock item below or type an item name to open a private order ticket with **live price, stock & image auto-tracking**.',
      ].join('\n')
    )
  );

  container.addSeparatorComponents(
    new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
  );

  const guideText = [
    '### How to Buy',
    '1. Choose an in-stock item from the **Quick-Buy Menu** below, **or** click **Buy / Type Item Name**.',
    '2. Tickets are only opened for items that exist and have available stock on the website.',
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
            .setLabel((p.name || 'Item').slice(0, 100))
            .setDescription(
              `${p.categoryName || 'General'} · ${formatCents(p.priceCents)} · ${
                p.stock > 0 ? `${p.stock} in stock` : 'No available stock'
              }`.slice(0, 100)
            )
            .setValue(String(p.id).slice(0, 100))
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
          ? `## VortexShop Stock — No available stock\nNo active catalog items matched **${query}**.`
          : '## VortexShop Live Inventory\nNo active items have been synced yet. Sync or add items on your VortexShop website Admin Dashboard.'
      )
    );
    container.addActionRowComponents(
      new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId('vs_support:OPEN_ITEM')
          .setLabel('Buy / Type Item Name')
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
    const hasStock = Number(p.stock ?? 0) > 0;
    const text = [
      `**${p.name}** (${p.categoryName || 'General'})`,
      `Price: **${formatCents(p.priceCents)}** · Stock: \`${p.stock}\` · ${
        hasStock ? 'In Stock' : 'No available stock'
      }`,
    ].join('\n');

    container.addSectionComponents(
      new SectionBuilder()
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(text))
        .setButtonAccessory(
          new ButtonBuilder()
            .setCustomId(`vs_quickbuy:${p.id}`)
            .setLabel(hasStock ? 'Buy Now' : 'Out of Stock')
            .setStyle(hasStock ? ButtonStyle.Primary : ButtonStyle.Secondary)
            .setDisabled(!hasStock)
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
  const modal = new ModalBuilder().setCustomId(customId).setTitle(title.slice(0, 45));

  const itemInput = new TextInputBuilder()
    .setCustomId('item_name')
    .setLabel('Item Name (must be in stock on website)')
    .setPlaceholder('Type the exact or partial item name...')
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

// ============================================================================
// DISCORD CLIENT & SLASH + PREFIX ($) COMMANDS
// ============================================================================
let client = createClientInstance(true);
let syncTimer = null;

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
      .setName('ticket')
      .setDescription('Open a private ticket for an in-stock item from VortexShop')
      .addStringOption((opt) =>
        opt
          .setName('item')
          .setDescription('Type an in-stock item name to open a ticket')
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
      .setDescription('Track an item from VortexShop stock (declines if no available stock)')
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
      .setName('stock')
      .setDescription('Check live product availability and price in VortexShop')
      .addStringOption((opt) =>
        opt
          .setName('query')
          .setDescription('Product name or category to check')
          .setRequired(false)
      ),
    new SlashCommandBuilder()
      .setName('help')
      .setDescription('Display all available VortexShop Bot commands'),
    new SlashCommandBuilder()
      .setName('close')
      .setDescription('Close ticket, send receipt with image, and DM buyer'),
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
  ].map((c) => c.toJSON());
}

function isStaffMember(member) {
  if (!member) return false;
  if (STAFF_ROLE_ID && member.roles?.cache?.has(STAFF_ROLE_ID)) return true;
  if (member.permissions?.has(PermissionFlagsBits.ManageChannels)) return true;
  if (member.permissions?.has(PermissionFlagsBits.Administrator)) return true;
  return false;
}

function isStaffInteraction(interaction) {
  return isStaffMember(interaction.member);
}

async function getTargetGuild(fallbackGuild = null) {
  if (GUILD_ID) {
    const cached = client.guilds.cache.get(GUILD_ID);
    if (cached) return cached;
    const fetched = await client.guilds.fetch(GUILD_ID).catch(() => null);
    if (fetched) return fetched;
  }
  return fallbackGuild || client.guilds.cache.first() || null;
}

function buildTicketOverwrites(guild, discordUserId) {
  const overwrites = [
    { id: guild.roles.everyone.id, deny: [PermissionFlagsBits.ViewChannel] },
  ];
  if (client.user?.id) {
    overwrites.push({
      id: client.user.id,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
        PermissionFlagsBits.ManageChannels,
      ],
    });
  }
  if (/^\d{15,22}$/.test(String(discordUserId || ''))) {
    overwrites.push({
      id: discordUserId,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
      ],
    });
  }
  if (/^\d{15,22}$/.test(STAFF_ROLE_ID) && guild.roles.cache.has(STAFF_ROLE_ID)) {
    overwrites.push({
      id: STAFF_ROLE_ID,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
        PermissionFlagsBits.ManageMessages,
      ],
    });
  }
  return overwrites;
}

async function createGuildTicketChannel(guild, options) {
  const parentId =
    /^\d{15,22}$/.test(TICKET_CATEGORY_ID) && guild.channels.cache.has(TICKET_CATEGORY_ID)
      ? TICKET_CATEGORY_ID
      : undefined;

  try {
    return await guild.channels.create({
      ...options,
      parent: parentId,
    });
  } catch (err) {
    if (parentId) {
      console.warn('[VortexBot] Retrying channel creation without parent category:', err.message);
      return await guild.channels.create({
        ...options,
        parent: undefined,
      });
    }
    throw err;
  }
}

function createOrderFromDiscordItem({ discordId, discordUsername, matchedProduct, quantity, buyerNote = '' }) {
  const now = new Date().toISOString();
  const orderNumber = `#VS-${Math.floor(1000 + Math.random() * 9000)}`;
  const orderId = `ord_dc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const qty = Math.max(1, Math.min(99, Math.floor(quantity || 1)));
  const unitPrice = Number(matchedProduct.priceCents ?? 0);
  const total = unitPrice * qty;

  return {
    id: orderId,
    orderNumber,
    userId: `discord_${discordId}`,
    customerName: discordUsername,
    discordId,
    discordUsername,
    buyerNote: buyerNote || '',
    stockDeducted: false,
    idempotencyKey: `dc_${orderId}`,
    items: [
      {
        productId: matchedProduct.id,
        productName: matchedProduct.name,
        categoryName: matchedProduct.categoryName || 'General',
        imageUrl: matchedProduct.primaryImageUrl || '',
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

async function createPurchaseTicket(order, buyerNote, syncOrderCreationBack = true, fallbackGuild = null) {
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
    buyerNote: buyerNote || order.buyerNote || '',
    items: enrichedItems,
    subtotalCents: order.subtotalCents > 0 ? order.subtotalCents : recomputedTotal,
    totalCents: recomputedTotal,
  };

  state.orders[enrichedOrder.orderNumber] = enrichedOrder;
  state.dispatchedOrderNumbers.add(enrichedOrder.orderNumber);
  saveLocalState();

  const guild = await getTargetGuild(fallbackGuild);
  if (!guild) {
    return { ticketStatus: 'FAILED', note: 'Target Discord guild not found. Check GUILD_ID in .env.' };
  }

  try {
    const overwrites = buildTicketOverwrites(guild, enrichedOrder.discordId);
    const channelSlug = enrichedOrder.orderNumber.replace('#', '').toLowerCase();
    const channel = await createGuildTicketChannel(guild, {
      name: `ticket-${channelSlug}`,
      type: ChannelType.GuildText,
      topic: `VortexShop Order ${enrichedOrder.orderNumber} | Item: ${enrichedItems[0]?.productName || 'Order'} | Customer: ${enrichedOrder.discordUsername}`,
      permissionOverwrites: overwrites,
    });

    const v2Ticket = buildV2PurchaseTicketContainer({
      order: enrichedOrder,
      items: enrichedItems,
      buyerNote: enrichedOrder.buyerNote,
    });

    await channel.send({
      components: [v2Ticket],
      flags: MessageFlags.IsComponentsV2,
    });

    const channelUrl = `https://discord.com/channels/${guild.id}/${channel.id}`;
    enrichedOrder.ticketStatus = 'OPEN';
    enrichedOrder.discordChannelId = channel.id;
    enrichedOrder.discordChannelUrl = channelUrl;
    state.orders[enrichedOrder.orderNumber] = enrichedOrder;
    saveLocalState();

    if (ORDER_NOTIFICATION_CHANNEL_ID) {
      const notifChannel = await guild.channels
        .fetch(ORDER_NOTIFICATION_CHANNEL_ID)
        .catch(() => null);
      if (notifChannel && notifChannel.isTextBased()) {
        const customerMention = /^\d{15,22}$/.test(String(enrichedOrder.discordId || ''))
          ? `<@${enrichedOrder.discordId}>`
          : enrichedOrder.discordUsername;
        const itemSummary = enrichedItems
          .map((i) => `${i.productName} × ${i.quantity}`)
          .join(', ')
          .slice(0, 200);
        const thumb = resolvePublicImageUrl(enrichedItems[0]?.imageUrl || '');

        const notifContainer = new ContainerBuilder().setAccentColor(0x7c3aed);
        const notifText = [
          `### New Purchase Ticket \`${enrichedOrder.orderNumber}\``,
          `**Customer:** ${customerMention}`,
          `**Items:** ${itemSummary}`,
          `**Total:** ${
            enrichedOrder.totalCents > 0
              ? `**${formatCents(enrichedOrder.totalCents)}**`
              : 'Pending Quote'
          }  ·  **Channel:** <#${channel.id}>`,
        ].join('\n');

        if (thumb) {
          notifContainer.addSectionComponents(
            new SectionBuilder()
              .addTextDisplayComponents(new TextDisplayBuilder().setContent(notifText))
              .setThumbnailAccessory(
                new ThumbnailBuilder().setURL(thumb).setDescription(enrichedOrder.orderNumber)
              )
          );
        } else {
          notifContainer.addTextDisplayComponents(
            new TextDisplayBuilder().setContent(notifText)
          );
        }

        await notifChannel
          .send({ components: [notifContainer], flags: MessageFlags.IsComponentsV2 })
          .catch(() => {});
      }
    }

    if (syncOrderCreationBack) {
      bridgeRequest('/api/bot-bridge/order-created', 'POST', { order: enrichedOrder }).catch(() => {});
    } else {
      bridgeRequest('/api/bot-bridge/ticket-created', 'POST', {
        orderNumber: enrichedOrder.orderNumber,
        channelId: channel.id,
        channelUrl,
      }).catch(() => {});
    }

    return {
      channelId: channel.id,
      channelUrl,
      ticketStatus: 'OPEN',
      note: 'Private Discord purchase ticket created.',
    };
  } catch (err) {
    console.error('[VortexBot] createPurchaseTicket error:', err);
    return {
      ticketStatus: 'FAILED',
      note: err instanceof Error ? err.message : 'Ticket channel creation failed.',
    };
  }
}

async function createSupportTicketChannel(discordUserId, username, fallbackGuild = null) {
  const guild = await getTargetGuild(fallbackGuild);
  if (!guild) {
    return { channel: null, error: 'Target Discord guild not found. Check GUILD_ID.' };
  }

  try {
    const cleanName = username.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 12) || 'customer';
    const overwrites = buildTicketOverwrites(guild, discordUserId);

    const channel = await createGuildTicketChannel(guild, {
      name: `ticket-support-${cleanName}`,
      type: ChannelType.GuildText,
      permissionOverwrites: overwrites,
    });

    const v2Welcome = new ContainerBuilder()
      .setAccentColor(0x3b82f6)
      .addTextDisplayComponents(
        new TextDisplayBuilder().setContent(
          [
            '# VortexShop · Support Ticket',
            `Welcome <@${discordUserId}>. A verified staff member or middleman will assist you shortly.`,
            'Want to track an item in stock? Click **Track / Pull Item Card** below or use `/track <item>`.',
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
    return { channel, error: null };
  } catch (err) {
    console.error('[VortexBot] createSupportTicketChannel error:', err);
    return {
      channel: null,
      error: err instanceof Error ? err.message : 'Failed to create support channel.',
    };
  }
}

// ============================================================================
// WEBSITE SYNC POLLER
// ============================================================================
let syncBusy = false;

async function syncWithWebsite() {
  if (syncBusy || !WEBSITE_URL || !VORTEX_BRIDGE_SECRET) return;
  syncBusy = true;
  try {
    const data = await bridgeRequest('/api/bot-bridge/bootstrap', 'GET');
    if (!data) return;

    if (Array.isArray(data.categories)) state.categories = data.categories;
    if (Array.isArray(data.products)) state.products = data.products;

    const ordersArray = Array.isArray(data.orders) ? data.orders : Object.values(state.orders);
    if (Array.isArray(data.orders)) {
      for (const ord of data.orders) {
        const existing = state.orders[ord.orderNumber];
        const mergedOrder = {
          ...existing,
          ...ord,
          stockDeducted: Boolean(existing?.stockDeducted || ord.stockDeducted),
          buyerNote: ord.buyerNote || existing?.buyerNote || '',
        };
        state.orders[ord.orderNumber] = mergedOrder;
        if (String(mergedOrder.status || '').toUpperCase() === 'COMPLETED') {
          await applyCompletedOrderStockDeduction(mergedOrder);
        }
      }
    }

    if (client.isReady()) {
      await processStockAndSalesAutoNotify(state.products, ordersArray);
    }

    if (Array.isArray(data.pendingOrders) && client.isReady()) {
      for (const pending of data.pendingOrders) {
        if (state.dispatchedOrderNumbers.has(pending.orderNumber)) continue;
        console.log(`[VortexBot] Auto-opening Discord ticket for website order ${pending.orderNumber}`);
        await createPurchaseTicket(pending, pending.buyerNote, false);
      }
    }
    saveLocalState();
  } finally {
    syncBusy = false;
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

    if (syncTimer) clearInterval(syncTimer);
    await syncWithWebsite();
    syncTimer = setInterval(syncWithWebsite, SYNC_INTERVAL_MS);
  });

  activeClient.on('messageCreate', async (message) => {
    try {
      if (!message.guild || message.author.bot) return;
      if (!message.content || !message.content.startsWith(COMMAND_PREFIX)) return;

      const rawBody = message.content.slice(COMMAND_PREFIX.length).trim();
      if (!rawBody) return;

      const parts = rawBody.split(/\s+/);
      const cmd = (parts[0] || '').toLowerCase();
      const restArgs = rawBody.slice(cmd.length).trim();

      console.log(`[VortexBot] Prefix command "${COMMAND_PREFIX}${cmd}" from @${message.author.username}`);

      if (cmd === 'help') {
        const container = new ContainerBuilder()
          .setAccentColor(0x7c3aed)
          .addTextDisplayComponents(
            new TextDisplayBuilder().setContent(
              [
                `# VortexShop Bot — Commands (Prefix \`${COMMAND_PREFIX}\` & \`/\`)`,
                `• \`${COMMAND_PREFIX}ticket <item> [qty]\` — Open a ticket only if item is in stock on the website`,
                `• \`${COMMAND_PREFIX}track <item>\` — Track an item in stock (declines if no available stock)`,
                `• \`${COMMAND_PREFIX}stock [query]\` — Browse live inventory with instant Buy buttons`,
                `• \`${COMMAND_PREFIX}order <order_id>\` — Inspect order status & items`,
                `• \`${COMMAND_PREFIX}close\` — Close ticket, send receipt with image, and DM buyer`,
                `• \`${COMMAND_PREFIX}setup\` *(Staff)* — Deploy the Components V2 ticket & storefront panel`,
                `• \`${COMMAND_PREFIX}setup-notify\` *(Staff)* — Open Auto-Notify Dashboard (Stock Added & Stuff Sold)`,
                `• \`${COMMAND_PREFIX}addstaff @user\` / \`${COMMAND_PREFIX}remove @user\` *(Staff)* — Manage ticket members`,
                `• \`${COMMAND_PREFIX}status\` *(Staff)* — View bot connection & catalog sync telemetry`,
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

      if (cmd === 'track') {
        if (!restArgs) {
          await message.reply(`Usage: \`${COMMAND_PREFIX}track <item name>\``);
          return;
        }
        const { itemQuery, quantity } = parseItemAndQuantity(restArgs, 1);
        const check = checkStockAvailability({ query: itemQuery, requestedQty: quantity });
        if (!check.ok || !check.matched) {
          const declineCard = buildV2DeclineStockContainer({
            itemName: itemQuery,
            reason: check.reason,
            requestedByDiscordId: message.author.id,
          });
          await message.reply({ components: [declineCard], flags: MessageFlags.IsComponentsV2 });
          return;
        }
        const matched = check.matched;
        const v2Card = buildV2ItemTrackerContainer({
          item: {
            productId: matched.id,
            productName: matched.name,
            categoryName: matched.categoryName,
            imageUrl: matched.primaryImageUrl,
            unitPriceCents: matched.priceCents,
            quantity: check.quantity,
          },
          liveProduct: matched,
          requestedByDiscordId: message.author.id,
        });
        await message.reply({ components: [v2Card], flags: MessageFlags.IsComponentsV2 });
        return;
      }

      if (cmd === 'ticket') {
        if (!restArgs) {
          const { channel: ch, error } = await createSupportTicketChannel(
            message.author.id,
            message.author.username,
            message.guild
          );
          if (!ch) {
            await message.reply(`Ticket creation unavailable: ${error}`);
            return;
          }
          await message.reply(
            `Your support ticket is ready: <#${ch.id}> (Use \`${COMMAND_PREFIX}ticket <item name> <qty>\` for in-stock item tickets!)`
          );
          return;
        }

        const { itemQuery, quantity } = parseItemAndQuantity(restArgs, 1);
        const check = checkStockAvailability({ query: itemQuery, requestedQty: quantity });
        if (!check.ok || !check.matched) {
          const declineCard = buildV2DeclineStockContainer({
            itemName: itemQuery,
            reason: check.reason,
            requestedByDiscordId: message.author.id,
          });
          await message.reply({ components: [declineCard], flags: MessageFlags.IsComponentsV2 });
          return;
        }

        const order = createOrderFromDiscordItem({
          discordId: message.author.id,
          discordUsername: message.author.username,
          matchedProduct: check.matched,
          quantity: check.quantity,
        });
        const result = await createPurchaseTicket(order, undefined, true, message.guild);
        if (!result.channelId) {
          await message.reply(`Unable to create ticket channel: ${result.note}`);
          return;
        }
        await message.reply(
          `Private ticket created for **${check.matched.name} × ${check.quantity}**: <#${result.channelId}>`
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
                `**Status:** \`${order.status}\` · **Payment:** \`${order.paymentStatus}\` · **Total:** ${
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
        if (!ch || !ch.name?.startsWith('ticket-')) {
          await message.reply('This command can only be used inside a ticket channel.');
          return;
        }
        const order = Object.values(state.orders).find((o) => o.discordChannelId === ch.id);
        if (order) {
          order.ticketStatus = 'CLOSED';
          if (String(order.status || '').toUpperCase() === 'COMPLETED') {
            await applyCompletedOrderStockDeduction(order);
          }
          saveLocalState();
          bridgeRequest('/api/bot-bridge/order-status', 'POST', {
            orderNumber: order.orderNumber,
            ticketStatus: 'CLOSED',
            actor: `Discord:${message.author.username}`,
            note: `Closed via ${COMMAND_PREFIX}close command`,
          }).catch(() => {});
        }
        await sendTicketCloseReceipt({
          channel: ch,
          closedByUser: message.author,
          fallbackGuild: message.guild,
        });
        await message.reply('Receipt sent with image and DM dispatched to buyer. Closing ticket in 3 seconds...');
        setTimeout(() => ch.delete('Ticket closed via $close').catch(() => {}), 3000);
        return;
      }

      if (!['setup', 'setup-notify', 'status', 'addstaff', 'remove'].includes(cmd)) return;

      if (!isStaffMember(message.member)) {
        await message.reply('Restricted: Only authorized VortexShop staff can run this command.');
        return;
      }

      if (cmd === 'setup-notify') {
        const dashboard = buildNotifyDashboardContainer();
        await message.reply({ components: [dashboard], flags: MessageFlags.IsComponentsV2 });
        return;
      }

      if (cmd === 'status') {
        const guild = await getTargetGuild(message.guild);
        const activeTickets = Object.values(state.orders).filter((o) => o.ticketStatus === 'OPEN').length;
        const container = new ContainerBuilder()
          .setAccentColor(0x10b981)
          .addTextDisplayComponents(
            new TextDisplayBuilder().setContent(
              [
                '## VortexShop Self-Hosted Bot Telemetry',
                `**Status:** \`ONLINE\` · **Prefix:** \`${COMMAND_PREFIX}\` · **Guild:** ${guild?.name || 'Unlinked'}`,
                `**Active Tickets:** \`${activeTickets}\` · **Synced Items:** \`${state.products.length}\``,
                `**Auto-Notify:** ${state.notify.enabled ? '`RUNNING`' : '`STOPPED`'} (${
                  state.notify.channelId ? `<#${state.notify.channelId}>` : '`No Channel`'
                })`,
                `**Website Bridge:** ${WEBSITE_URL ? `\`${WEBSITE_URL}\`` : '`Local Offline Mode`'}`,
              ].join('\n')
            )
          );
        await message.reply({ components: [container], flags: MessageFlags.IsComponentsV2 });
        return;
      }

      if (cmd === 'setup') {
        const targetChannelId = SUPPORT_CHANNEL_ID || message.channelId;
        const channel = await message.guild?.channels.fetch(targetChannelId).catch(() => null);
        if (!channel || !channel.isTextBased()) {
          await message.reply(
            'Support channel not found. Verify SUPPORT_CHANNEL_ID or run `$setup` inside a text channel.'
          );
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
      await message
        .reply(`Error: ${err instanceof Error ? err.message : 'Command failed'}`)
        .catch(() => {});
    }
  });

  activeClient.on('interactionCreate', async (interaction) => {
    try {
      console.log(
        `[VortexBot] Interaction received: type=${interaction.type} name=${
          interaction.isChatInputCommand() ? interaction.commandName : interaction.customId || 'unknown'
        }`
      );

      // 1. Autocomplete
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
                p.stock > 0 ? `${p.stock} left` : 'No available stock'
              })`.slice(0, 100),
              value: p.name.slice(0, 100),
            }))
          )
          .catch(() => {});
        return;
      }

      // 2. Slash Commands
      if (interaction.isChatInputCommand()) {
        const cmd = interaction.commandName;

        if (cmd === 'ticket') {
          const itemArg = (interaction.options.getString('item') || '').trim();
          if (!itemArg) {
            await interaction.showModal(buildOpenItemTicketModal());
            return;
          }
          const qtyArg = interaction.options.getInteger('quantity') ?? 1;
          const noteArg = (interaction.options.getString('note') || '').trim();
          const { itemQuery, quantity } = parseItemAndQuantity(itemArg, qtyArg);
          const check = checkStockAvailability({ query: itemQuery, requestedQty: quantity });

          if (!check.ok || !check.matched) {
            const declineCard = buildV2DeclineStockContainer({
              itemName: itemQuery,
              reason: check.reason,
              requestedByDiscordId: interaction.user.id,
            });
            await interaction.reply({
              components: [declineCard],
              flags: MessageFlags.Ephemeral | MessageFlags.IsComponentsV2,
            });
            return;
          }

          await interaction.deferReply({ flags: MessageFlags.Ephemeral });
          const order = createOrderFromDiscordItem({
            discordId: interaction.user.id,
            discordUsername: interaction.user.username,
            matchedProduct: check.matched,
            quantity: check.quantity,
            buyerNote: noteArg || '',
          });
          const result = await createPurchaseTicket(order, noteArg || undefined, true, interaction.guild);
          if (!result.channelId) {
            await interaction.editReply(`Unable to create ticket channel: ${result.note}`);
            return;
          }
          await interaction.editReply(
            `Private ticket created for **${check.matched.name} × ${check.quantity}**: <#${result.channelId}>`
          );
          return;
        }

        if (cmd === 'help') {
          const container = new ContainerBuilder()
            .setAccentColor(0x7c3aed)
            .addTextDisplayComponents(
              new TextDisplayBuilder().setContent(
                [
                  '# VortexShop Bot — Command Reference',
                  '• `/ticket [item]` — Open a ticket only if item is in stock on the website',
                  '• `/track <item>` — Track an item in stock (declines if no available stock)',
                  '• `/stock [query]` — Browse live inventory with instant Buy buttons',
                  '• `/order <order_id>` — Inspect order status & items',
                  '• `/close` — Close ticket, send receipt with image, and DM buyer',
                  '• `/setup` *(Staff)* — Deploy the Components V2 ticket & storefront panel',
                  '• `/addstaff` / `/remove` *(Staff)* — Manage ticket participants',
                  '• `/status` *(Staff)* — View bot gateway & catalog sync telemetry',
                ].join('\n')
              )
            );
          await interaction.reply({
            components: [container],
            flags: MessageFlags.Ephemeral | MessageFlags.IsComponentsV2,
          });
          return;
        }

        if (cmd === 'stock') {
          const query = (interaction.options.getString('query') || '').trim();
          const container = buildV2StockPreviewContainer(query);
          await interaction.reply({
            components: [container],
            flags: MessageFlags.Ephemeral | MessageFlags.IsComponentsV2,
          });
          return;
        }

        if (cmd === 'track') {
          const itemQuery = interaction.options.getString('item', true).trim();
          const quantity = interaction.options.getInteger('quantity') ?? 1;
          const check = checkStockAvailability({ query: itemQuery, requestedQty: quantity });

          if (!check.ok || !check.matched) {
            const declineCard = buildV2DeclineStockContainer({
              itemName: itemQuery,
              reason: check.reason,
              requestedByDiscordId: interaction.user.id,
            });
            await interaction.reply({
              components: [declineCard],
              flags: MessageFlags.Ephemeral | MessageFlags.IsComponentsV2,
            });
            return;
          }

          const matched = check.matched;
          const v2Card = buildV2ItemTrackerContainer({
            item: {
              productId: matched.id,
              productName: matched.name,
              categoryName: matched.categoryName,
              imageUrl: matched.primaryImageUrl,
              unitPriceCents: matched.priceCents,
              quantity: check.quantity,
            },
            liveProduct: matched,
            requestedByDiscordId: interaction.user.id,
          });
          await interaction.reply({
            components: [v2Card],
            flags: MessageFlags.IsComponentsV2,
          });
          return;
        }

        if (cmd === 'order') {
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
            await interaction.reply({
              content: `Order \`${normalized}\` was not found.`,
              flags: MessageFlags.Ephemeral,
            });
            return;
          }
          if (!isStaffInteraction(interaction) && order.discordId !== interaction.user.id) {
            await interaction.reply({
              content: 'You can only view your own VortexShop orders.',
              flags: MessageFlags.Ephemeral,
            });
            return;
          }
          const container = new ContainerBuilder()
            .setAccentColor(0x7c3aed)
            .addTextDisplayComponents(
              new TextDisplayBuilder().setContent(
                [
                  `## VortexShop Order \`${order.orderNumber}\``,
                  `**Customer:** <@${order.discordId}> (${order.discordUsername})`,
                  `**Status:** \`${order.status}\` · **Payment:** \`${order.paymentStatus}\` · **Total:** ${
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
          await interaction.reply({
            components: [container],
            flags: MessageFlags.Ephemeral | MessageFlags.IsComponentsV2,
          });
          return;
        }

        if (cmd === 'close') {
          await interaction.deferReply();
          const ch = interaction.channel;
          if (!ch || !ch.name?.startsWith('ticket-')) {
            await interaction.editReply('This command can only be used inside a ticket channel.');
            return;
          }
          const order = Object.values(state.orders).find((o) => o.discordChannelId === ch.id);
          if (order) {
            order.ticketStatus = 'CLOSED';
            if (String(order.status || '').toUpperCase() === 'COMPLETED') {
              await applyCompletedOrderStockDeduction(order);
            }
            saveLocalState();
            bridgeRequest('/api/bot-bridge/order-status', 'POST', {
              orderNumber: order.orderNumber,
              ticketStatus: 'CLOSED',
              actor: `Discord:${interaction.user.username}`,
              note: 'Closed via /close command',
            }).catch(() => {});
          }
          await sendTicketCloseReceipt({
            channel: ch,
            closedByUser: interaction.user,
            fallbackGuild: interaction.guild,
          });
          await interaction.editReply('Receipt sent with image and DM dispatched to buyer. Closing ticket in 3 seconds...');
          setTimeout(() => ch.delete('Ticket closed via /close').catch(() => {}), 3000);
          return;
        }

        // Staff commands
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });

        if (!isStaffInteraction(interaction)) {
          await interaction.editReply('Restricted: Only authorized VortexShop staff can run this command.');
          return;
        }

        if (cmd === 'status') {
          const guild = await getTargetGuild(interaction.guild);
          const activeTickets = Object.values(state.orders).filter((o) => o.ticketStatus === 'OPEN').length;
          await interaction.editReply(
            [
              '## VortexShop Self-Hosted Bot Telemetry',
              `**Status:** \`ONLINE\` · **Guild:** ${guild?.name || 'Unlinked'}`,
              `**Active Tickets:** \`${activeTickets}\` · **Synced Items:** \`${state.products.length}\``,
              `**Auto-Notify:** ${state.notify.enabled ? '`RUNNING`' : '`STOPPED`'} (${
                state.notify.channelId ? `<#${state.notify.channelId}>` : '`No Channel`'
              })`,
              `**Website Bridge:** ${WEBSITE_URL ? `\`${WEBSITE_URL}\`` : '`Local Offline Mode`'}`,
            ].join('\n')
          );
          return;
        }

        if (cmd === 'setup') {
          const targetChannelId = SUPPORT_CHANNEL_ID || interaction.channelId;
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

      // 3. Channel Select Menu (Auto-Notify Channel Selector)
      if (interaction.isChannelSelectMenu()) {
        if (interaction.customId === 'vs_notify:SELECT_CHANNEL') {
          if (!isStaffInteraction(interaction)) {
            await interaction.reply({
              content: 'Only authorized VortexShop staff can configure Auto-Notify.',
              flags: MessageFlags.Ephemeral,
            });
            return;
          }
          const pickedChannelId = interaction.values[0];
          state.notify.channelId = pickedChannelId;
          saveLocalState();

          await interaction.update({
            components: [buildNotifyDashboardContainer()],
            flags: MessageFlags.IsComponentsV2,
          });
        }
        return;
      }

      // 4. Dropdown Select Menu (Quick-Buy Item)
      if (interaction.isStringSelectMenu()) {
        if (interaction.customId !== 'vs_select:QUICK_BUY') return;
        const selectedId = interaction.values[0];
        const check = checkStockAvailability({ productId: selectedId, requestedQty: 1 });

        if (!check.ok || !check.matched) {
          const declineCard = buildV2DeclineStockContainer({
            itemName: selectedId,
            reason: check.reason,
            requestedByDiscordId: interaction.user.id,
          });
          await interaction.reply({
            components: [declineCard],
            flags: MessageFlags.Ephemeral | MessageFlags.IsComponentsV2,
          });
          return;
        }

        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const order = createOrderFromDiscordItem({
          discordId: interaction.user.id,
          discordUsername: interaction.user.username,
          matchedProduct: check.matched,
          quantity: 1,
        });
        const result = await createPurchaseTicket(order, undefined, true, interaction.guild);
        if (result.channelId) {
          await interaction.editReply(
            `Ticket **${order.orderNumber}** opened for **${check.matched.name}** (${formatCents(
              check.matched.priceCents
            )}): <#${result.channelId}>`
          );
        } else {
          await interaction.editReply(`Unable to open ticket: ${result.note}`);
        }
        return;
      }

      // 5. Modal Submissions
      if (interaction.isModalSubmit()) {
        if (interaction.customId === 'vs_modal:OPEN_ITEM_TICKET') {
          const rawItemName = interaction.fields.getTextInputValue('item_name').trim();
          const rawQty = parseInt(interaction.fields.getTextInputValue('quantity').trim() || '1', 10);
          const baseQty = Number.isFinite(rawQty) && rawQty > 0 ? Math.min(99, rawQty) : 1;
          const notes = interaction.fields.getTextInputValue('notes').trim();

          if (!rawItemName) {
            await interaction.reply({
              content: 'Please enter an item name.',
              flags: MessageFlags.Ephemeral,
            });
            return;
          }

          const { itemQuery, quantity } = parseItemAndQuantity(rawItemName, baseQty);
          const check = checkStockAvailability({ query: itemQuery, requestedQty: quantity });

          if (!check.ok || !check.matched) {
            const declineCard = buildV2DeclineStockContainer({
              itemName: itemQuery,
              reason: check.reason,
              requestedByDiscordId: interaction.user.id,
            });
            await interaction.reply({
              components: [declineCard],
              flags: MessageFlags.Ephemeral | MessageFlags.IsComponentsV2,
            });
            return;
          }

          await interaction.deferReply({ flags: MessageFlags.Ephemeral });
          const order = createOrderFromDiscordItem({
            discordId: interaction.user.id,
            discordUsername: interaction.user.username,
            matchedProduct: check.matched,
            quantity: check.quantity,
            buyerNote: notes || '',
          });
          const result = await createPurchaseTicket(order, notes || undefined, true, interaction.guild);
          if (result.channelId) {
            await interaction.editReply(
              `Ticket **${order.orderNumber}** opened for **${check.matched.name} × ${check.quantity}**: <#${result.channelId}>`
            );
          } else {
            await interaction.editReply(`Unable to open ticket: ${result.note}`);
          }
          return;
        }

        if (interaction.customId.startsWith('vs_modal:TRACK_ITEM:')) {
          const rawItemName = interaction.fields.getTextInputValue('item_name').trim();
          const rawQty = parseInt(interaction.fields.getTextInputValue('quantity').trim() || '1', 10);
          const baseQty = Number.isFinite(rawQty) && rawQty > 0 ? Math.min(99, rawQty) : 1;
          const { itemQuery, quantity } = parseItemAndQuantity(rawItemName, baseQty);
          const check = checkStockAvailability({ query: itemQuery, requestedQty: quantity });

          if (!check.ok || !check.matched) {
            const declineCard = buildV2DeclineStockContainer({
              itemName: itemQuery,
              reason: check.reason,
              requestedByDiscordId: interaction.user.id,
            });
            await interaction.reply({
              components: [declineCard],
              flags: MessageFlags.Ephemeral | MessageFlags.IsComponentsV2,
            });
            return;
          }

          const matched = check.matched;
          const v2Card = buildV2ItemTrackerContainer({
            item: {
              productId: matched.id,
              productName: matched.name,
              categoryName: matched.categoryName,
              imageUrl: matched.primaryImageUrl,
              unitPriceCents: matched.priceCents,
              quantity: check.quantity,
            },
            liveProduct: matched,
            requestedByDiscordId: interaction.user.id,
          });
          await interaction.reply({
            components: [v2Card],
            flags: MessageFlags.IsComponentsV2,
          });
        }
        return;
      }

      // 6. Button Clicks
      if (interaction.isButton()) {
        const id = interaction.customId;

        if (id === 'vs_notify:START') {
          if (!isStaffInteraction(interaction)) {
            await interaction.reply({
              content: 'Only authorized VortexShop staff can start Auto-Notify.',
              flags: MessageFlags.Ephemeral,
            });
            return;
          }
          if (!state.notify.channelId) {
            await interaction.reply({
              content: 'Please select a notification channel from the dropdown first.',
              flags: MessageFlags.Ephemeral,
            });
            return;
          }

          state.notify.enabled = true;
          saveLocalState();

          await interaction.update({
            components: [buildNotifyDashboardContainer()],
            flags: MessageFlags.IsComponentsV2,
          });

          const startNotice = new ContainerBuilder()
            .setAccentColor(0x10b981)
            .addTextDisplayComponents(
              new TextDisplayBuilder().setContent(
                `### Auto-Notify Started\nLive alerts for **Stock Added** and **Stuff Sold** are now active in <#${state.notify.channelId}>.`
              )
            );
          await sendAutoNotifyContainer(startNotice, interaction.guild);
          return;
        }

        if (id === 'vs_notify:STOP') {
          if (!isStaffInteraction(interaction)) {
            await interaction.reply({
              content: 'Only authorized VortexShop staff can stop Auto-Notify.',
              flags: MessageFlags.Ephemeral,
            });
            return;
          }
          state.notify.enabled = false;
          saveLocalState();

          await interaction.update({
            components: [buildNotifyDashboardContainer()],
            flags: MessageFlags.IsComponentsV2,
          });
          return;
        }

        if (id === 'vs_support:OPEN_ITEM') {
          await interaction.showModal(buildOpenItemTicketModal());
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

        if (id === 'vs_support:STOCK_PREVIEW') {
          const container = buildV2StockPreviewContainer('');
          await interaction.reply({
            components: [container],
            flags: MessageFlags.Ephemeral | MessageFlags.IsComponentsV2,
          });
          return;
        }

        if (id.startsWith('vs_quickbuy:')) {
          const productId = id.slice('vs_quickbuy:'.length);
          const check = checkStockAvailability({ productId, requestedQty: 1 });

          if (!check.ok || !check.matched) {
            const declineCard = buildV2DeclineStockContainer({
              itemName: productId,
              reason: check.reason,
              requestedByDiscordId: interaction.user.id,
            });
            await interaction.reply({
              components: [declineCard],
              flags: MessageFlags.Ephemeral | MessageFlags.IsComponentsV2,
            });
            return;
          }

          await interaction.deferReply({ flags: MessageFlags.Ephemeral });
          const order = createOrderFromDiscordItem({
            discordId: interaction.user.id,
            discordUsername: interaction.user.username,
            matchedProduct: check.matched,
            quantity: 1,
          });
          const result = await createPurchaseTicket(order, undefined, true, interaction.guild);
          if (result.channelId) {
            await interaction.editReply(
              `Ticket **${order.orderNumber}** opened for **${check.matched.name}**: <#${result.channelId}>`
            );
          } else {
            await interaction.editReply(`Unable to open ticket: ${result.note}`);
          }
          return;
        }

        if (id === 'vs_support:OPEN') {
          await interaction.deferReply({ flags: MessageFlags.Ephemeral });
          const { channel: ch, error } = await createSupportTicketChannel(
            interaction.user.id,
            interaction.user.username,
            interaction.guild
          );
          if (!ch) {
            await interaction.editReply(`Ticket creation unavailable: ${error}`);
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
            if (state.orders[orderNumber]) {
              state.orders[orderNumber].ticketStatus = 'CLOSED';
              if (String(state.orders[orderNumber].status || '').toUpperCase() === 'COMPLETED') {
                await applyCompletedOrderStockDeduction(state.orders[orderNumber]);
              }
              saveLocalState();
            }
            bridgeRequest('/api/bot-bridge/order-status', 'POST', {
              orderNumber,
              ticketStatus: 'CLOSED',
              actor: `Discord:${interaction.user.username}`,
              note: 'Closed via Discord ticket button',
            }).catch(() => {});
            const ch = interaction.channel;
            if (ch) {
              await sendTicketCloseReceipt({
                channel: ch,
                closedByUser: interaction.user,
                fallbackGuild: interaction.guild,
              });
            }
            await interaction.editReply('Receipt sent with image and DM dispatched to buyer. Closing ticket in 3 seconds...');
            if (ch) {
              await ch.send('Ticket closed by staff. Archiving channel in 3 seconds...').catch(() => {});
              setTimeout(() => ch.delete('Ticket closed by staff').catch(() => {}), 3000);
            }
            return;
          }

          const newStatus = action;
          const localOrder = state.orders[orderNumber];
          if (localOrder) {
            localOrder.status = newStatus;
            if (['PAID', 'PROCESSING', 'COMPLETED'].includes(newStatus)) {
              localOrder.paymentStatus = 'PAID';
            } else if (newStatus === 'AWAITING_PAYMENT') {
              localOrder.paymentStatus = 'AWAITING';
            } else if (newStatus === 'CANCELLED') {
              localOrder.paymentStatus = localOrder.paymentStatus === 'PAID' ? 'REFUNDED' : 'UNPAID';
            }
            saveLocalState();
          }

          if (newStatus === 'COMPLETED' && localOrder) {
            await applyCompletedOrderStockDeduction(localOrder);
          }

          const synced = await bridgeRequest('/api/bot-bridge/order-status', 'POST', {
            orderNumber,
            status: newStatus,
            paymentStatus: localOrder?.paymentStatus,
            actor: `Discord:${interaction.user.username}`,
            note: `Updated via Discord ticket button by ${interaction.user.username}`,
          });

          const updatedOrder = synced?.order || localOrder;
          if (updatedOrder) {
            try {
              const refreshedContainer = buildV2PurchaseTicketContainer({
                order: updatedOrder,
                items: updatedOrder.items || [],
                buyerNote: updatedOrder.buyerNote,
              });
              await interaction.message.edit({
                components: [refreshedContainer],
                flags: MessageFlags.IsComponentsV2,
              });
            } catch {
              // Ignore uneditable message errors
            }
          }

          await interaction.editReply(
            `Order **${orderNumber}** updated to **${newStatus}**${
              newStatus === 'COMPLETED' ? ' (stock deducted automatically)' : ''
            }${synced ? ' and synced to VortexShop.' : '.'}`
          );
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

// Render.com Web Service Health Check Server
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
          autoNotifyEnabled: state.notify.enabled,
          autoNotifyChannelId: state.notify.channelId || null,
          orderNotificationChannelId: ORDER_NOTIFICATION_CHANNEL_ID || null,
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
  if (syncTimer) clearInterval(syncTimer);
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
        `[VortexBot] Message Content Intent is disabled in Discord Developer Portal -> Bot. Retrying without prefix (${COMMAND_PREFIX}) listener.`
      );
      await client.destroy().catch(() => {});
      return startBot(false);
    }
    console.error('[VortexBot] Login failed:', msg);
    process.exit(1);
  }
}

startBot(true);
