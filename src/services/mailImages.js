import crypto from 'node:crypto';

// Pictures in a mail that live on another site are hidden by many inboxes, and
// always in the spam folder. The company's logo in the signature is therefore
// put inside the mail itself, the way Gmail does it for a pasted signature.
//
// People can paste their own signature, so only these hosts are ever asked.
const TRUSTED = [/(^|\.)contify\.com$/i, /^(ci|lh)\d+\.googleusercontent\.com$/i];
const TYPES = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif' };
const MAX_BYTES = 200_000;
const MAX_IMAGES = 6;
const KEEP = 24 * 60 * 60 * 1000;
const RETRY = 5 * 60 * 1000;

const cache = new Map();

async function download(url) {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(6000) });
  const extension = TYPES[(response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()];
  if (!response.ok || !extension || Number(response.headers.get('content-length') ?? 0) > MAX_BYTES) return null;
  const content = Buffer.from(await response.arrayBuffer());
  return content.length && content.length <= MAX_BYTES ? { content, extension } : null;
}

// The picture, kept for a day. One that could not be had is tried again later,
// and the mail goes with the link as before.
async function pictureAt(url) {
  const known = cache.get(url);
  if (known && known.until > Date.now()) return known.picture;
  const picture = await download(url).catch(() => null);
  if (cache.size > 200) cache.clear();
  cache.set(url, { picture: picture ?? known?.picture ?? null, until: Date.now() + (picture ? KEEP : RETRY) });
  return cache.get(url).picture;
}

function trusted(address) {
  try {
    const url = new URL(address);
    return url.protocol === 'https:' && !url.port && TRUSTED.some((host) => host.test(url.hostname));
  } catch {
    return false;
  }
}

const IMAGE = /(<img\b[^>]*?\ssrc=")(https:[^"]+)(")/gi;
const addressIn = (source) => source.replace(/&amp;/g, '&');

// The mail's HTML with the pictures it may carry named by `cid:`, and those
// pictures to go along with it.
export async function withPicturesInside(html = '') {
  const addresses = [...new Set([...html.matchAll(IMAGE)].map((match) => addressIn(match[2])))].filter(trusted).slice(0, MAX_IMAGES);
  const pictures = new Map();
  await Promise.all(
    addresses.map(async (address) => {
      const picture = await pictureAt(address);
      if (picture) pictures.set(address, picture);
    }),
  );
  if (!pictures.size) return { html, attachments: undefined };

  const cids = new Map(
    [...pictures.keys()].map((address) => [address, `${crypto.createHash('sha256').update(address).digest('hex').slice(0, 20)}@teamdesk`]),
  );
  return {
    html: html.replace(IMAGE, (whole, start, source, end) => {
      const cid = cids.get(addressIn(source));
      return cid ? `${start}cid:${cid}${end}` : whole;
    }),
    attachments: [...pictures].map(([address, { content, extension }], index) => ({
      filename: `signature-${index + 1}.${extension}`,
      content,
      cid: cids.get(address),
      contentDisposition: 'inline',
    })),
  };
}
