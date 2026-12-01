import crypto from 'crypto';
import { FiscalPeriodModel, IdempotencyKeyModel, normalizeDoc, normalizeDocs } from '../../db/models.ts';
import { AuthRequest } from '../../middleware/auth.ts';
import { HttpError } from '../../middleware/errorHandler.ts';
import { isDateInClosedFiscalPeriod } from '../../utils/accounting.ts';
import { assertIsoDate } from '../../utils/validation.ts';

export function isExpensePosted(e: { postingStatus?: string | null; approvalStatus?: string | null }): boolean {
  return e.postingStatus === 'Posted' || e.approvalStatus === 'Posted' || e.approvalStatus === 'Paid';
}

export async function assertOpenFiscalPeriod(companyId: string, entryDate: string): Promise<void> {
  const validDate = assertIsoDate(entryDate, 'entryDate', false);
  const periods = normalizeDocs<any>(await FiscalPeriodModel.find({ companyId }).lean());
  const check = isDateInClosedFiscalPeriod(validDate, periods);
  if (check.closed) {
    throw new HttpError(
      403,
      `Accounting period "${check.periodName}" is closed for date ${validDate}. Reopen the period or choose an open fiscal date.`
    );
  }
}

/**
 * Atomic idempotency guard claiming `{ companyId, endpoint, idempotencyKey }` BEFORE executing the mutation
 * so concurrent retries cannot race into double-posting financial vouchers.
 */
export async function runWithIdempotency(
  req: AuthRequest,
  res: any,
  companyId: string,
  endpoint: string,
  fn: () => Promise<{ status: number; body: unknown }>
) {
  const rawKey = req.headers['idempotency-key'];
  const key = typeof rawKey === 'string' ? rawKey.trim().slice(0, 128) : '';

  if (!key) {
    const result = await fn();
    return res.status(result.status).json(result.body);
  }

  let claimedId: string | null = null;
  try {
    claimedId = crypto.randomUUID();
    await IdempotencyKeyModel.create({
      _id: claimedId,
      companyId,
      endpoint,
      idempotencyKey: key,
      status: 'pending',
      responseStatus: 0,
      responseBodyJson: {},
    });
  } catch (err: any) {
    if (err?.code === 11000) {
      const existing = normalizeDoc<any>(
        await IdempotencyKeyModel.findOne({ companyId, endpoint, idempotencyKey: key }).lean()
      );
      if (existing?.status === 'completed') {
        return res.status(existing.responseStatus).json(existing.responseBodyJson);
      }
      throw new HttpError(409, 'A request with this Idempotency-Key is already being processed.');
    }
    throw err;
  }

  try {
    const result = await fn();
    await IdempotencyKeyModel.updateOne(
      { _id: claimedId, companyId },
      {
        $set: {
          status: 'completed',
          responseStatus: result.status,
          responseBodyJson: result.body as any,
        },
      }
    );
    return res.status(result.status).json(result.body);
  } catch (err) {
    // Release pending claim on failure so legitimate retries can proceed
    await IdempotencyKeyModel.deleteOne({ _id: claimedId, companyId, status: 'pending' }).catch(() => {});
    throw err;
  }
}
