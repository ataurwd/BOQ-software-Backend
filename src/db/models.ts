import crypto from 'crypto';
import mongoose, { ClientSession, Model, Schema } from 'mongoose';

export type WithId<T = any> = 0 extends 1 & T ? any : Omit<T, '_id' | '__v'> & { id: string };

export function normalizeDoc<T extends Record<string, any> = any>(doc: T | null | undefined): WithId<T> | null {
  if (!doc) return null;
  const plain = typeof doc.toObject === 'function' ? doc.toObject() : doc;
  const { _id, __v, ...rest } = plain;
  return {
    id: String(_id ?? rest.id ?? ''),
    ...rest,
  } as WithId<T>;
}

export function normalizeDocs<T extends Record<string, any> = any>(docs: T[]): Array<WithId<T>> {
  return docs.map((d) => normalizeDoc(d)!);
}

export async function createDoc<T extends Record<string, any> = any>(
  model: Model<any>,
  data: Record<string, any>,
  session?: ClientSession
): Promise<WithId<T>> {
  const [created] = await model.create([data], session ? { session } : {});
  return created.toObject() as WithId<T>;
}

export async function insertManyDocs<T extends Record<string, any> = any>(
  model: Model<any>,
  docs: Array<Record<string, any>>,
  session?: ClientSession
): Promise<Array<WithId<T>>> {
  if (docs.length === 0) return [];
  const inserted = await model.insertMany(docs, session ? { session } : {});
  return inserted.map((d) => d.toObject() as WithId<T>);
}

function buildSchema<T extends Record<string, any>>(
  definition: Record<string, any>,
  collection: string
): Schema<T> {
  const schema = new Schema<T>(
    {
      _id: { type: String, default: () => crypto.randomUUID() },
      ...definition,
    },
    {
      collection,
      versionKey: false,
      id: false,
      toJSON: {
        transform: (_doc: any, ret: any) => {
          ret.id = String(ret._id);
          delete ret._id;
          return ret;
        },
      },
      toObject: {
        transform: (_doc: any, ret: any) => {
          ret.id = String(ret._id);
          delete ret._id;
          return ret;
        },
      },
    }
  );
  return schema;
}

// 1. Companies
const companySchema = buildSchema(
  {
    name: { type: String, required: true },
    code: { type: String, required: true, unique: true },
    tagline: { type: String, default: 'Measure Smart. Estimate Accurately. Manage Profitably.' },
    address: { type: String, default: '' },
    phone: { type: String, default: '' },
    email: { type: String, default: '' },
    website: { type: String, default: '' },
    binNumber: { type: String, default: '' },
    tinNumber: { type: String, default: '' },
    logoUrl: { type: String, default: '' },
    isDemo: { type: Boolean, default: false, required: true },
    createdAt: { type: Date, default: Date.now, required: true },
    updatedAt: { type: Date, default: Date.now, required: true },
  },
  'companies'
);

// 2. Company Settings
const companySettingsSchema = buildSchema(
  {
    companyId: { type: String, required: true, unique: true },
    currency: { type: String, default: 'BDT', required: true },
    currencySymbol: { type: String, default: '৳', required: true },
    timezone: { type: String, default: 'Asia/Dhaka', required: true },
    financialYearStart: { type: String, default: '07-01', required: true },
    defaultTaxRate: { type: String, default: '15.0000', required: true },
    taxInclusive: { type: Boolean, default: false, required: true },
    defaultProfitMargin: { type: String, default: '25.0000', required: true },
    defaultWastagePct: { type: String, default: '5.0000', required: true },
    measurementMode: { type: String, default: 'shorthand', required: true },
    billingRoundingIncrement: { type: String, default: '0.0000', required: true },
    quotationPrefix: { type: String, default: 'QTN', required: true },
    invoicePrefix: { type: String, default: 'INV', required: true },
    projectPrefix: { type: String, default: 'PRJ', required: true },
    voucherPrefix: { type: String, default: 'VCH', required: true },
    termsAndConditions: {
      type: String,
      default:
        '1. The schedule work will be completed within 20 to 25 days of receiving work order & 50% advance payment.\n2. The Price offered includes all materials & labors cost and the cost may vary due to change of market rate of materials and labor.\n3. Designs to be approved by the client before start of work & any modification will not be entertained after that or during construction work.\n4. Any modification on approved design & specification will be considered as additional work with extra cost & extra time.\n5. During working period the customer can not engage any other Interior Designer.\n6. The schedule of work will be completely managed & supervised by Studio Team.\n7. The final payable amount will be determined based on the actual interior constructed area.',
    },
    defaultIntro: {
      type: String,
      default:
        'Dear Sir,\nThis is for your kind information that the financial proposal for interior decoration works of your apartment is ready by present market materials rate.\n\nThis rate may be vary at the working time.',
    },
    defaultPayment: {
      type: String,
      default:
        'We will start the Design & 3D modelling after consultancy charge is paid as confirmation.\n\nAfter the approval of design the following payment method will be applicable :\n50% payment with the work order to start the work.\n45% as running bill after 40% of work completion.\n5% after completion the total work.',
    },
    warrantyText: { type: String, default: '12 months workmanship & hardware warranty from handover date.' },
    exclusionsText: {
      type: String,
      default: 'Loose appliances, third-party utility permits, and structural modifications not listed in BOQ.',
    },
    signatureTitle: { type: String, default: 'Authorized Signatory' },
    themePreference: { type: String, default: 'light', required: true },
    languagePreference: { type: String, default: 'en', required: true },
    updatedAt: { type: Date, default: Date.now, required: true },
  },
  'company_settings'
);

// 3. Users
const userSchema = buildSchema(
  {
    uid: { type: String, required: true, unique: true },
    email: { type: String, required: true, unique: true },
    username: { type: String, required: true },
    fullName: { type: String, required: true },
    phone: { type: String, default: '' },
    passwordHash: { type: String, default: '' },
    tokenVersion: { type: Number, default: 1, required: true },
    twoFactorEnabled: { type: Boolean, default: false, required: true },
    twoFactorCode: { type: String, default: '' }, // Legacy field; kept empty
    twoFactorSecretEnc: { type: String, default: '' },
    twoFactorPendingSecretEnc: { type: String, default: '' },
    twoFactorLastStep: { type: Number, default: 0, required: true },
    twoFactorRecoveryHashes: { type: [String], default: [] },
    emailVerified: { type: Boolean, default: true, required: true },
    resetToken: { type: String, default: '' }, // Legacy field; kept empty
    resetTokenHash: { type: String, default: '' },
    resetTokenExpiresAt: { type: Date, default: null },
    resetTokenAttempts: { type: Number, default: 0, required: true },
    failedLoginAttempts: { type: Number, default: 0, required: true },
    lockedUntil: { type: Date, default: null },
    isActive: { type: Boolean, default: true, required: true },
    lastLoginAt: { type: Date, default: null },
    createdAt: { type: Date, default: Date.now, required: true },
    updatedAt: { type: Date, default: Date.now, required: true },
  },
  'users'
);

// 4. Roles
const roleSchema = buildSchema(
  {
    code: { type: String, required: true, unique: true },
    name: { type: String, required: true },
    description: { type: String, default: '' },
    permissionsJson: { type: [String], default: [], required: true },
  },
  'roles'
);

// 5. Permissions
const permissionSchema = buildSchema(
  {
    code: { type: String, required: true, unique: true },
    module: { type: String, required: true },
    action: { type: String, required: true },
    description: { type: String, default: '' },
  },
  'permissions'
);

// 6. Company Memberships
const companyMembershipSchema = buildSchema(
  {
    companyId: { type: String, required: true },
    userId: { type: String, required: true },
    roleCode: { type: String, required: true },
    department: { type: String, default: 'Architecture & Estimation' },
    status: { type: String, default: 'active', required: true },
    tokenVersion: { type: Number, default: 1, required: true },
    invitedBy: { type: String, default: null },
    joinedAt: { type: Date, default: Date.now, required: true },
    createdAt: { type: Date, default: Date.now, required: true },
  },
  'company_memberships'
);
companyMembershipSchema.index({ companyId: 1, userId: 1 }, { unique: true });

// 7. Clients
const clientSchema = buildSchema(
  {
    companyId: { type: String, required: true, index: true },
    code: { type: String, required: true },
    name: { type: String, required: true },
    contactPerson: { type: String, default: '' },
    phone: { type: String, default: '' },
    email: { type: String, default: '' },
    address: { type: String, default: '' },
    city: { type: String, default: 'Dhaka' },
    clientType: { type: String, default: 'Residential', required: true },
    tinNumber: { type: String, default: '' },
    notes: { type: String, default: '' },
    createdAt: { type: Date, default: Date.now, required: true },
    updatedAt: { type: Date, default: Date.now, required: true },
  },
  'clients'
);

// 8. Projects
const projectSchema = buildSchema(
  {
    companyId: { type: String, required: true, index: true },
    clientId: { type: String, default: null },
    projectCode: { type: String, required: true },
    name: { type: String, required: true },
    address: { type: String, default: '' },
    projectType: { type: String, default: 'Apartment', required: true },
    totalAreaSft: { type: String, default: '0', required: true },
    assignedArchitectId: { type: String, default: null },
    assignedPmId: { type: String, default: null },
    estimatedBudget: { type: String, default: '0', required: true },
    approvedContractValue: { type: String, default: '0', required: true },
    startDate: { type: String, default: '' },
    expectedCompletionDate: { type: String, default: '' },
    actualCompletionDate: { type: String, default: '' },
    status: { type: String, default: 'BOQ Preparation', required: true },
    description: { type: String, default: '' },
    thumbnailUrl: { type: String, default: '' },
    version: { type: Number, default: 1, required: true },
    createdBy: { type: String, default: null },
    createdAt: { type: Date, default: Date.now, required: true },
    updatedAt: { type: Date, default: Date.now, required: true },
  },
  'projects'
);

// 9. Project Rooms
const projectRoomSchema = buildSchema(
  {
    companyId: { type: String, required: true, index: true },
    projectId: { type: String, required: true, index: true },
    name: { type: String, required: true },
    floorLevel: { type: String, default: 'Ground Floor' },
    areaSft: { type: String, default: '0' },
    notes: { type: String, default: '' },
    sortOrder: { type: Number, default: 0, required: true },
  },
  'project_rooms'
);

// 10. Project Documents
const projectDocumentSchema = buildSchema(
  {
    companyId: { type: String, required: true, index: true },
    projectId: { type: String, required: true, index: true },
    docType: { type: String, default: 'Floor Plan', required: true },
    title: { type: String, required: true },
    fileName: { type: String, required: true },
    fileUrl: { type: String, default: '' },
    notes: { type: String, default: '' },
    uploadedBy: { type: String, default: null },
    createdAt: { type: Date, default: Date.now, required: true },
  },
  'project_documents'
);

// 11. Project Assignments
const projectAssignmentSchema = buildSchema(
  {
    companyId: { type: String, required: true, index: true },
    projectId: { type: String, required: true },
    userId: { type: String, required: true },
    roleInProject: { type: String, default: 'Estimator', required: true },
    assignedAt: { type: Date, default: Date.now, required: true },
  },
  'project_assignments'
);

// 12. BOQ Headers
const boqHeaderSchema = buildSchema(
  {
    companyId: { type: String, required: true, index: true },
    projectId: { type: String, default: null },
    clientId: { type: String, default: null },
    boqCode: { type: String, required: true },
    boqDate: { type: String, default: '' },
    title: { type: String, required: true },
    subject: { type: String, default: 'Financial proposal of interior decoration works' },
    introText: { type: String, default: '' },
    clientName: { type: String, default: '' },
    clientPhone: { type: String, default: '' },
    clientEmail: { type: String, default: '' },
    clientAddress: { type: String, default: '' },
    projectLocation: { type: String, default: '' },
    currency: { type: String, default: 'BDT' },
    subtotal: { type: Number, default: 0 },
    discountType: { type: String, default: 'fixed' },
    discountValue: { type: Number, default: 0 },
    discountAmount: { type: Number, default: 0 },
    grandTotal: { type: Number, default: 0 },
    paymentTerms: { type: String, default: '' },
    termsNotes: { type: String, default: '' },
    activeVersionId: { type: String, default: null },
    status: { type: String, default: 'Draft', required: true },
    measurementMode: { type: String, default: 'shorthand', required: true },
    notes: { type: String, default: '' },
    createdBy: { type: String, default: null },
    createdAt: { type: Date, default: Date.now, required: true },
    updatedAt: { type: Date, default: Date.now, required: true },
  },
  'boq_headers'
);

// 13. BOQ Versions
const boqVersionSchema = buildSchema(
  {
    companyId: { type: String, required: true, index: true },
    boqHeaderId: { type: String, required: true, index: true },
    versionLabel: { type: String, default: 'Draft V1', required: true },
    versionNumber: { type: Number, default: 1, required: true },
    status: { type: String, default: 'Draft', required: true },
    isLocked: { type: Boolean, default: false, required: true },
    totalEstimatedCost: { type: String, default: '0', required: true },
    totalSellingAmount: { type: String, default: '0', required: true },
    totalProfit: { type: String, default: '0', required: true },
    version: { type: Number, default: 1, required: true },
    notes: { type: String, default: '' },
    createdBy: { type: String, default: null },
    approvedBy: { type: String, default: null },
    approvedAt: { type: Date, default: null },
    createdAt: { type: Date, default: Date.now, required: true },
  },
  'boq_versions'
);

// 14. BOQ Sections
const boqSectionSchema = buildSchema(
  {
    companyId: { type: String, required: true, index: true },
    boqVersionId: { type: String, required: true, index: true },
    name: { type: String, required: true },
    categoryCode: { type: String, default: 'JOINERY' },
    roomName: { type: String, default: 'General' },
    sortOrder: { type: Number, default: 0, required: true },
  },
  'boq_sections'
);

// 15. BOQ Items
const boqItemSchema = buildSchema(
  {
    companyId: { type: String, required: true, index: true },
    boqVersionId: { type: String, required: true, index: true },
    sectionId: { type: String, default: null },
    isSection: { type: Boolean, default: false, required: true },
    slNumber: { type: Number, default: 1, required: true },
    itemCode: { type: String, required: true },
    workCategory: { type: String, required: true },
    location: { type: String, default: 'General', required: true },
    description: { type: String, required: true },
    itemDescription: { type: String, default: '' },
    materialSpec: { type: String, default: '' },
    calcMethod: { type: String, default: 'face_area', required: true },
    lengthInput: { type: String, default: '0' },
    widthHeightInput: { type: String, default: '0' },
    depthInput: { type: String, default: '0' },
    quantity: { type: String, default: '1', required: true },
    unit: { type: String, default: 'SFT', required: true },
    calculatedQty: { type: String, default: '0', required: true },
    deductionQty: { type: String, default: '0', required: true },
    deductionScope: { type: String, default: 'total_line', required: true },
    netQty: { type: String, default: '0', required: true },
    wastagePct: { type: String, default: '0', required: true },
    costingMode: { type: String, default: 'detailed', required: true },
    allInclusiveRate: { type: String, default: '0', required: true },
    materialRate: { type: String, default: '0', required: true },
    labourRate: { type: String, default: '0', required: true },
    costRate: { type: String, default: '0', required: true },
    sellingRate: { type: String, default: '0', required: true },
    totalCost: { type: String, default: '0', required: true },
    totalAmount: { type: String, default: '0', required: true },
    profit: { type: String, default: '0', required: true },
    isManualOverride: { type: Boolean, default: false, required: true },
    overrideReason: { type: String, default: '' },
    customFormula: { type: String, default: '' },
    remarks: { type: String, default: '' },
    sortOrder: { type: Number, default: 0, required: true },
    createdAt: { type: Date, default: Date.now, required: true },
    updatedAt: { type: Date, default: Date.now, required: true },
  },
  'boq_items'
);

// 16. BOQ Measurements
const boqMeasurementSchema = buildSchema(
  {
    companyId: { type: String, required: true },
    boqItemId: { type: String, required: true, index: true },
    label: { type: String, required: true },
    inputMode: { type: String, default: 'shorthand', required: true },
    lengthRaw: { type: String, default: '0' },
    widthHeightRaw: { type: String, default: '0' },
    depthRaw: { type: String, default: '0' },
    lengthInches: { type: String, default: '0', required: true },
    widthHeightInches: { type: String, default: '0', required: true },
    depthInches: { type: String, default: '0', required: true },
    quantity: { type: String, default: '1', required: true },
    isDeduction: { type: Boolean, default: false, required: true },
    computedQty: { type: String, default: '0', required: true },
    notes: { type: String, default: '' },
  },
  'boq_measurements'
);

// 17. Material Categories
const materialCategorySchema = buildSchema(
  {
    companyId: { type: String, required: true, index: true },
    code: { type: String, required: true },
    name: { type: String, required: true },
    groupName: { type: String, default: 'Furniture and Joinery', required: true },
    defaultCalcMethod: { type: String, default: 'face_area', required: true },
    defaultUnit: { type: String, default: 'SFT', required: true },
    description: { type: String, default: '' },
  },
  'material_categories'
);

// 18. Suppliers
const supplierSchema = buildSchema(
  {
    companyId: { type: String, required: true, index: true },
    code: { type: String, required: true },
    name: { type: String, required: true },
    contactPerson: { type: String, default: '' },
    phone: { type: String, default: '' },
    email: { type: String, default: '' },
    address: { type: String, default: '' },
    category: { type: String, default: 'Board & Laminate' },
    paymentTerms: { type: String, default: '30 Days Credit' },
    openingBalance: { type: String, default: '0', required: true },
    createdAt: { type: Date, default: Date.now, required: true },
  },
  'suppliers'
);

// 19. Contractors
const contractorSchema = buildSchema(
  {
    companyId: { type: String, required: true, index: true },
    code: { type: String, required: true },
    name: { type: String, required: true },
    specialty: { type: String, default: 'Carpentry & Joinery', required: true },
    phone: { type: String, default: '' },
    email: { type: String, default: '' },
    address: { type: String, default: '' },
    dailyOrRateInfo: { type: String, default: '' },
    openingBalance: { type: String, default: '0', required: true },
    createdAt: { type: Date, default: Date.now, required: true },
  },
  'contractors'
);

// 20. Materials
const materialSchema = buildSchema(
  {
    companyId: { type: String, required: true, index: true },
    categoryId: { type: String, default: null },
    code: { type: String, required: true },
    name: { type: String, required: true },
    categoryName: { type: String, default: 'Plywood & Boards', required: true },
    brand: { type: String, default: '' },
    origin: { type: String, default: 'Bangladesh' },
    grade: { type: String, default: 'Commercial A' },
    thickness: { type: String, default: '18mm' },
    specification: { type: String, default: '' },
    unit: { type: String, default: 'SFT', required: true },
    photoUrl: { type: String, default: '' },
    createdAt: { type: Date, default: Date.now, required: true },
    updatedAt: { type: Date, default: Date.now, required: true },
  },
  'materials'
);

// 21. Material Rates
const materialRateSchema = buildSchema(
  {
    companyId: { type: String, required: true, index: true },
    materialId: { type: String, required: true, index: true },
    supplierId: { type: String, default: null },
    purchaseRate: { type: String, default: '0', required: true },
    labourRate: { type: String, default: '0', required: true },
    installationRate: { type: String, default: '0', required: true },
    transportCost: { type: String, default: '0', required: true },
    recommendedSellingRate: { type: String, default: '0', required: true },
    minSellingRate: { type: String, default: '0', required: true },
    markupPct: { type: String, default: '25', required: true },
    effectiveDate: { type: String, default: '' },
    isPreferred: { type: Boolean, default: true, required: true },
    updatedAt: { type: Date, default: Date.now, required: true },
  },
  'material_rates'
);

// 22. Rate History
const rateHistorySchema = buildSchema(
  {
    companyId: { type: String, required: true, index: true },
    materialId: { type: String, required: true, index: true },
    supplierId: { type: String, default: null },
    previousPurchaseRate: { type: String, default: '0', required: true },
    newPurchaseRate: { type: String, default: '0', required: true },
    previousSellingRate: { type: String, default: '0', required: true },
    newSellingRate: { type: String, default: '0', required: true },
    changedBy: { type: String, default: 'System' },
    reason: { type: String, default: 'Market rate update' },
    changedAt: { type: Date, default: Date.now, required: true },
  },
  'rate_history'
);

// 23. Quotations
const paymentScheduleStageSchema = new Schema(
  {
    stage: { type: String, required: true },
    percentage: { type: Number, required: true },
    amount: { type: Number, required: true },
  },
  { _id: false }
);

const quotationSchema = buildSchema(
  {
    companyId: { type: String, required: true, index: true },
    projectId: { type: String, required: true },
    clientId: { type: String, default: null },
    boqVersionId: { type: String, default: null },
    quotationNumber: { type: String, required: true },
    quotationType: { type: String, default: 'Detailed Item-Wise', required: true },
    quotationDate: { type: String, required: true },
    validUntil: { type: String, required: true },
    subtotal: { type: String, default: '0', required: true },
    discountAmount: { type: String, default: '0', required: true },
    designFee: { type: String, default: '0', required: true },
    transportFee: { type: String, default: '0', required: true },
    installationFee: { type: String, default: '0', required: true },
    taxRate: { type: String, default: '15', required: true },
    taxInclusive: { type: Boolean, default: false, required: true },
    taxAmount: { type: String, default: '0', required: true },
    grandTotal: { type: String, default: '0', required: true },
    amountInWordsEn: { type: String, default: '' },
    amountInWordsBn: { type: String, default: '' },
    exposeInternalCost: { type: Boolean, default: false, required: true },
    paymentScheduleJson: { type: [paymentScheduleStageSchema], default: [], required: true },
    terms: { type: String, default: '' },
    warranty: { type: String, default: '' },
    exclusions: { type: String, default: '' },
    status: { type: String, default: 'Draft', required: true },
    version: { type: Number, default: 1, required: true },
    createdBy: { type: String, default: null },
    createdAt: { type: Date, default: Date.now, required: true },
    updatedAt: { type: Date, default: Date.now, required: true },
  },
  'quotations'
);

// 24. Quotation Items
const quotationItemSchema = buildSchema(
  {
    companyId: { type: String, required: true, index: true },
    quotationId: { type: String, required: true, index: true },
    slNumber: { type: Number, default: 1, required: true },
    itemCode: { type: String, default: '' },
    workCategory: { type: String, default: '' },
    location: { type: String, default: '' },
    description: { type: String, required: true },
    unit: { type: String, default: 'SFT', required: true },
    quantity: { type: String, default: '1', required: true },
    unitRate: { type: String, default: '0', required: true },
    amount: { type: String, default: '0', required: true },
    internalCost: { type: String, default: '0', required: true },
    sortOrder: { type: Number, default: 0, required: true },
  },
  'quotation_items'
);

// 25. Quotation Versions
const quotationVersionSchema = buildSchema(
  {
    companyId: { type: String, required: true },
    quotationId: { type: String, required: true, index: true },
    versionLabel: { type: String, required: true },
    snapshotJson: { type: Schema.Types.Mixed, default: {}, required: true },
    grandTotal: { type: String, default: '0', required: true },
    createdBy: { type: String, default: null },
    createdAt: { type: Date, default: Date.now, required: true },
  },
  'quotation_versions'
);

// 26. Purchase Orders
const purchaseOrderSchema = buildSchema(
  {
    companyId: { type: String, required: true, index: true },
    projectId: { type: String, required: true },
    supplierId: { type: String, default: null },
    poNumber: { type: String, required: true },
    poDate: { type: String, required: true },
    expectedDate: { type: String, default: '' },
    status: { type: String, default: 'Issued', required: true },
    totalAmount: { type: String, default: '0', required: true },
    notes: { type: String, default: '' },
    createdBy: { type: String, default: null },
    createdAt: { type: Date, default: Date.now, required: true },
  },
  'purchase_orders'
);

// 27. Purchase Order Items
const purchaseOrderItemSchema = buildSchema(
  {
    companyId: { type: String, required: true },
    purchaseOrderId: { type: String, required: true, index: true },
    materialId: { type: String, default: null },
    description: { type: String, required: true },
    unit: { type: String, default: 'Pcs', required: true },
    quantity: { type: String, default: '1', required: true },
    unitRate: { type: String, default: '0', required: true },
    totalAmount: { type: String, default: '0', required: true },
  },
  'purchase_order_items'
);

// 28. Variation Orders
const variationOrderSchema = buildSchema(
  {
    companyId: { type: String, required: true, index: true },
    projectId: { type: String, required: true, index: true },
    boqHeaderId: { type: String, default: null },
    voNumber: { type: String, required: true },
    title: { type: String, required: true },
    description: { type: String, default: '' },
    variationType: { type: String, default: 'Addition', required: true },
    additionalCost: { type: String, default: '0', required: true },
    additionalSelling: { type: String, default: '0', required: true },
    status: { type: String, default: 'Pending Approval', required: true },
    approvedBy: { type: String, default: null },
    approvedAt: { type: Date, default: null },
    createdBy: { type: String, default: null },
    createdAt: { type: Date, default: Date.now, required: true },
  },
  'variation_orders'
);

// 29. Expense Categories
const expenseCategorySchema = buildSchema(
  {
    companyId: { type: String, required: true, index: true },
    code: { type: String, required: true },
    name: { type: String, required: true },
    accountCode: { type: String, default: '5010', required: true },
    isDirectProjectCost: { type: Boolean, default: true, required: true },
  },
  'expense_categories'
);

// 30. Expenses
const expenseSchema = buildSchema(
  {
    companyId: { type: String, required: true, index: true },
    projectId: { type: String, default: null },
    boqItemId: { type: String, default: null },
    categoryId: { type: String, default: null },
    categoryName: { type: String, default: 'Material Purchase', required: true },
    supplierId: { type: String, default: null },
    contractorId: { type: String, default: null },
    expenseCode: { type: String, required: true },
    voucherNumber: { type: String, default: '' },
    invoiceNumber: { type: String, default: '' },
    expenseDate: { type: String, required: true },
    description: { type: String, required: true },
    amount: { type: String, default: '0', required: true },
    vatAmount: { type: String, default: '0', required: true },
    totalAmount: { type: String, default: '0', required: true },
    paidAmount: { type: String, default: '0', required: true },
    paymentMethod: { type: String, default: 'Bank Transfer', required: true },
    paymentStatus: { type: String, default: 'Unpaid', required: true },
    approvalStatus: { type: String, default: 'Draft', required: true },
    postingStatus: { type: String, default: 'Unposted', required: true },
    isCreditPurchase: { type: Boolean, default: false, required: true },
    receiptUrl: { type: String, default: '' },
    remarks: { type: String, default: '' },
    enteredBy: { type: String, default: null },
    approvedBy: { type: String, default: null },
    postedAt: { type: Date, default: null },
    createdAt: { type: Date, default: Date.now, required: true },
    updatedAt: { type: Date, default: Date.now, required: true },
  },
  'expenses'
);

// 31. Expense Approvals
const expenseApprovalSchema = buildSchema(
  {
    companyId: { type: String, required: true },
    expenseId: { type: String, required: true, index: true },
    action: { type: String, required: true },
    actorId: { type: String, default: null },
    actorName: { type: String, default: 'System' },
    comments: { type: String, default: '' },
    createdAt: { type: Date, default: Date.now, required: true },
  },
  'expense_approvals'
);

// 32. Invoices
const invoiceSchema = buildSchema(
  {
    companyId: { type: String, required: true, index: true },
    projectId: { type: String, required: true },
    clientId: { type: String, default: null },
    invoiceNumber: { type: String, required: true },
    invoiceType: { type: String, default: 'Progress Payment', required: true },
    invoiceDate: { type: String, required: true },
    dueDate: { type: String, required: true },
    subtotal: { type: String, default: '0', required: true },
    taxAmount: { type: String, default: '0', required: true },
    retentionAmount: { type: String, default: '0', required: true },
    totalAmount: { type: String, default: '0', required: true },
    paidAmount: { type: String, default: '0', required: true },
    status: { type: String, default: 'Issued', required: true },
    notes: { type: String, default: '' },
    createdBy: { type: String, default: null },
    createdAt: { type: Date, default: Date.now, required: true },
  },
  'invoices'
);

// 33. Invoice Items
const invoiceItemSchema = buildSchema(
  {
    companyId: { type: String, required: true },
    invoiceId: { type: String, required: true, index: true },
    description: { type: String, required: true },
    quantity: { type: String, default: '1', required: true },
    unitRate: { type: String, default: '0', required: true },
    amount: { type: String, default: '0', required: true },
  },
  'invoice_items'
);

// 34. Chart of Accounts
const chartOfAccountSchema = buildSchema(
  {
    companyId: { type: String, required: true },
    code: { type: String, required: true },
    name: { type: String, required: true },
    accountType: { type: String, required: true },
    subType: { type: String, default: 'Current' },
    normalBalance: { type: String, default: 'Debit', required: true },
    parentCode: { type: String, default: '' },
    isSystem: { type: Boolean, default: true, required: true },
    openingBalance: { type: String, default: '0', required: true },
    currentBalance: { type: String, default: '0', required: true },
    isActive: { type: Boolean, default: true, required: true },
  },
  'chart_of_accounts'
);
chartOfAccountSchema.index({ companyId: 1, code: 1 }, { unique: true });

// 35. Bank Accounts
const bankAccountSchema = buildSchema(
  {
    companyId: { type: String, required: true, index: true },
    accountName: { type: String, required: true },
    accountType: { type: String, default: 'Bank', required: true },
    bankName: { type: String, default: '' },
    branchName: { type: String, default: '' },
    accountNumber: { type: String, default: '' },
    mobileNumber: { type: String, default: '' },
    accountCode: { type: String, default: '1020', required: true },
    openingBalance: { type: String, default: '0', required: true },
    currentBalance: { type: String, default: '0', required: true },
    isActive: { type: Boolean, default: true, required: true },
  },
  'bank_accounts'
);

// 36. Payments
const paymentSchema = buildSchema(
  {
    companyId: { type: String, required: true, index: true },
    projectId: { type: String, default: null },
    clientId: { type: String, default: null },
    supplierId: { type: String, default: null },
    contractorId: { type: String, default: null },
    paymentDirection: { type: String, default: 'Inbound', required: true },
    paymentNumber: { type: String, required: true },
    paymentType: { type: String, default: 'Progress Payment', required: true },
    paymentDate: { type: String, required: true },
    amount: { type: String, default: '0', required: true },
    paymentMethod: { type: String, default: 'Bank Transfer', required: true },
    referenceNumber: { type: String, default: '' },
    bankAccountId: { type: String, default: null },
    notes: { type: String, default: '' },
    isAdvance: { type: Boolean, default: false, required: true },
    createdBy: { type: String, default: null },
    createdAt: { type: Date, default: Date.now, required: true },
  },
  'payments'
);

// 37. Payment Allocations
const paymentAllocationSchema = buildSchema(
  {
    companyId: { type: String, required: true, index: true },
    paymentId: { type: String, required: true, index: true },
    invoiceId: { type: String, default: null },
    expenseId: { type: String, default: null },
    allocatedAmount: { type: String, default: '0', required: true },
    createdAt: { type: Date, default: Date.now, required: true },
  },
  'payment_allocations'
);

// 38. Credit Notes
const creditNoteSchema = buildSchema(
  {
    companyId: { type: String, required: true, index: true },
    projectId: { type: String, default: null },
    clientId: { type: String, default: null },
    invoiceId: { type: String, default: null },
    creditNoteNumber: { type: String, required: true },
    creditDate: { type: String, required: true },
    amount: { type: String, default: '0', required: true },
    reason: { type: String, default: '' },
    status: { type: String, default: 'Applied', required: true },
    createdBy: { type: String, default: null },
    createdAt: { type: Date, default: Date.now, required: true },
  },
  'credit_notes'
);

// 39. Fiscal Periods
const fiscalPeriodSchema = buildSchema(
  {
    companyId: { type: String, required: true, index: true },
    name: { type: String, required: true },
    startDate: { type: String, required: true },
    endDate: { type: String, required: true },
    isClosed: { type: Boolean, default: false, required: true },
    closedBy: { type: String, default: null },
    closedAt: { type: Date, default: null },
  },
  'fiscal_periods'
);

// 40. Journal Entries
const journalEntrySchema = buildSchema(
  {
    companyId: { type: String, required: true, index: true },
    projectId: { type: String, default: null },
    voucherNumber: { type: String, required: true },
    voucherType: { type: String, default: 'Journal', required: true },
    entryDate: { type: String, required: true },
    description: { type: String, required: true },
    referenceType: { type: String, default: 'Manual' },
    referenceId: { type: String, default: null },
    totalDebit: { type: String, default: '0', required: true },
    totalCredit: { type: String, default: '0', required: true },
    status: { type: String, default: 'Posted', required: true },
    isReversal: { type: Boolean, default: false, required: true },
    reversedEntryId: { type: String, default: null },
    postedBy: { type: String, default: null },
    createdAt: { type: Date, default: Date.now, required: true },
  },
  'journal_entries'
);

// 41. Journal Entry Lines
const journalEntryLineSchema = buildSchema(
  {
    companyId: { type: String, required: true, index: true },
    journalEntryId: { type: String, required: true, index: true },
    accountId: { type: String, required: true },
    projectId: { type: String, default: null },
    partyType: { type: String, default: '' },
    partyId: { type: String, default: null },
    description: { type: String, default: '' },
    debit: { type: String, default: '0', required: true },
    credit: { type: String, default: '0', required: true },
  },
  'journal_entry_lines'
);

// 42. Bank Reconciliations
const bankReconciliationSchema = buildSchema(
  {
    companyId: { type: String, required: true, index: true },
    bankAccountId: { type: String, required: true },
    statementDate: { type: String, required: true },
    statementBalance: { type: String, default: '0', required: true },
    bookBalance: { type: String, default: '0', required: true },
    difference: { type: String, default: '0', required: true },
    status: { type: String, default: 'Reconciled', required: true },
    notes: { type: String, default: '' },
    reconciledBy: { type: String, default: null },
    createdAt: { type: Date, default: Date.now, required: true },
  },
  'bank_reconciliations'
);

// 43. Overhead Allocations
const overheadAllocationSchema = buildSchema(
  {
    companyId: { type: String, required: true, index: true },
    projectId: { type: String, required: true },
    periodLabel: { type: String, required: true },
    allocationBasis: { type: String, default: 'Contract Value %', required: true },
    amount: { type: String, default: '0', required: true },
    notes: { type: String, default: '' },
    createdBy: { type: String, default: null },
    createdAt: { type: Date, default: Date.now, required: true },
  },
  'overhead_allocations'
);

// 44. Reports
const reportSchema = buildSchema(
  {
    companyId: { type: String, required: true, index: true },
    reportCode: { type: String, required: true },
    reportType: { type: String, required: true },
    title: { type: String, required: true },
    parametersJson: { type: Schema.Types.Mixed, default: {}, required: true },
    generatedBy: { type: String, default: null },
    createdAt: { type: Date, default: Date.now, required: true },
  },
  'reports'
);

// 45. Attachments
const attachmentSchema = buildSchema(
  {
    companyId: { type: String, required: true, index: true },
    entityType: { type: String, required: true },
    entityId: { type: String, required: true },
    fileName: { type: String, required: true },
    mimeType: { type: String, default: 'application/octet-stream' },
    fileUrl: { type: String, default: '' },
    sizeBytes: { type: Number, default: 0, required: true },
    uploadedBy: { type: String, default: null },
    createdAt: { type: Date, default: Date.now, required: true },
  },
  'attachments'
);

// 46. Notifications
const notificationSchema = buildSchema(
  {
    companyId: { type: String, required: true, index: true },
    userId: { type: String, default: null },
    projectId: { type: String, default: null, index: true },
    title: { type: String, required: true },
    message: { type: String, required: true },
    category: { type: String, default: 'Financial', required: true },
    isRead: { type: Boolean, default: false, required: true },
    linkUrl: { type: String, default: '' },
    createdAt: { type: Date, default: Date.now, required: true },
  },
  'notifications'
);

// 47. Audit Logs
const auditLogSchema = buildSchema(
  {
    companyId: { type: String, required: true, index: true },
    userId: { type: String, default: null },
    userEmail: { type: String, default: '' },
    action: { type: String, required: true },
    entityType: { type: String, required: true },
    entityId: { type: String, required: true },
    oldValueJson: { type: Schema.Types.Mixed, default: {} },
    newValueJson: { type: Schema.Types.Mixed, default: {} },
    ipAddress: { type: String, default: '' },
    createdAt: { type: Date, default: Date.now, required: true },
  },
  'audit_logs'
);

// 48. Activity History
const activityHistorySchema = buildSchema(
  {
    companyId: { type: String, required: true, index: true },
    projectId: { type: String, default: null },
    userId: { type: String, default: null },
    userName: { type: String, default: 'System', required: true },
    actionType: { type: String, required: true },
    title: { type: String, required: true },
    details: { type: String, default: '' },
    createdAt: { type: Date, default: Date.now, required: true },
  },
  'activity_history'
);

// 49. BOQ Deductions
const boqDeductionSchema = buildSchema(
  {
    companyId: { type: String, required: true },
    boqItemId: { type: String, required: true, index: true },
    label: { type: String, required: true },
    deductionScope: { type: String, default: 'total_line', required: true },
    lengthInput: { type: String, default: '0' },
    widthHeightInput: { type: String, default: '0' },
    quantity: { type: String, default: '1', required: true },
    deductedQty: { type: String, default: '0', required: true },
    notes: { type: String, default: '' },
    createdAt: { type: Date, default: Date.now, required: true },
  },
  'boq_deductions'
);

// 50. BOQ Templates
const boqTemplateSchema = buildSchema(
  {
    companyId: { type: String, required: true, index: true },
    code: { type: String, required: true },
    name: { type: String, required: true },
    projectType: { type: String, default: 'Apartment', required: true },
    description: { type: String, default: '' },
    isActive: { type: Boolean, default: true, required: true },
    createdBy: { type: String, default: null },
    createdAt: { type: Date, default: Date.now, required: true },
  },
  'boq_templates'
);

// 51. BOQ Template Items
const boqTemplateItemSchema = buildSchema(
  {
    companyId: { type: String, required: true, index: true },
    templateId: { type: String, required: true, index: true },
    slNumber: { type: Number, default: 1, required: true },
    itemCode: { type: String, required: true },
    workCategory: { type: String, required: true },
    location: { type: String, default: 'General', required: true },
    description: { type: String, required: true },
    calcMethod: { type: String, default: 'face_area', required: true },
    unit: { type: String, default: 'SFT', required: true },
    wastagePct: { type: String, default: '5', required: true },
    costingMode: { type: String, default: 'detailed', required: true },
    allInclusiveRate: { type: String, default: '0', required: true },
    materialRate: { type: String, default: '0', required: true },
    labourRate: { type: String, default: '0', required: true },
    sellingRate: { type: String, default: '0', required: true },
    sortOrder: { type: Number, default: 0, required: true },
  },
  'boq_template_items'
);

// 52. Material Recipes
const materialRecipeSchema = buildSchema(
  {
    companyId: { type: String, required: true, index: true },
    code: { type: String, required: true },
    workCategory: { type: String, required: true },
    name: { type: String, required: true },
    outputUnit: { type: String, default: 'SFT', required: true },
    description: { type: String, default: '' },
    createdAt: { type: Date, default: Date.now, required: true },
  },
  'material_recipes'
);

// 53. Material Recipe Items
const materialRecipeItemSchema = buildSchema(
  {
    companyId: { type: String, required: true, index: true },
    recipeId: { type: String, required: true, index: true },
    materialId: { type: String, default: null },
    materialName: { type: String, required: true },
    unit: { type: String, default: 'Pcs', required: true },
    qtyPerOutputUnit: { type: String, default: '1', required: true },
    wastagePct: { type: String, default: '5', required: true },
  },
  'material_recipe_items'
);

// 54. Recent Items
const recentItemSchema = buildSchema(
  {
    companyId: { type: String, required: true },
    userId: { type: String, required: true },
    entityType: { type: String, required: true },
    entityId: { type: String, required: true },
    title: { type: String, required: true },
    subtitle: { type: String, default: '' },
    route: { type: String, required: true },
    accessedAt: { type: Date, default: Date.now, required: true },
  },
  'recent_items'
);
recentItemSchema.index({ companyId: 1, userId: 1, entityType: 1, entityId: 1 }, { unique: true });

// 55. Idempotency Keys
const idempotencyKeySchema = buildSchema(
  {
    companyId: { type: String, required: true },
    idempotencyKey: { type: String, required: true },
    endpoint: { type: String, required: true },
    status: { type: String, enum: ['pending', 'completed'], default: 'completed', required: true },
    responseStatus: { type: Number, default: 200, required: true },
    responseBodyJson: { type: Schema.Types.Mixed, default: {}, required: true },
    createdAt: { type: Date, default: Date.now, required: true },
  },
  'idempotency_keys'
);
idempotencyKeySchema.index({ companyId: 1, endpoint: 1, idempotencyKey: 1 }, { unique: true });
idempotencyKeySchema.index({ createdAt: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 7 });

// 56. System Defaults (Database-stored templates for new companies & lookups)
const systemDefaultSchema = buildSchema(
  {
    key: { type: String, required: true, unique: true },
    data: { type: Schema.Types.Mixed, required: true },
    updatedAt: { type: Date, default: Date.now, required: true },
  },
  'system_defaults'
);

// 57. Revocable Sessions (Refresh tokens + session revocation)
const sessionSchema = buildSchema(
  {
    userId: { type: String, required: true, index: true },
    companyId: { type: String, required: true, index: true },
    refreshTokenHash: { type: String, required: true, unique: true },
    rememberMe: { type: Boolean, default: true, required: true },
    ipAddress: { type: String, default: '' },
    userAgent: { type: String, default: '' },
    revokedAt: { type: Date, default: null },
    expiresAt: { type: Date, required: true },
    createdAt: { type: Date, default: Date.now, required: true },
  },
  'sessions'
);
sessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

// 58. Distributed Rate Limits (MongoDB-backed with TTL for serverless isolates)
const rateLimitSchema = new Schema(
  {
    _id: { type: String, required: true },
    count: { type: Number, default: 0, required: true },
    expiresAt: { type: Date, required: true },
  },
  { collection: 'rate_limits', versionKey: false }
);
rateLimitSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

// 59. Atomic Sequential Counters (prevents code reuse after deletes & concurrent collisions)
const counterSchema = new Schema(
  {
    _id: { type: String, required: true },
    seq: { type: Number, default: 0, required: true },
  },
  { collection: 'counters', versionKey: false }
);

// 60. Company Invitations (consent-based invite tokens; prevents cross-tenant PII leakage)
const companyInviteSchema = buildSchema(
  {
    companyId: { type: String, required: true, index: true },
    email: { type: String, required: true, index: true },
    fullName: { type: String, default: '' },
    roleCode: { type: String, required: true },
    department: { type: String, default: 'General' },
    invitedBy: { type: String, required: true },
    tokenHash: { type: String, required: true, unique: true },
    status: { type: String, enum: ['pending', 'accepted', 'revoked'], default: 'pending', required: true },
    expiresAt: { type: Date, required: true },
    createdAt: { type: Date, default: Date.now, required: true },
  },
  'company_invites'
);
companyInviteSchema.index({ companyId: 1, email: 1, status: 1 });
companyInviteSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 30 });

// Compound indexes for fast tenant-scoped queries & sort elimination on MongoDB Atlas
projectSchema.index({ companyId: 1, createdAt: -1 });
boqHeaderSchema.index({ companyId: 1, updatedAt: -1 });
boqItemSchema.index({ companyId: 1, boqVersionId: 1, sortOrder: 1, slNumber: 1 });
quotationSchema.index({ companyId: 1, createdAt: -1 });
quotationItemSchema.index({ companyId: 1, quotationId: 1, sortOrder: 1 });
expenseSchema.index({ companyId: 1, expenseDate: -1, createdAt: -1 });
invoiceSchema.index({ companyId: 1, invoiceDate: -1 });
paymentSchema.index({ companyId: 1, paymentDate: -1 });
journalEntrySchema.index({ companyId: 1, entryDate: -1, createdAt: -1 });
journalEntryLineSchema.index({ companyId: 1, journalEntryId: 1 });
activityHistorySchema.index({ companyId: 1, createdAt: -1 });
auditLogSchema.index({ companyId: 1, createdAt: -1 });
notificationSchema.index({ companyId: 1, createdAt: -1 });

function getModel(name: string, schema: Schema<any>): Model<any> {
  return (mongoose.models[name] as Model<any>) || mongoose.model<any>(name, schema);
}

export const SystemDefaultModel = getModel('SystemDefault', systemDefaultSchema);
export const CompanyModel = getModel('Company', companySchema);
export const CompanySettingsModel = getModel('CompanySettings', companySettingsSchema);
export const UserModel = getModel('User', userSchema);
export const RoleModel = getModel('Role', roleSchema);
export const PermissionModel = getModel('Permission', permissionSchema);
export const CompanyMembershipModel = getModel('CompanyMembership', companyMembershipSchema);
export const ClientModel = getModel('Client', clientSchema);
export const ProjectModel = getModel('Project', projectSchema);
export const ProjectRoomModel = getModel('ProjectRoom', projectRoomSchema);
export const ProjectDocumentModel = getModel('ProjectDocument', projectDocumentSchema);
export const ProjectAssignmentModel = getModel('ProjectAssignment', projectAssignmentSchema);
export const BoqHeaderModel = getModel('BoqHeader', boqHeaderSchema);
export const BoqVersionModel = getModel('BoqVersion', boqVersionSchema);
export const BoqSectionModel = getModel('BoqSection', boqSectionSchema);
export const BoqItemModel = getModel('BoqItem', boqItemSchema);
export const BoqMeasurementModel = getModel('BoqMeasurement', boqMeasurementSchema);
export const MaterialCategoryModel = getModel('MaterialCategory', materialCategorySchema);
export const SupplierModel = getModel('Supplier', supplierSchema);
export const ContractorModel = getModel('Contractor', contractorSchema);
export const MaterialModel = getModel('Material', materialSchema);
export const MaterialRateModel = getModel('MaterialRate', materialRateSchema);
export const RateHistoryModel = getModel('RateHistory', rateHistorySchema);
export const QuotationModel = getModel('Quotation', quotationSchema);
export const QuotationItemModel = getModel('QuotationItem', quotationItemSchema);
export const QuotationVersionModel = getModel('QuotationVersion', quotationVersionSchema);
export const PurchaseOrderModel = getModel('PurchaseOrder', purchaseOrderSchema);
export const PurchaseOrderItemModel = getModel('PurchaseOrderItem', purchaseOrderItemSchema);
export const VariationOrderModel = getModel('VariationOrder', variationOrderSchema);
export const ExpenseCategoryModel = getModel('ExpenseCategory', expenseCategorySchema);
export const ExpenseModel = getModel('Expense', expenseSchema);
export const ExpenseApprovalModel = getModel('ExpenseApproval', expenseApprovalSchema);
export const InvoiceModel = getModel('Invoice', invoiceSchema);
export const InvoiceItemModel = getModel('InvoiceItem', invoiceItemSchema);
export const ChartOfAccountModel = getModel('ChartOfAccount', chartOfAccountSchema);
export const BankAccountModel = getModel('BankAccount', bankAccountSchema);
export const PaymentModel = getModel('Payment', paymentSchema);
export const PaymentAllocationModel = getModel('PaymentAllocation', paymentAllocationSchema);
export const CreditNoteModel = getModel('CreditNote', creditNoteSchema);
export const FiscalPeriodModel = getModel('FiscalPeriod', fiscalPeriodSchema);
export const JournalEntryModel = getModel('JournalEntry', journalEntrySchema);
export const JournalEntryLineModel = getModel('JournalEntryLine', journalEntryLineSchema);
export const BankReconciliationModel = getModel('BankReconciliation', bankReconciliationSchema);
export const OverheadAllocationModel = getModel('OverheadAllocation', overheadAllocationSchema);
export const ReportModel = getModel('Report', reportSchema);
export const AttachmentModel = getModel('Attachment', attachmentSchema);
export const NotificationModel = getModel('Notification', notificationSchema);
export const AuditLogModel = getModel('AuditLog', auditLogSchema);
export const ActivityHistoryModel = getModel('ActivityHistory', activityHistorySchema);
export const BoqDeductionModel = getModel('BoqDeduction', boqDeductionSchema);
export const BoqTemplateModel = getModel('BoqTemplate', boqTemplateSchema);
export const BoqTemplateItemModel = getModel('BoqTemplateItem', boqTemplateItemSchema);
export const MaterialRecipeModel = getModel('MaterialRecipe', materialRecipeSchema);
export const MaterialRecipeItemModel = getModel('MaterialRecipeItem', materialRecipeItemSchema);
export const RecentItemModel = getModel('RecentItem', recentItemSchema);
export const IdempotencyKeyModel = getModel('IdempotencyKey', idempotencyKeySchema);
export const SessionModel = getModel('Session', sessionSchema);
export const RateLimitModel = getModel('RateLimit', rateLimitSchema);
export const CounterModel = getModel('Counter', counterSchema);
export const CompanyInviteModel = getModel('CompanyInvite', companyInviteSchema);

/** Generates an atomic monotonic sequence number per company/prefix/year (never reuses deleted numbers). */
export async function nextSequenceNumber(
  companyId: string,
  prefix: string,
  year = new Date().getFullYear(),
  seedFloor = 0,
  session?: ClientSession
): Promise<number> {
  const key = `${companyId}:${prefix}:${year}`;
  if (seedFloor > 0) {
    await CounterModel.updateOne(
      { _id: key },
      { $max: { seq: seedFloor } },
      { upsert: true, ...(session ? { session } : {}) }
    );
  }
  const updated = await CounterModel.findOneAndUpdate(
    { _id: key },
    { $inc: { seq: 1 } },
    { upsert: true, new: true, ...(session ? { session } : {}) }
  ).lean() as { seq?: number } | null;
  return Number(updated?.seq || 1);
}
