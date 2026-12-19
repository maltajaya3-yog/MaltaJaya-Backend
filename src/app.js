import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { config } from './config.js';
import { query } from './db.js';
import { requireAuth } from './middleware/auth.js';
import { errorHandler, notFound } from './middleware/error.js';
import authRoutes from './modules/auth/auth.routes.js';
import productRoutes from './modules/products/products.routes.js';
import stockMovementRoutes from './modules/stock/stockMovements.routes.js';
import { customerRoutes, invoiceRoutes } from './modules/invoices/invoices.routes.js';
import productionQcRoutes from './modules/productionQc/productionQc.routes.js';
import { receivableRoutes } from './modules/receivables/receivables.routes.js';
import cashRoutes from './modules/cash/cash.routes.js';
import archiveRoutes from './modules/archive/archive.routes.js';
import payrollRoutes from './modules/payroll/payroll.routes.js';
import { attendanceRoutes } from './modules/attendances/attendance.routes.js';
import employeeRoutes from './modules/employees/employees.routes.js';
import productionRequirementRoutes from './modules/productionRequirements/productionRequirements.routes.js';
import userRoutes from './modules/users/users.routes.js';
import analyticsRoutes from './modules/analytics/analytics.routes.js';
import aiRoutes from './modules/ai/ai.routes.js';
import dsRoutes from './modules/ds/ds.routes.js';
import publicRoutes from './modules/public/publicChat.routes.js';
import { ok } from './utils/http.js';

export const app = express();

app.disable('x-powered-by');
app.use(helmet());
app.use(
  cors({
    origin: config.corsOrigins,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
    allowedHeaders: ['Content-Type', 'Authorization'],
  }),
);
app.use(express.json({ limit: '100kb' }));

// Foto produk (nama file UUID, isi tidak pernah berubah -> boleh di-cache lama).
// Cross-Origin-Resource-Policy dilonggarkan khusus folder ini agar <img> dari frontend bisa memuatnya.
app.use(
  '/uploads',
  helmet.crossOriginResourcePolicy({ policy: 'cross-origin' }),
  express.static(config.uploadDir, { index: false, dotfiles: 'deny', fallthrough: false, immutable: true, maxAge: '30d' }),
);

const api = express.Router();

api.get('/health', async (_req, res) => {
  let database = 'ok';
  try {
    await query('SELECT 1');
  } catch {
    database = 'down';
  }
  const status = database === 'ok' ? 200 : 503;
  return ok(res, { status: database === 'ok' ? 'ok' : 'degraded', database }, { status });
});

api.use('/auth', authRoutes);
// Chat katalog pengunjung landing page: tanpa login, diteruskan ke layanan AI dari server.
api.use('/public', publicRoutes);
api.use('/products', requireAuth, productRoutes);
api.use('/stock-movements', requireAuth, stockMovementRoutes);
api.use('/users', requireAuth, userRoutes);
api.use('/customers', requireAuth, customerRoutes);
api.use('/invoices', requireAuth, invoiceRoutes);
api.use('/production-qc', requireAuth, productionQcRoutes);
api.use('/production-requirements', requireAuth, productionRequirementRoutes);
api.use('/receivables', requireAuth, receivableRoutes);
api.use('/cash-transactions', requireAuth, cashRoutes);
api.use('/archive', requireAuth, archiveRoutes);
api.use('/payrolls', requireAuth, payrollRoutes);
api.use('/attendances', requireAuth, attendanceRoutes);
api.use('/employees', requireAuth, employeeRoutes);
api.use('/analytics', requireAuth, analyticsRoutes);
api.use('/ai', requireAuth, aiRoutes);
// Dasbor Data Science: memakai token khusus DS (lihat modules/ds/dsToken.js), bukan token login.
api.use('/ds', dsRoutes);

app.use('/api/v1', api);
app.use(notFound);
app.use(errorHandler);
