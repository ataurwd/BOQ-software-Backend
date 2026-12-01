import crypto from 'crypto';
import {
  CompanySettingsModel,
  RoleModel,
  PermissionModel,
  ChartOfAccountModel,
  BankAccountModel,
  ExpenseCategoryModel,
  MaterialCategoryModel,
  FiscalPeriodModel,
  createDoc,
  insertManyDocs,
} from './models.ts';
import { ALL_PERMISSIONS, SYSTEM_ROLES } from '../utils/rbac.ts';

let rolesBootstrapped = false;

export async function ensureSystemRolesBootstrapped() {
  if (rolesBootstrapped) return;
  for (const r of SYSTEM_ROLES) {
    await RoleModel.updateOne(
      { code: r.code },
      {
        $setOnInsert: {
          _id: crypto.randomUUID(),
          code: r.code,
          name: r.name,
          description: r.description,
          permissionsJson: r.permissions,
        },
      },
      { upsert: true }
    );
  }
  for (const p of ALL_PERMISSIONS) {
    const [mod, act] = p.split('.');
    await PermissionModel.updateOne(
      { code: p },
      {
        $setOnInsert: { _id: crypto.randomUUID(), code: p, module: mod, action: act, description: `${mod} ${act}` },
      },
      { upsert: true }
    );
  }
  rolesBootstrapped = true;
}

export async function bootstrapCompanyDefaults(companyId: string) {
  await CompanySettingsModel.updateOne(
    { companyId },
    {
      $setOnInsert: {
        _id: crypto.randomUUID(),
        companyId,
        currency: 'BDT',
        currencySymbol: '৳',
        timezone: 'Asia/Dhaka',
        financialYearStart: '07-01',
        defaultTaxRate: '15.0000',
        taxInclusive: false,
        defaultProfitMargin: '28.0000',
        defaultWastagePct: '5.0000',
        measurementMode: 'shorthand',
        billingRoundingIncrement: '0.0000',
      },
    },
    { upsert: true }
  );

  // Default Chart of Accounts (Double-Entry, 0 opening balances for new firms)
  const existingCoa = await ChartOfAccountModel.findOne({ companyId }).lean();
  if (!existingCoa) {
    await insertManyDocs(ChartOfAccountModel, [
      // Assets
      { companyId, code: '1010', name: 'Cash in Hand (Petty Cash)', accountType: 'Asset', subType: 'Cash', normalBalance: 'Debit', openingBalance: '0', currentBalance: '0' },
      { companyId, code: '1020', name: 'Corporate Bank A/C', accountType: 'Asset', subType: 'Bank', normalBalance: 'Debit', openingBalance: '0', currentBalance: '0' },
      { companyId, code: '1025', name: 'Project Escrow Bank A/C', accountType: 'Asset', subType: 'Bank', normalBalance: 'Debit', openingBalance: '0', currentBalance: '0' },
      { companyId, code: '1030', name: 'bKash Business Merchant', accountType: 'Asset', subType: 'Mobile Banking', normalBalance: 'Debit', openingBalance: '0', currentBalance: '0' },
      { companyId, code: '1035', name: 'Nagad Merchant Account', accountType: 'Asset', subType: 'Mobile Banking', normalBalance: 'Debit', openingBalance: '0', currentBalance: '0' },
      { companyId, code: '1100', name: 'Accounts Receivable (Clients)', accountType: 'Asset', subType: 'Receivable', normalBalance: 'Debit', openingBalance: '0', currentBalance: '0' },
      { companyId, code: '1200', name: 'Supplier Advances', accountType: 'Asset', subType: 'Advance', normalBalance: 'Debit', openingBalance: '0', currentBalance: '0' },
      // Liabilities
      { companyId, code: '2010', name: 'Accounts Payable (Suppliers)', accountType: 'Liability', subType: 'Payable', normalBalance: 'Credit', openingBalance: '0', currentBalance: '0' },
      { companyId, code: '2020', name: 'Contractor Dues Payable', accountType: 'Liability', subType: 'Payable', normalBalance: 'Credit', openingBalance: '0', currentBalance: '0' },
      { companyId, code: '2100', name: 'Client Advances (Unearned Revenue)', accountType: 'Liability', subType: 'Unearned', normalBalance: 'Credit', openingBalance: '0', currentBalance: '0' },
      { companyId, code: '2200', name: 'VAT & Tax Payable (NBR)', accountType: 'Liability', subType: 'Tax', normalBalance: 'Credit', openingBalance: '0', currentBalance: '0' },
      // Equity
      { companyId, code: '3010', name: 'Owner Paid-In Capital', accountType: 'Equity', subType: 'Capital', normalBalance: 'Credit', openingBalance: '0', currentBalance: '0' },
      { companyId, code: '3020', name: 'Retained Earnings', accountType: 'Equity', subType: 'Retained', normalBalance: 'Credit', openingBalance: '0', currentBalance: '0' },
      // Revenue
      { companyId, code: '4010', name: 'Interior Project Revenue', accountType: 'Revenue', subType: 'Operating', normalBalance: 'Credit', openingBalance: '0', currentBalance: '0' },
      { companyId, code: '4020', name: 'Design Consultancy Revenue', accountType: 'Revenue', subType: 'Operating', normalBalance: 'Credit', openingBalance: '0', currentBalance: '0' },
      { companyId, code: '4030', name: 'Variation Work Revenue', accountType: 'Revenue', subType: 'Operating', normalBalance: 'Credit', openingBalance: '0', currentBalance: '0' },
      // Cost of Sales
      { companyId, code: '5010', name: 'Project Materials Cost', accountType: 'Cost of Sales', subType: 'Direct', normalBalance: 'Debit', openingBalance: '0', currentBalance: '0' },
      { companyId, code: '5020', name: 'Direct Labour & Carpentry', accountType: 'Cost of Sales', subType: 'Direct', normalBalance: 'Debit', openingBalance: '0', currentBalance: '0' },
      { companyId, code: '5030', name: 'Subcontractor & MEP Costs', accountType: 'Cost of Sales', subType: 'Direct', normalBalance: 'Debit', openingBalance: '0', currentBalance: '0' },
      { companyId, code: '5040', name: 'Site Logistics & Installation', accountType: 'Cost of Sales', subType: 'Direct', normalBalance: 'Debit', openingBalance: '0', currentBalance: '0' },
      // Operating Expenses
      { companyId, code: '6010', name: 'Studio Rent & Utilities', accountType: 'Operating Expense', subType: 'Overhead', normalBalance: 'Debit', openingBalance: '0', currentBalance: '0' },
      { companyId, code: '6020', name: 'Staff Salaries & Allowances', accountType: 'Operating Expense', subType: 'Overhead', normalBalance: 'Debit', openingBalance: '0', currentBalance: '0' },
      { companyId, code: '6030', name: 'Marketing & Software Tools', accountType: 'Operating Expense', subType: 'Overhead', normalBalance: 'Debit', openingBalance: '0', currentBalance: '0' },
    ]);
  }

  // Default Bank / MFS Accounts (0 opening balances for new firms)
  const existingBanks = await BankAccountModel.findOne({ companyId }).lean();
  if (!existingBanks) {
    await insertManyDocs(BankAccountModel, [
      { companyId, accountName: 'Petty Cash Vault', accountType: 'Cash', bankName: 'Office Cash', accountCode: '1010', openingBalance: '0', currentBalance: '0' },
      { companyId, accountName: 'Primary Corporate Bank A/C', accountType: 'Bank', bankName: 'Bank Account', accountCode: '1020', openingBalance: '0', currentBalance: '0' },
      { companyId, accountName: 'bKash Business Wallet', accountType: 'bKash', bankName: 'bKash', accountCode: '1030', openingBalance: '0', currentBalance: '0' },
      { companyId, accountName: 'Nagad Merchant Wallet', accountType: 'Nagad', bankName: 'Nagad', accountCode: '1035', openingBalance: '0', currentBalance: '0' },
    ]);
  }

  // Expense Categories
  const existingExpCats = await ExpenseCategoryModel.findOne({ companyId }).lean();
  if (!existingExpCats) {
    await insertManyDocs(ExpenseCategoryModel, [
      { companyId, code: 'MAT', name: 'Material Purchase', accountCode: '5010', isDirectProjectCost: true },
      { companyId, code: 'LAB', name: 'Labour Payment', accountCode: '5020', isDirectProjectCost: true },
      { companyId, code: 'CRP', name: 'Carpenter Payment', accountCode: '5020', isDirectProjectCost: true },
      { companyId, code: 'ELC', name: 'Electrical Contractor', accountCode: '5030', isDirectProjectCost: true },
      { companyId, code: 'PLM', name: 'Plumbing Contractor', accountCode: '5030', isDirectProjectCost: true },
      { companyId, code: 'CVL', name: 'Civil Work', accountCode: '5030', isDirectProjectCost: true },
      { companyId, code: 'TRN', name: 'Transportation', accountCode: '5040', isDirectProjectCost: true },
      { companyId, code: 'INS', name: 'Installation', accountCode: '5040', isDirectProjectCost: true },
      { companyId, code: 'SUP', name: 'Site Supervision', accountCode: '5040', isDirectProjectCost: true },
      { companyId, code: 'OVH', name: 'Company Overheads', accountCode: '6010', isDirectProjectCost: false },
    ]);
  }

  // Interior Work Categories
  const existingWorkCats = await MaterialCategoryModel.findOne({ companyId }).lean();
  if (!existingWorkCats) {
    await insertManyDocs(MaterialCategoryModel, [
      { companyId, code: 'J-KUC', name: 'Kitchen Upper Cabinet', groupName: 'Furniture and Joinery', defaultCalcMethod: 'face_area', defaultUnit: 'SFT' },
      { companyId, code: 'J-KLC', name: 'Kitchen Lower Cabinet', groupName: 'Furniture and Joinery', defaultCalcMethod: 'face_area', defaultUnit: 'SFT' },
      { companyId, code: 'J-WRD', name: 'Wardrobe', groupName: 'Furniture and Joinery', defaultCalcMethod: 'face_area', defaultUnit: 'SFT' },
      { companyId, code: 'J-TVC', name: 'TV Cabinet', groupName: 'Furniture and Joinery', defaultCalcMethod: 'face_area', defaultUnit: 'SFT' },
      { companyId, code: 'J-DSP', name: 'Display & Crockery Cabinet', groupName: 'Furniture and Joinery', defaultCalcMethod: 'face_area', defaultUnit: 'SFT' },
      { companyId, code: 'J-SHU', name: 'Shoe Cabinet', groupName: 'Furniture and Joinery', defaultCalcMethod: 'face_area', defaultUnit: 'SFT' },
      { companyId, code: 'J-RCP', name: 'Reception Counter', groupName: 'Furniture and Joinery', defaultCalcMethod: 'running_feet', defaultUnit: 'RFT' },
      { companyId, code: 'J-WRK', name: 'Workstation & Office Desk', groupName: 'Furniture and Joinery', defaultCalcMethod: 'number', defaultUnit: 'Pcs' },
      { companyId, code: 'C-FLC', name: 'False Ceiling', groupName: 'Civil and Finishing Works', defaultCalcMethod: 'floor_area', defaultUnit: 'SFT' },
      { companyId, code: 'C-GYP', name: 'Gypsum Partition', groupName: 'Civil and Finishing Works', defaultCalcMethod: 'face_area', defaultUnit: 'SFT' },
      { companyId, code: 'C-WLP', name: 'Wall Paneling & Fluted Cladding', groupName: 'Civil and Finishing Works', defaultCalcMethod: 'face_area', defaultUnit: 'SFT' },
      { companyId, code: 'C-PNT', name: 'Painting & Texture Finish', groupName: 'Civil and Finishing Works', defaultCalcMethod: 'face_area', defaultUnit: 'SFT' },
      { companyId, code: 'C-SPC', name: 'SPC & Wooden Flooring', groupName: 'Civil and Finishing Works', defaultCalcMethod: 'floor_area', defaultUnit: 'SFT' },
      { companyId, code: 'C-TIL', name: 'Tiles, Marble & Granite', groupName: 'Civil and Finishing Works', defaultCalcMethod: 'floor_area', defaultUnit: 'SFT' },
      { companyId, code: 'C-GLS', name: 'Tempered Glass Partition', groupName: 'Civil and Finishing Works', defaultCalcMethod: 'face_area', defaultUnit: 'SFT' },
      { companyId, code: 'E-PNT', name: 'Electrical Points & Conduits', groupName: 'Electrical and Lighting', defaultCalcMethod: 'number', defaultUnit: 'Pcs' },
      { companyId, code: 'E-LED', name: 'LED Strip & Profile Lighting', groupName: 'Electrical and Lighting', defaultCalcMethod: 'running_feet', defaultUnit: 'RFT' },
      { companyId, code: 'E-SPT', name: 'Spotlights & Downlights', groupName: 'Electrical and Lighting', defaultCalcMethod: 'number', defaultUnit: 'Pcs' },
      { companyId, code: 'A-MEP', name: 'Plumbing, Sanitary & HVAC', groupName: 'Additional Works', defaultCalcMethod: 'lump_sum', defaultUnit: 'LS' },
      { companyId, code: 'A-TRN', name: 'Transportation & Site Cleaning', groupName: 'Additional Works', defaultCalcMethod: 'lump_sum', defaultUnit: 'LS' },
    ]);
  }

  // Default Open Fiscal Period
  const existingPeriod = await FiscalPeriodModel.findOne({ companyId }).lean();
  if (!existingPeriod) {
    await createDoc(FiscalPeriodModel, {
      companyId,
      name: 'FY 2026-2027 (BD)',
      startDate: '2026-07-01',
      endDate: '2027-06-30',
      isClosed: false,
    });
  }
}
