import crypto from 'crypto';
import { FiscalPeriodModel, IdempotencyKeyModel, normalizeDoc, normalizeDocs } from '../../db/models.ts';
import { AuthRequest } from '../../middleware/auth.ts';
import { HttpError } from '../../middleware/errorHandler.ts';
import { isDateInClosedFiscalPeriod } from '../../utils/accounting.ts';

export function isExpensePosted(e: { postingStatus?: string | null; approvalStatus?: string | null }): boolean {
  return e.postingStatus === 'Posted' || e.approvalStatus === 'Posted' || e.approvalStatus === 'Paid';
}

export async function assertOpenFiscalPeriod(companyId: string, entryDate: string): Promise<void> {
  const periods = normalizeDocs<any>(await FiscalPeriodModel.find({ companyId }).lean());
  const check = isDateInClosedFiscalPeriod(entryDate, periods);
  if (check.closed) {
    throw new HttpError(
      403,
      `Accounting period "${check.periodName}" is closed for date ${entryDate}. Reopen the period or choose an open fiscal date.`
    );
  }
}

export async function runWithIdempotency(
  req: AuthRequest,
  res: any,
  companyId: string,
  endpoint: string,
  fn: () => Promise<{ status: number; body: unknown }>
) {
  const rawKey = req.headers['idempotency-key'];
  const key = typeof rawKey === 'string' ? rawKey.trim() : '';
  if (key) {
    const existing = normalizeDoc<any>(
      await IdempotencyKeyModel.findOne({ companyId, idempotencyKey: key }).lean()
    );
    if (existing) {
      return res.status(existing.responseStatus).json(existing.responseBodyJson);
    }
  }
  const result = await fn();
  if (key) {
    await IdempotencyKeyModel.updateOne(
      { companyId, idempotencyKey: key },
      {
        $setOnInsert: {
          _id: crypto.randomUUID(),
          companyId,
          idempotencyKey: key,
          endpoint,
          responseStatus: result.status,
          responseBodyJson: result.body as any,
        },
      },
      { upsert: true }
    );
  }
  return res.status(result.status).json(result.body);
}
