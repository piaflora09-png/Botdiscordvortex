import fs from 'fs';
import http from 'http';
import path from 'path';
import dotenv from 'dotenv';
import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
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
    if (Array.isArray(raw.dispatchedReceipts)) {
      raw.dispatchedReceipts.forEach((n) => state.dispatchedReceipts.add(n));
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
function buildV2ItemTrackerContainer({ item, liveProduct, requestedByDiscordId }) {
  const title = liveProduct?.name || item.productName;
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
  } else if (unitPrice === 0) {
    lines.push('Custom item request — middleman or staff will confirm price & delivery here.');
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
  const heroMedia = media.entries[0];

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

  if (media.entries.length > 0) {
    container.addMediaGalleryComponents(
      new MediaGalleryBuilder().addItems(
        ...media.entries.map((entry) =>
          new MediaGalleryItemBuilder().setURL(entry.url).setDescription(entry.description)
        )
      )
    );
  }

  const linkButtons = [];
  if (WEBSITE_URL) {
    linkButtons.push(
      new ButtonBuilder()
        .setLabel('Open Printable / PNG Receipt')
        .setStyle(ButtonStyle.Link)
        .setURL(`${WEBSITE_URL}/orders`)
    );
  }
  if (forBuyerDm && order.discordChannelUrl) {
    linkButtons.push(
      new ButtonBuilder()
        .setLabel('View Ticket Channel')
        .setStyle(ButtonStyle.Link)
        .setURL(order.discordChannelUrl)
    );
  }
  if (linkButtons.length > 0) {
    container.addActionRowComponents(new ActionRowBuilder().addComponents(...linkButtons));
  }

  container.addTextDisplayComponents(
    new TextDisplayBuilder().setContent(
      `-# Verified VortexShop Ledger · Issued ${new Date(completedAt).toUTCString()}`
    )
  );

  return { container, files: media.files };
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
      .setDescription('Close the current VortexShop ticket channel'),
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
    if (STAFF_ROLE_ID) {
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

    const channelSlug = enrichedOrder.orderNumber.replace('#', '').toLowerCase();
    const channel = await guild.channels.create({
      name: `ticket-${channelSlug}`,
      type: ChannelType.GuildText,
      parent: TICKET_CATEGORY_ID || undefined,
      topic: `VortexShop Order ${enrichedOrder.orderNumber} | Item: ${enrichedItems[0]?.productName || 'Order'} | Customer: ${enrichedOrder.discordUsername}`,
      permissionOverwrites: overwrites,
    });

    const v2Ticket = buildV2PurchaseTicketContainer({
      order: enrichedOrder,
      items: enrichedItems,
      buyerNote,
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
  if (!ORDER_NOTIFICATION_CHANNEL_ID) return false;
  const targetGuild = guild || (await getTargetGuild());
  if (!targetGuild) return false;

  const notifChannel = await targetGuild.channels
    .fetch(ORDER_NOTIFICATION_CHANNEL_ID)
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
    const sent = await notifChannel
      .send({
        components: [receiptBuilt.container],
        files: receiptBuilt.files.length > 0 ? receiptBuilt.files : undefined,
        flags: MessageFlags.IsComponentsV2,
      })
      .then(() => true)
      .catch(() => false);
    return sent;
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
  if (STAFF_ROLE_ID) {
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

  const channel = await guild.channels.create({
    name: `ticket-support-${cleanName}`,
    type: ChannelType.GuildText,
    parent: TICKET_CATEGORY_ID || undefined,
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
  return channel;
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
            // Seed historical completed orders on initial boot so old receipts aren't re-sent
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

  await syncWithWebsite();
  setInterval(syncWithWebsite, SYNC_INTERVAL_MS);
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
              `• \`${COMMAND_PREFIX}ticket <item>\` — Open a private purchase ticket & auto-track an item`,
              `• \`${COMMAND_PREFIX}track <item>\` — Post a V2 item card with price, stock, image & Buy button`,
              `• \`${COMMAND_PREFIX}stock [query]\` — Browse live inventory with instant Buy buttons`,
              `• \`${COMMAND_PREFIX}order <order_id>\` — Inspect order status & items`,
              `• \`${COMMAND_PREFIX}close\` — Close the active ticket channel`,
              `• \`${COMMAND_PREFIX}setup\` *(Staff)* — Deploy the Components V2 ticket & storefront panel`,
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
      const matched = findBestCatalogProduct(restArgs);
      if (!matched) {
        await message.reply(
          `No active catalog item matched "${restArgs}". Use \`${COMMAND_PREFIX}ticket ${restArgs}\` to open a custom item request.`
        );
        return;
      }
      const v2Card = buildV2ItemTrackerContainer({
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
      await message.reply({ components: [v2Card], flags: MessageFlags.IsComponentsV2 });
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
      if (!ch || !ch.name?.startsWith('ticket-')) {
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
      await message.reply('Closing ticket channel in 3 seconds...');
      setTimeout(() => ch.delete('Ticket closed via $close').catch(() => {}), 3000);
      return;
    }

    // Staff-only prefix commands below
    if (!['setup', 'status', 'addstaff', 'remove', 'complete'].includes(cmd)) return;

    if (!isStaffMember(message.member)) {
      await message.reply('Restricted: Only authorized VortexShop staff can run this command.');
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

      if (cmd === 'help') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const container = new ContainerBuilder()
          .setAccentColor(0x7c3aed)
          .addTextDisplayComponents(
            new TextDisplayBuilder().setContent(
              [
                '# VortexShop Bot — Command Reference',
                '• `/ticket [item]` — Open a private purchase ticket & auto-track an item',
                '• `/track <item>` — Post a V2 item card with price, stock, image & Buy button',
                '• `/stock [query]` — Browse live inventory with instant Buy buttons',
                '• `/order <order_id>` — Inspect order status & items',
                '• `/close` — Close the active ticket channel',
                '• `/setup` *(Staff)* — Deploy the Components V2 ticket & storefront panel',
                '• `/addstaff` / `/remove` *(Staff)* — Manage ticket participants',
                '• `/status` *(Staff)* — View bot gateway & catalog sync telemetry',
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
        const v2Card = buildV2ItemTrackerContainer({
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
          components: [v2Card],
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
        if (!ch || !ch.name?.startsWith('ticket-')) {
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
        await interaction.editReply('Closing ticket channel in 3 seconds...');
        setTimeout(() => ch.delete('Ticket closed via /close').catch(() => {}), 3000);
        return;
      }

      // Defer IMMEDIATELY within 3 seconds for all staff commands (/setup, /status, /addstaff, /remove)
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });

      if (!isStaffInteraction(interaction)) {
        await interaction.editReply('Restricted: Only authorized VortexShop staff can run this command.');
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

      if (interaction.customId.startsWith('vs_modal:TRACK_ITEM:')) {
        await interaction.deferReply();
        const itemName = interaction.fields.getTextInputValue('item_name').trim();
        const rawQty = parseInt(interaction.fields.getTextInputValue('quantity').trim() || '1', 10);
        const quantity = Number.isFinite(rawQty) && rawQty > 0 ? Math.min(99, rawQty) : 1;
        const matched = findBestCatalogProduct(itemName);
        const v2Card = buildV2ItemTrackerContainer({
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
          components: [v2Card],
          flags: MessageFlags.IsComponentsV2,
        });
      }
      return;
    }

    if (interaction.isButton()) {
      const id = interaction.customId;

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
          if (state.orders[orderNumber]) {
            state.orders[orderNumber].ticketStatus = 'CLOSED';
            saveLocalState();
          }
          await bridgeRequest('/api/bot-bridge/order-status', 'POST', {
            orderNumber,
            ticketStatus: 'CLOSED',
            actor: `Discord:${interaction.user.username}`,
            note: 'Closed via Discord ticket button',
          });
          await interaction.editReply('Closing ticket channel in 3 seconds...');
          const ch = interaction.channel;
          if (ch) {
            await ch.send('Ticket closed by staff. Archiving channel in 3 seconds...').catch(() => {});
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
