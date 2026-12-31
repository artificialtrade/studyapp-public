// Getting the page off the iPad: PNG, PDF, the iOS share sheet, and the clipboard.
//
// Everything here takes the same source — a data: URL of the page as PNG (ink.js toPNG()) — and
// builds the file locally. No server round trip, so it works offline and never exposes the page.

function dataUrlToBytes(dataUrl) {
  const b64 = dataUrl.split(',')[1] || '';
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function pngToJpeg(png, quality = 0.94) {
  const img = await new Promise((resolve, reject) => {
    const i = new Image();
    i.onload = () => resolve(i);
    i.onerror = reject;
    i.src = png;
  });
  const c = document.createElement('canvas');
  c.width = img.width;
  c.height = img.height;
  const g = c.getContext('2d');
  g.fillStyle = '#ffffff';
  g.fillRect(0, 0, c.width, c.height);
  g.drawImage(img, 0, 0);
  return { dataUrl: c.toDataURL('image/jpeg', quality), w: img.width, h: img.height };
}

/** Minimal single-page PDF wrapping a JPEG (PDF 1.4, /DCTDecode). A4 in points. */
async function buildPdf(png, title = 'Study') {
  const { dataUrl, w, h } = await pngToJpeg(png);
  const jpeg = dataUrlToBytes(dataUrl);

  const PAGE_W = 595.28, PAGE_H = 841.89, MARGIN = 28;
  const scale = Math.min((PAGE_W - MARGIN * 2) / w, (PAGE_H - MARGIN * 2) / h);
  const dw = w * scale, dh = h * scale;
  const x = (PAGE_W - dw) / 2, y = (PAGE_H - dh) / 2;

  const enc = new TextEncoder();
  const chunks = [];
  const offsets = [];
  let pos = 0;
  const push = (str) => { const b = enc.encode(str); chunks.push(b); pos += b.length; };
  const pushBin = (bytes) => { chunks.push(bytes); pos += bytes.length; };

  push('%PDF-1.4\n');
  offsets[1] = pos; push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  offsets[2] = pos; push('2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n');
  offsets[3] = pos;
  push(`3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] ` +
       `/Resources << /XObject << /Im0 5 0 R >> >> /Contents 4 0 R >>\nendobj\n`);
  const content = `q\n${dw.toFixed(2)} 0 0 ${dh.toFixed(2)} ${x.toFixed(2)} ${y.toFixed(2)} cm\n/Im0 Do\nQ\n`;
  offsets[4] = pos;
  push(`4 0 obj\n<< /Length ${content.length} >>\nstream\n${content}endstream\nendobj\n`);
  offsets[5] = pos;
  push(`5 0 obj\n<< /Type /XObject /Subtype /Image /Width ${w} /Height ${h} ` +
       `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`);
  pushBin(jpeg);
  push('\nendstream\nendobj\n');

  const xref = pos;
  push('xref\n0 6\n0000000000 65535 f \n');
  for (let i = 1; i <= 5; i++) push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  push(`trailer\n<< /Size 6 /Root 1 0 R /Info << /Title (${title.replace(/[()\\]/g, '')}) >> >>\n` +
       `startxref\n${xref}\n%%EOF\n`);

  return new Blob(chunks, { type: 'application/pdf' });
}

const stamp = () => new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');

function download(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

async function resolvePng(toPNG) {
  const png = typeof toPNG === 'function' ? await Promise.resolve(toPNG()) : toPNG;
  return (typeof png === 'string' && png.startsWith('data:')) ? png : null;
}

export async function savePng(toPNG, name = 'study') {
  const png = await resolvePng(toPNG);
  if (!png) return { ok: false, why: 'nothing drawn' };
  download(new Blob([dataUrlToBytes(png)], { type: 'image/png' }), `${name}-${stamp()}.png`);
  return { ok: true, kind: 'png' };
}

export async function savePdf(toPNG, name = 'study') {
  const png = await resolvePng(toPNG);
  if (!png) return { ok: false, why: 'nothing drawn' };
  const pdf = await buildPdf(png, name);
  download(pdf, `${name}-${stamp()}.pdf`);
  return { ok: true, kind: 'pdf' };
}

/** iOS share sheet: gives "Save to Files" with a folder picker, AirDrop, Mail, everything. */
export async function shareWork(toPNG, name = 'study', kind = 'pdf') {
  const png = await resolvePng(toPNG);
  if (!png) return { ok: false, why: 'nothing drawn' };
  let file;
  if (kind === 'png') {
    file = new File([dataUrlToBytes(png)], `${name}-${stamp()}.png`, { type: 'image/png' });
  } else {
    file = new File([await buildPdf(png, name)], `${name}-${stamp()}.pdf`, { type: 'application/pdf' });
  }
  if (navigator.canShare?.({ files: [file] }) && navigator.share) {
    await navigator.share({ files: [file], title: name });
    return { ok: true, kind, via: 'share-sheet' };
  }
  download(file, file.name);
  return { ok: true, kind, via: 'download' };
}

export async function copyWork(toPNG) {
  const png = await resolvePng(toPNG);
  if (!png) return { ok: false, why: 'nothing drawn' };
  if (typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) {
    return { ok: false, why: 'clipboard image write unsupported' };
  }
  try {
    const blob = new Blob([dataUrlToBytes(png)], { type: 'image/png' });
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
    return { ok: true };
  } catch (err) {
    return { ok: false, why: err.message };
  }
}

export default { savePng, savePdf, shareWork, copyWork };
