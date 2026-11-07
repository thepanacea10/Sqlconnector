import { Router, json } from 'express';
import cors from 'cors';
import { hostname, homedir } from 'node:os';
import path from 'node:path';
import { APPROVED_SETTLEMENT_METHODS, createSettlementService, openSettlementSandbox } from '../supplierSettlements.js';
import { renderSettlementPdf } from '../supplierSettlementReceipt.js';
import { createSettlementSecurity } from '../supplierSettlementSecurity.js';
import { openProductionSettlement, PRODUCTION_SETTLEMENT } from '../supplierSettlementProduction.js';

export function createSupplierSettlementRouter({ enabled = false, security, service, origin, mode = 'sandbox', unavailableCode, renderPdf = renderSettlementPdf } = {}) {
  const router = Router();
  router.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
  if (enabled && origin) router.use(cors({
    origin: (value, callback) => callback(null, value === origin ? origin : false), credentials: true,
    methods: ['GET', 'POST'], allowedHeaders: ['Content-Type', 'x-settlement-csrf']
  }));
  router.get('/capabilities', (_req, res) => res.json({ success: true, mode: enabled ? mode : 'disabled',
    productionSaving: enabled && mode === 'production', ...(unavailableCode ? { unavailableCode } : {}) }));
  router.use((_req, res, next) => {
    if (!enabled || !security || !service) return res.status(503).json({ success: false, code: 'PRODUCTION_DISABLED', message: 'حفظ الإنتاج غير مفعّل.' });
    next();
  });
  const smallJson = json({ limit: '32kb' }), receiptJson = json({ limit: '1300kb' });
  router.use((req, res, next) => (req.method === 'POST' && /^\/payments\/[^/]+\/receipt\.pdf$/.test(req.path) ? receiptJson : smallJson)(req, res, next));
  const asyncRoute = fn => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
  router.post('/login', security?.requireOrigin || ((_q, _s, n) => n()), (req, res) => security.login(req, res));
  router.get('/session', (req, res) => security.session(req, res));
  router.use((req, res, next) => req.method === 'GET' ? next() : security.requireOrigin(req, res, next));
  router.use((req, res, next) => security.requireSession(req, res, next));
  router.use((req, res, next) => ['GET', 'POST'].includes(req.method) ? next() : res.status(405).json({
    success: false, code: 'IMMUTABLE_PAYMENT', message: 'تعديل السداد أو حذفه غير متاح.'
  }));
  router.post('/logout', (req, res) => security.logout(req, res));
  router.get('/payment-methods', (_req, res) => res.json({ success: true, methods: APPROVED_SETTLEMENT_METHODS.map(method => ({
    ...method, cashBookNo: mode === 'production' ? method.cashBookNo : null
  })) }));
  router.get('/suppliers/:id/invoices', asyncRoute(async (req, res) => res.json({ success: true, ...await service.getInvoices(Number(req.params.id)) })));
  router.get('/suppliers/:id/payments', asyncRoute(async (req, res) => res.json({ success: true,
    ...await service.listReceipts(Number(req.params.id), req.query.page === undefined ? 1 : Number(req.query.page), req.query.pageSize === undefined ? 10 : Number(req.query.pageSize)) })));
  const exportReceipt = asyncRoute(async (req, res) => {
    const receipt = await service.getReceipt(req.params.id);
    const pdf = await renderPdf(receipt, req.method === 'POST' ? { logoDataUrl: req.body?.logoDataUrl } : undefined);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="supplier-payment-${receipt.receiptNumber}.pdf"`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(pdf);
  });
  router.get('/payments/:id/receipt.pdf', exportReceipt);
  router.post('/payments/:id/receipt.pdf', exportReceipt);
  router.get('/receipts/by-payment/:id', asyncRoute(async (req, res) => res.json({ success: true,
    receipt: await service.findReceiptByPayment(Number(req.params.id), Number(req.query.supplierId)) })));
  router.get('/payments/:id', asyncRoute(async (req, res) => res.json({ success: true, receipt: await service.getReceipt(req.params.id) })));
  router.post('/payments', asyncRoute(async (req, res) => {
    const posted = await service.post(req.body);
    // Re-read the immutable receipt after commit; PDF export is a separate GET.
    res.json({ success: true, receipt: await service.getReceipt(posted.requestId) });
  }));
  // Physical fixture restoration is not an approved accounting cancellation.
  router.post('/payments/:id/restore-sandbox', (_req, res) => res.status(405).json({
    success: false, code: 'CANCELLATION_DISABLED', message: 'الإلغاء المحاسبي غير مفعّل.'
  }));
  router.post('/payments/:id/cancel', (_req, res) => res.status(405).json({ success: false, code: 'CANCELLATION_DISABLED', message: 'الإلغاء المحاسبي غير مفعّل.' }));
  router.use((_req, res) => res.status(404).json({ success: false, code: 'SETTLEMENT_ROUTE_NOT_FOUND', message: 'مسار السداد غير موجود.' }));
  router.use((error, _req, res, _next) => {
    res.status(error.statusCode || 503).json({ success: false, code: error.code || 'SETTLEMENT_UNAVAILABLE', message: error.statusCode ? error.message : 'تعذر تأكيد نتيجة السداد. أعد المحاولة بنفس معرف الطلب.' });
  });
  return router;
}

// Never reuse the public read pool or Stock Check authorization. Enabling the
// financial path requires separate authorization and a dedicated guarded write pool.
export async function configuredSupplierSettlementRouter(env = process.env) {
  const mode = env.SUPPLIER_SETTLEMENT_MODE;
  if (!['sandbox', 'production'].includes(mode)) return createSupplierSettlementRouter();
  let pool;
  try {
    if (mode === 'production' && (env.SUPPLIER_SETTLEMENT_ENABLE_PRODUCTION !== '1' ||
        env.SUPPLIER_SETTLEMENT_ORIGIN !== 'https://flow.altiryaq-pharma.com')) {
      return createSupplierSettlementRouter({ unavailableCode: 'PRODUCTION_CONFIGURATION_REQUIRED' });
    }
    const security = createSettlementSecurity({ hash: env.SUPPLIER_SETTLEMENT_ADMIN_HASH,
      origin: env.SUPPLIER_SETTLEMENT_ORIGIN, secureCookie: mode === 'production' || env.NODE_ENV !== 'test',
      sessionFile: mode === 'production' ? path.join(env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local'), 'Teryaq', 'SupplierSettlementSessions', 'sessions.json') : undefined });
    const actor = { key: env.SUPPLIER_SETTLEMENT_OPERATOR,
      userNo: mode === 'production' ? PRODUCTION_SETTLEMENT.userNo : Number(env.SUPPLIER_SETTLEMENT_USER_NO),
      cashBookNo: mode === 'production' ? PRODUCTION_SETTLEMENT.cashBookNo : Number(env.SUPPLIER_SETTLEMENT_CASHBOOK_NO), computerName: hostname() };
    if (!actor.key) throw Object.assign(new Error('Financial operator not configured'), { code: 'OPERATOR_MAPPING_REQUIRED' });
    pool = mode === 'production' ? await openProductionSettlement(env) : await openSettlementSandbox();
    return createSupplierSettlementRouter({ enabled: true, security, mode,
      service: createSettlementService(pool, actor, { production: mode === 'production', integrationGuid: env.SUPPLIER_SETTLEMENT_INTEGRATION_GUID }),
      origin: env.SUPPLIER_SETTLEMENT_ORIGIN });
  } catch (error) {
    await pool?.close();
    // A misconfigured financial namespace must not take down existing read APIs.
    console.warn('[supplier-settlements] Financial path disabled:', error.statusCode ? error.code : 'CONFIGURATION_UNAVAILABLE');
    return createSupplierSettlementRouter({ unavailableCode: 'FINANCIAL_CONFIGURATION_UNAVAILABLE' });
  }
}
