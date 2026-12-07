import path from 'node:path';
import { imageSize } from 'image-size';
import { createWorker } from 'tesseract.js';
import english from '@tesseract.js-data/eng';

export function receiptScanImage(value) {
  if (typeof value !== 'string' || value.length > 2_500_000 ||
      !/^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/.test(value)) return null;
  const image = Buffer.from(value.slice('data:image/jpeg;base64,'.length), 'base64');
  try {
    const { type, width, height } = imageSize(image);
    if (type !== 'jpg' || !width || !height || width > 1800 || height > 1800) return null;
    return image;
  } catch {
    return null;
  }
}

export function parseReceipt(text) {
  const lines = text.split(/\r?\n/).map((line) => line.trim().replace(/\s+/g, ' ')).filter(Boolean);
  const merchant = lines.slice(0, 7).find((line) =>
    line.length <= 60 && /[a-z]{2}/i.test(line) &&
    !/^(?:\d|welcome\b|thank you\b|(?:sales |tax )?receipt\b|invoice\b|store\s*#|(?:tel|phone|date|time)\b|www\.|https?:)/i.test(line) &&
    !/\d+[.,]\d{2}|\b(?:total|cashier|transaction)\b/i.test(line));

  let amount = null;
  let bestRank = 0;
  for (const [index, line] of lines.entries()) {
    if (/\b(?:sub\s*total|tax|change|savings|discount|tender(?:ed)?|tip|items?)\b/i.test(line)) continue;
    const label = line.match(/^(?:.*?\b)?(grand\s+total|amount\s+(?:due|paid)|balance\s+due|total)\b/i);
    if (!label) continue;
    const rank = /^total$/i.test(label[1]) ? 1 : 2;
    if (rank < bestRank) continue;
    const tail = line.slice(label.index + label[0].length).trim();
    const candidate = tail || lines[index + 1] || '';
    const price = candidate.match(/^[:\s$]*((?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2})\s*$/);
    if (!price) continue;
    const value = Number(price[1].replace(/,/g, ''));
    if (value <= 0 || value > 100000) continue;
    amount = value;
    bestRank = rank;
  }
  return { merchant: merchant || null, amount };
}

export async function scanReceipt(image) {
  const worker = await createWorker('eng', 1, {
    langPath: path.join(path.dirname(english.langPath), '4.0.0_best_int'),
    cacheMethod: 'none',
    errorHandler: () => {}, // Recognition failures reject the job promise.
  });
  let timer;
  try {
    const { data } = await Promise.race([
      worker.recognize(image),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Receipt scan timed out.')), 15000);
      }),
    ]);
    return parseReceipt(data.text);
  } finally {
    clearTimeout(timer);
    await worker.terminate();
  }
}
