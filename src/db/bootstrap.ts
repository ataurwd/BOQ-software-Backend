import crypto from 'crypto';
import {
  SystemDefaultModel,
  CompanySettingsModel,
  ChartOfAccountModel,
  BankAccountModel,
  ExpenseCategoryModel,
  MaterialCategoryModel,
  FiscalPeriodModel,
  createDoc,
  insertManyDocs,
} from './models.ts';

function stripMeta(row: Record<string, any>): Record<string, any> {
  const { _id, id, companyId, __v, ...rest } = row;
  return rest;
}

/**
 * Provision initial configuration, Chart of Accounts, Bank/MFS wallets, categories,
 * and open fiscal period for a newly registered company from database-stored templates
 * (`system_defaults` collection in MongoDB).
 */
export async function bootstrapCompanyDefaults(companyId: string) {
  const sysRows = await SystemDefaultModel.find({}).lean();
  const byKey = new Map<string, any>(sysRows.map((d: any) => [d.key, d.data]));

  const settingsTpl = byKey.get('company_settings');
  if (settingsTpl && typeof settingsTpl === 'object') {
    await CompanySettingsModel.updateOne(
      { companyId },
      {
        $setOnInsert: {
          _id: crypto.randomUUID(),
          companyId,
          ...settingsTpl,
        },
      },
      { upsert: true }
    );
  }

  const coaTpl = byKey.get('chart_of_accounts');
  if (Array.isArray(coaTpl) && coaTpl.length > 0) {
    const existingCoa = await ChartOfAccountModel.findOne({ companyId }).lean();
    if (!existingCoa) {
      await insertManyDocs(
        ChartOfAccountModel,
        coaTpl.map((item: any) => ({ ...stripMeta(item), companyId }))
      );
    }
  }

  const bankTpl = byKey.get('bank_accounts');
  if (Array.isArray(bankTpl) && bankTpl.length > 0) {
    const existingBanks = await BankAccountModel.findOne({ companyId }).lean();
    if (!existingBanks) {
      await insertManyDocs(
        BankAccountModel,
        bankTpl.map((item: any) => ({ ...stripMeta(item), companyId }))
      );
    }
  }

  const expCatTpl = byKey.get('expense_categories');
  if (Array.isArray(expCatTpl) && expCatTpl.length > 0) {
    const existingExpCats = await ExpenseCategoryModel.findOne({ companyId }).lean();
    if (!existingExpCats) {
      await insertManyDocs(
        ExpenseCategoryModel,
        expCatTpl.map((item: any) => ({ ...stripMeta(item), companyId }))
      );
    }
  }

  const matCatTpl = byKey.get('material_categories');
  if (Array.isArray(matCatTpl) && matCatTpl.length > 0) {
    const existingWorkCats = await MaterialCategoryModel.findOne({ companyId }).lean();
    if (!existingWorkCats) {
      await insertManyDocs(
        MaterialCategoryModel,
        matCatTpl.map((item: any) => ({ ...stripMeta(item), companyId }))
      );
    }
  }

  const fyTpl = byKey.get('fiscal_period');
  if (fyTpl && typeof fyTpl === 'object') {
    const existingPeriod = await FiscalPeriodModel.findOne({ companyId }).lean();
    if (!existingPeriod) {
      const now = new Date();
      const startMonth = Number(fyTpl.startMonth || 7);
      const endMonth = Number(fyTpl.endMonth || 6);
      const startYear = now.getMonth() + 1 >= startMonth ? now.getFullYear() : now.getFullYear() - 1;
      const endYear = endMonth < startMonth ? startYear + 1 : startYear;
      const pad = (n: number) => String(n).padStart(2, '0');
      const suffix = fyTpl.labelSuffix ? ` ${fyTpl.labelSuffix}` : '';
      await createDoc(FiscalPeriodModel, {
        companyId,
        name: `FY ${startYear}-${endYear}${suffix}`,
        startDate: `${startYear}-${pad(startMonth)}-${pad(Number(fyTpl.startDay || 1))}`,
        endDate: `${endYear}-${pad(endMonth)}-${pad(Number(fyTpl.endDay || 30))}`,
        isClosed: Boolean(fyTpl.isClosed),
      });
    }
  }
}
