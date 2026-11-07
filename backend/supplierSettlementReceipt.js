import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { settlementError } from './supplierSettlements.js';

let activeExports = 0;
const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const dateLabel = value => /^\d{4}-\d{2}-\d{2}$/.test(value || '') ? value.split('-').reverse().join('/') : '-';

export function validateReceiptLogo(value) {
  if (value === undefined || value === '') return '';
  if (typeof value !== 'string' || value.length > 1230000) throw settlementError('INVALID_RECEIPT_LOGO', 'شعار الطباعة غير صالح أو حجمه كبير.', 400);
  const match = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  const bytes = match ? Buffer.from(match[2], 'base64') : Buffer.alloc(0);
  const valid = match && bytes.length <= 900 * 1024 && (
    (match[1] === 'png' && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) ||
    (match[1] === 'jpeg' && bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) ||
    (match[1] === 'webp' && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP'));
  if (!valid) throw settlementError('INVALID_RECEIPT_LOGO', 'استخدم شعار PNG أو JPG أو WebP من إعدادات الطباعة.', 400);
  return value;
}

export function receiptHtml(receipt, logo = '', font = '') {
  if (receipt.state !== 'posted' || !receipt.receiptNumber || !receipt.allocations?.length) {
    throw settlementError('RECEIPT_NOT_POSTED', 'لا يمكن إصدار إيصال لعملية غير مؤكدة.', 409);
  }
  const rows = receipt.allocations.map(row => `<tr><td>${escape(row.invoiceNo)}</td><td>${escape(row.movementNo)}</td><td>${escape(row.paymentId)}</td><td class="number">${escape(row.amount)}</td></tr>`).join('');
  return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:">
    <title>إيصال سداد ${escape(receipt.receiptNumber)}</title><style>
    @font-face{font-family:'Cairo';src:url(data:font/ttf;base64,${font}) format('truetype');font-weight:200 1000;font-style:normal;font-display:block}
    @page{size:A4 portrait;margin:14mm}*{box-sizing:border-box}body{font:14px 'Cairo',sans-serif;color:#172c29;margin:0;line-height:1.8}
    header{display:flex;flex-direction:column;align-items:center;text-align:center;gap:6px;border-bottom:2px solid #078579;padding-bottom:18px}header img{width:90px;height:90px;object-fit:contain}h1{font-size:25px;font-weight:900;margin:0}h2{font-size:16px;font-weight:700;margin:0;color:#06776e}
    .meta{display:grid;grid-template-columns:1fr 1fr;gap:7px 20px;margin:20px 0}.meta div{overflow-wrap:anywhere}.wide{grid-column:1/-1}.muted{color:#586b66}strong{font-weight:700}
    .amount{background:#edf8f5;border:1px solid #b8e0d5;border-radius:8px;padding:16px;margin:18px 0;text-align:center;break-inside:avoid}.amount strong{font-size:30px;color:#06776e;display:block}.number{direction:ltr;unicode-bidi:isolate;white-space:nowrap;font-variant-numeric:tabular-nums}
    table{border-collapse:collapse;width:100%;font-size:12px;table-layout:fixed}thead{display:table-header-group}th{background:#eef5f3}td,th{border:1px solid #d4dfdc;padding:8px 5px;text-align:center;overflow-wrap:anywhere}tr{break-inside:avoid}.remaining{color:#a51e29;font-weight:700}
    .totals{margin-top:14px;break-inside:avoid}.test{border:2px solid #a51e29;color:#a51e29;padding:8px;margin:12px 0;font-weight:700}footer{border-top:1px solid #d4dfdc;margin-top:32px;padding-top:12px;font-size:12px;display:flex;justify-content:space-between;gap:20px;break-inside:avoid}footer .phone{direction:ltr;font-weight:700}
    </style></head><body><header>${logo ? `<img src="${escape(validateReceiptLogo(logo))}" alt="شعار الصيدلية">` : ''}<h1>صيدلية الترياق الشافي</h1><h2>إيصال سداد مورد</h2></header>
    ${receipt.mode !== 'production' ? '<p class="test">نسخة اختبار فقط — ليس إيصال إنتاج</p>' : ''}
    <section class="meta"><div><span class="muted">رقم الإيصال: </span><strong class="number">${escape(receipt.receiptNumber)}</strong></div><div><span class="muted">تاريخ السداد: </span><strong class="number">${dateLabel(receipt.date)}</strong></div>
    <div class="wide"><span class="muted">المورد: </span><strong>${escape(receipt.supplierName)}</strong> <span class="muted">(${escape(receipt.supplierId)})</span></div>
    <div><span class="muted">طريقة السداد: </span><strong>${escape(receipt.paymentMethod || 'غير محفوظة')}</strong></div><div><span class="muted">الخزينة: </span>${escape(receipt.cashBookName)}</div>
    <div class="wide"><span class="muted">الملاحظة: </span>${escape(receipt.note || '-')}</div><div class="wide"><span class="muted">سُجّل بواسطة: </span>${escape(receipt.userName)}</div></section>
    <div class="amount">المبلغ المسدد<strong><span class="number">${escape(receipt.amount)}</span> د.ل</strong></div>
    <table><thead><tr><th>الفاتورة</th><th>الحركة</th><th>رقم السداد</th><th>المبلغ المسدد</th></tr></thead><tbody>${rows}</tbody></table>
    <section class="totals"><p>المتبقي من حساب المورد بعد السداد: ${receipt.supplierRemainingAfter != null ? `<strong class="number remaining">${escape(receipt.supplierRemainingAfter)}</strong> د.ل` : '<span class="muted">غير محفوظ في هذا الإيصال</span>'}</p></section>
    <footer><span>أجدابيا حي 7 أكتوبر</span><span class="phone">0915938155</span></footer></body></html>`;
}

export async function renderSettlementPdf(receipt, { logoDataUrl } = {}) {
  const logo = validateReceiptLogo(logoDataUrl);
  if (activeExports >= 2) throw settlementError('PDF_BUSY', 'خدمة الإيصالات مشغولة؛ أعد تنزيل الإيصال لاحقًا دون تكرار السداد.', 429);
  activeExports++;
  let directory;
  const root = path.resolve(process.env.LOCALAPPDATA || os.tmpdir(), 'Teryaq', 'SupplierReceipts');
  try {
    // Use the installed browser in an isolated hidden process, never the user's profile.
    const candidates = [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA]
      .filter(Boolean).map(base => path.join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    let executable;
    for (const candidate of candidates) { try { await fs.access(candidate); executable = candidate; break; } catch { /* Try the next standard installation. */ } }
    if (!executable) throw Error('PDF browser unavailable');
    const font = await fs.readFile(new URL('../../teryaq-flow/public/fonts/cairo/Cairo.ttf', import.meta.url));
    await fs.mkdir(root, { recursive: true });
    directory = await fs.mkdtemp(path.join(root, 'receipt-'));
    const html = path.join(directory, 'receipt.html'), pdf = path.join(directory, 'receipt.pdf');
    await fs.writeFile(html, receiptHtml(receipt, logo, font.toString('base64')), { mode: 0o600 });
    await new Promise((resolve, reject) => {
      const child = spawn(executable, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
        '--no-pdf-header-footer', '--disable-extensions', `--user-data-dir=${path.join(directory, 'profile')}`, `--print-to-pdf=${pdf}`, pathToFileURL(html).href],
      { windowsHide: true, stdio: 'ignore' });
      let timedOut = false;
      const timeout = setTimeout(() => { timedOut = true; child.kill(); }, 20000);
      child.once('error', error => { clearTimeout(timeout); reject(error); });
      child.once('close', code => { clearTimeout(timeout); code === 0 && !timedOut ? resolve() : reject(Error('PDF rendering unavailable')); });
    });
    const output = await fs.readFile(pdf);
    if (output.length > 10 * 1024 * 1024 || output.subarray(0, 5).toString() !== '%PDF-') throw Error('Invalid PDF output');
    return output;
  } catch (error) {
    if (error.statusCode) throw error;
    throw settlementError('PDF_UNAVAILABLE', 'تعذر إنشاء PDF. السداد لا يتأثر؛ أعد تنزيل الإيصال من السجل دون إعادة السداد.', 503);
  } finally {
    activeExports--;
    // Delete only the unique directory created above, beneath the known private root.
    if (directory && path.dirname(path.resolve(directory)) === root && path.basename(directory).startsWith('receipt-')) {
      await fs.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => console.warn('[supplier-receipts] Temporary receipt cleanup needs review.'));
    }
  }
}
