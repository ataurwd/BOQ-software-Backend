import { Router } from 'express';
import {
  ProjectModel,
  ProjectRoomModel,
  BoqHeaderModel,
  BoqVersionModel,
  BoqSectionModel,
  BoqItemModel,
  BoqTemplateModel,
  BoqTemplateItemModel,
  MaterialRecipeModel,
  MaterialRecipeItemModel,
  CompanySettingsModel,
  ActivityHistoryModel,
  AuditLogModel,
  createDoc,
  insertManyDocs,
  normalizeDoc,
  normalizeDocs,
} from '../../db/models.ts';
import { runInTransaction, sessionOpt } from '../../db/connection.ts';
import { AuthRequest, requireAuth, requirePermission } from '../../middleware/auth.ts';
import { asyncHandler, HttpError } from '../../middleware/errorHandler.ts';
import {
  calculateBoqRow,
  CalcMethod,
  MeasurementMode,
  CostingMode,
  DeductionScope,
  serializeMeasurementResult,
} from '../../utils/measurement.ts';

export const boqRouter = Router();
boqRouter.use(requireAuth);

// List all BOQs
boqRouter.get(
  '/boqs',
  requirePermission('boq.view'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const [headerDocs, projDocs, verDocs] = await Promise.all([
      BoqHeaderModel.find({ companyId: u.companyId }).sort({ updatedAt: -1 }).lean(),
      ProjectModel.find({ companyId: u.companyId }).select('name projectCode').lean(),
      BoqVersionModel.find({ companyId: u.companyId }).lean(),
    ]);

    const projMap = new Map(normalizeDocs<any>(projDocs).map((p) => [p.id, p]));
    const versions = normalizeDocs<any>(verDocs);

    const enriched = normalizeDocs<any>(headerDocs)
      .map((h) => {
        const proj = projMap.get(h.projectId);
        if (!proj) return null;
        const myVersions = versions
          .filter((v) => v.boqHeaderId === h.id)
          .sort((a, b) => b.versionNumber - a.versionNumber);
        const activeVer = myVersions.find((v) => v.id === h.activeVersionId) || myVersions[0];
        return {
          id: h.id,
          projectId: h.projectId,
          projectName: proj.name,
          projectCode: proj.projectCode,
          boqCode: h.boqCode,
          title: h.title,
          activeVersionId: h.activeVersionId,
          status: h.status,
          measurementMode: h.measurementMode,
          updatedAt: h.updatedAt,
          versions: myVersions,
          totalCost: activeVer ? Number(activeVer.totalEstimatedCost) : 0,
          totalAmount: activeVer ? Number(activeVer.totalSellingAmount) : 0,
          totalProfit: activeVer ? Number(activeVer.totalProfit) : 0,
          activeVersionLabel: activeVer?.versionLabel || 'Draft V1',
        };
      })
      .filter(Boolean);

    res.json(enriched);
  })
);

// Create BOQ Header + Initial Draft V1
boqRouter.post(
  '/boqs',
  requirePermission('boq.edit'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const { projectId, title, measurementMode = 'shorthand', notes = '' } = req.body;
    if (!projectId || !title) {
      throw new HttpError(400, 'Project and BOQ title are required');
    }

    const count = await BoqHeaderModel.countDocuments({ companyId: u.companyId });
    const boqCode = `BOQ-${String(count + 1).padStart(3, '0')}`;

    const created = await runInTransaction(async (session) => {
      const opt = sessionOpt(session);
      const header = await createDoc<any>(
        BoqHeaderModel,
        {
          companyId: u.companyId,
          projectId,
          boqCode,
          title: String(title).trim(),
          status: 'Draft',
          measurementMode,
          notes,
          createdBy: u.userId,
        },
        session
      );

      const v1 = await createDoc<any>(
        BoqVersionModel,
        {
          companyId: u.companyId,
          boqHeaderId: header.id,
          versionLabel: 'Draft V1',
          versionNumber: 1,
          status: 'Draft',
          isLocked: false,
          createdBy: u.userId,
        },
        session
      );

      const updatedHeader = normalizeDoc<any>(
        await BoqHeaderModel.findOneAndUpdate(
          { _id: header.id },
          { $set: { activeVersionId: v1.id } },
          { new: true, ...opt }
        ).lean()
      );

      await createDoc(
        ActivityHistoryModel,
        {
          companyId: u.companyId,
          projectId,
          userId: u.userId,
          userName: u.fullName,
          actionType: 'BOQ_CREATED',
          title: `Created ${boqCode} (${title})`,
          details: 'Initialized Draft V1 in Bangladeshi feet-inch mode.',
        },
        session
      );

      return { header: updatedHeader, version: v1 };
    });

    res.status(201).json(created);
  })
);

// Get single BOQ with versions & items
boqRouter.get(
  '/boqs/:id',
  requirePermission('boq.view'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const header = normalizeDoc<any>(
      await BoqHeaderModel.findOne({ _id: req.params.id, companyId: u.companyId }).lean()
    );
    if (!header) throw new HttpError(404, 'BOQ not found');

    const [projectDoc, verDocs] = await Promise.all([
      ProjectModel.findById(header.projectId).lean(),
      BoqVersionModel.find({ boqHeaderId: header.id, companyId: u.companyId })
        .sort({ versionNumber: -1 })
        .lean(),
    ]);

    const project = normalizeDoc<any>(projectDoc);
    const versions = normalizeDocs<any>(verDocs);
    const requestedVerId = (req.query.versionId as string) || header.activeVersionId || versions[0]?.id;
    const activeVersion = versions.find((v) => v.id === requestedVerId) || versions[0];

    const [itemDocs, sectionDocs] = activeVersion
      ? await Promise.all([
          BoqItemModel.find({ boqVersionId: activeVersion.id, companyId: u.companyId })
            .sort({ sortOrder: 1, slNumber: 1 })
            .lean(),
          BoqSectionModel.find({ boqVersionId: activeVersion.id, companyId: u.companyId })
            .sort({ sortOrder: 1 })
            .lean(),
        ])
      : [[], []];

    res.json({
      header,
      project,
      versions,
      activeVersion,
      sections: normalizeDocs<any>(sectionDocs),
      items: normalizeDocs<any>(itemDocs),
    });
  })
);

// Save items for an unlocked BOQ version (server-authoritative Feet-Inch recalculation + optimistic concurrency)
boqRouter.put(
  '/boq-versions/:versionId/items',
  requirePermission('boq.edit'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const { versionId } = req.params;
    const { items = [], measurementMode = 'shorthand', expectedVersion } = req.body;

    const version = normalizeDoc<any>(
      await BoqVersionModel.findOne({ _id: versionId, companyId: u.companyId }).lean()
    );
    if (!version) throw new HttpError(404, 'BOQ version not found');
    if (version.isLocked) {
      throw new HttpError(
        409,
        `Version "${version.versionLabel}" is locked/approved. Create a new revision to make changes.`
      );
    }
    if (expectedVersion !== undefined && Number(expectedVersion) !== version.version) {
      throw new HttpError(
        409,
        'BOQ version was modified by another session. Reload the sheet to inspect the latest changes before saving.'
      );
    }

    const [settingsRaw, headerRaw] = await Promise.all([
      CompanySettingsModel.findOne({ companyId: u.companyId }).select('billingRoundingIncrement').lean(),
      BoqHeaderModel.findOne({ _id: version.boqHeaderId, companyId: u.companyId }).lean(),
    ]);
    const settings = normalizeDoc<any>(settingsRaw);
    const roundingInc = settings?.billingRoundingIncrement || '0';
    const header = normalizeDoc<any>(headerRaw);

    const computedRows: Array<Record<string, any>> = [];
    let sumCost = 0;
    let sumAmount = 0;

    for (let i = 0; i < items.length; i++) {
      const row = items[i];
      if (row.isManualOverride && !String(row.overrideReason || '').trim()) {
        throw new HttpError(400, `Row #${i + 1} (${row.itemCode || row.description}) requires an override explanation.`);
      }

      const costingMode = (row.costingMode === 'all_inclusive' ? 'all_inclusive' : 'detailed') as CostingMode;
      const deductionScope = (row.deductionScope === 'per_item' ? 'per_item' : 'total_line') as DeductionScope;

      let calc;
      try {
        calc = calculateBoqRow({
          calcMethod: (row.calcMethod || 'face_area') as CalcMethod,
          measurementMode: (row.measurementMode || measurementMode || 'shorthand') as MeasurementMode,
          lengthInput: String(row.lengthInput ?? '0'),
          widthHeightInput: String(row.widthHeightInput ?? '0'),
          depthInput: String(row.depthInput ?? '0'),
          quantity: row.quantity ?? 1,
          deductionQty: row.deductionQty ?? 0,
          deductionScope,
          wastagePct: row.wastagePct ?? 0,
          costingMode,
          allInclusiveRate: row.allInclusiveRate ?? 0,
          materialRate: row.materialRate ?? 0,
          labourRate: row.labourRate ?? 0,
          sellingRate: row.sellingRate ?? 0,
          billingRoundingIncrement: roundingInc,
          customFormula: row.customFormula || '',
          manualOverrideQty: row.isManualOverride ? row.manualQty ?? row.calculatedQty : null,
        });
      } catch (calcErr: any) {
        throw new HttpError(400, calcErr?.message || 'Failed to recalculate BOQ items');
      }

      sumCost += calc.totalCost.toNumber();
      sumAmount += calc.totalAmount.toNumber();

      computedRows.push({
        companyId: u.companyId,
        boqVersionId: versionId,
        slNumber: i + 1,
        itemCode: String(row.itemCode || `ITM-${String(i + 1).padStart(2, '0')}`),
        workCategory: String(row.workCategory || 'Interior Work'),
        location: String(row.location || 'General'),
        description: String(row.description || 'Interior specification'),
        calcMethod: String(row.calcMethod || 'face_area'),
        lengthInput: String(row.lengthInput ?? '0'),
        widthHeightInput: String(row.widthHeightInput ?? '0'),
        depthInput: String(row.depthInput ?? '0'),
        quantity: String(row.quantity ?? 1),
        unit: String(row.unit || 'SFT'),
        calculatedQty: calc.calculatedQty.toFixed(6),
        deductionQty: calc.deductionQty.toFixed(6),
        deductionScope,
        netQty: calc.netQty.toFixed(6),
        wastagePct: String(row.wastagePct ?? 0),
        costingMode,
        allInclusiveRate: String(row.allInclusiveRate ?? 0),
        materialRate: String(row.materialRate ?? 0),
        labourRate: String(row.labourRate ?? 0),
        costRate: calc.costRate.toFixed(4),
        sellingRate: String(row.sellingRate ?? 0),
        totalCost: calc.totalCost.toFixed(4),
        totalAmount: calc.totalAmount.toFixed(4),
        profit: calc.profit.toFixed(4),
        isManualOverride: Boolean(row.isManualOverride),
        overrideReason: String(row.overrideReason || ''),
        customFormula: String(row.customFormula || ''),
        remarks: String(row.remarks || ''),
        sortOrder: i + 1,
      });
    }

    const totalProfit = sumAmount - sumCost;

    const txResult = await runInTransaction(async (session) => {
      const opt = sessionOpt(session);
      await BoqItemModel.deleteMany({ boqVersionId: versionId, companyId: u.companyId }, opt);
      const inserted = await insertManyDocs(BoqItemModel, computedRows, session);

      const nextVersion = version.version + 1;
      await BoqVersionModel.updateOne(
        { _id: versionId, companyId: u.companyId },
        {
          $set: {
            totalEstimatedCost: sumCost.toFixed(4),
            totalSellingAmount: sumAmount.toFixed(4),
            totalProfit: totalProfit.toFixed(4),
            version: nextVersion,
          },
        },
        opt
      );

      if (header) {
        await BoqHeaderModel.updateOne(
          { _id: header.id, companyId: u.companyId },
          { $set: { activeVersionId: versionId, measurementMode, updatedAt: new Date() } },
          opt
        );

        await createDoc(
          ActivityHistoryModel,
          {
            companyId: u.companyId,
            projectId: header.projectId,
            userId: u.userId,
            userName: u.fullName,
            actionType: 'BOQ_SAVED',
            title: `Updated ${header.boqCode} (${version.versionLabel})`,
            details: `${computedRows.length} items · Selling Total BDT ${sumAmount.toFixed(2)}`,
          },
          session
        );
      }

      return { inserted, nextVersion };
    });

    res.json({
      items: txResult.inserted,
      version: txResult.nextVersion,
      totals: {
        totalEstimatedCost: Number(sumCost.toFixed(2)),
        totalSellingAmount: Number(sumAmount.toFixed(2)),
        totalProfit: Number(totalProfit.toFixed(2)),
      },
    });
  })
);

// Create new BOQ Version (Clone or Approve/Lock)
boqRouter.post(
  '/boqs/:id/versions',
  requirePermission('boq.edit'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const { id } = req.params;
    const {
      sourceVersionId,
      versionLabel = 'Revised V2',
      lockVersion = false,
      approveAsClientContract = false,
      notes = '',
    } = req.body;

    if (
      approveAsClientContract &&
      u.roleCode !== 'owner' &&
      u.roleCode !== 'md' &&
      u.roleCode !== 'estimator' &&
      u.roleCode !== 'super_admin'
    ) {
      throw new HttpError(403, 'Insufficient permission to approve BOQ version');
    }

    const header = normalizeDoc<any>(await BoqHeaderModel.findOne({ _id: id, companyId: u.companyId }).lean());
    if (!header) throw new HttpError(404, 'BOQ not found');

    const existingVersions = normalizeDocs<any>(await BoqVersionModel.find({ boqHeaderId: id }).lean());
    const maxNum = existingVersions.reduce((m, v) => Math.max(m, v.versionNumber), 0);

    const srcId = sourceVersionId || header.activeVersionId || existingVersions[0]?.id;
    const srcVersion = existingVersions.find((v) => v.id === srcId);
    const srcItems = srcId
      ? normalizeDocs<any>(await BoqItemModel.find({ boqVersionId: srcId }).sort({ sortOrder: 1 }).lean())
      : [];

    const created = await runInTransaction(async (session) => {
      const opt = sessionOpt(session);
      const newVer = await createDoc<any>(
        BoqVersionModel,
        {
          companyId: u.companyId,
          boqHeaderId: id,
          versionLabel: String(versionLabel),
          versionNumber: maxNum + 1,
          status: approveAsClientContract ? 'Approved' : 'Draft',
          isLocked: Boolean(lockVersion || approveAsClientContract),
          totalEstimatedCost: srcVersion?.totalEstimatedCost || '0',
          totalSellingAmount: srcVersion?.totalSellingAmount || '0',
          totalProfit: srcVersion?.totalProfit || '0',
          notes,
          createdBy: u.userId,
          ...(approveAsClientContract ? { approvedBy: u.userId, approvedAt: new Date() } : {}),
        },
        session
      );

      if (srcItems.length > 0) {
        await insertManyDocs(
          BoqItemModel,
          srcItems.map((it) => ({
            companyId: u.companyId,
            boqVersionId: newVer.id,
            slNumber: it.slNumber,
            itemCode: it.itemCode,
            workCategory: it.workCategory,
            location: it.location,
            description: it.description,
            calcMethod: it.calcMethod,
            lengthInput: it.lengthInput,
            widthHeightInput: it.widthHeightInput,
            depthInput: it.depthInput,
            quantity: it.quantity,
            unit: it.unit,
            calculatedQty: it.calculatedQty,
            deductionQty: it.deductionQty,
            deductionScope: it.deductionScope,
            netQty: it.netQty,
            wastagePct: it.wastagePct,
            costingMode: it.costingMode,
            allInclusiveRate: it.allInclusiveRate,
            materialRate: it.materialRate,
            labourRate: it.labourRate,
            costRate: it.costRate,
            sellingRate: it.sellingRate,
            totalCost: it.totalCost,
            totalAmount: it.totalAmount,
            profit: it.profit,
            isManualOverride: it.isManualOverride,
            overrideReason: it.overrideReason,
            customFormula: it.customFormula,
            remarks: it.remarks,
            sortOrder: it.sortOrder,
          })),
          session
        );
      }

      await BoqHeaderModel.updateOne(
        { _id: id },
        {
          $set: {
            activeVersionId: newVer.id,
            status: approveAsClientContract ? 'Client Approved' : header.status,
            updatedAt: new Date(),
          },
        },
        opt
      );

      if (approveAsClientContract && srcVersion) {
        await ProjectModel.updateOne(
          { _id: header.projectId },
          {
            $set: {
              estimatedBudget: srcVersion.totalEstimatedCost,
              approvedContractValue: srcVersion.totalSellingAmount,
              updatedAt: new Date(),
            },
          },
          opt
        );
      }

      await createDoc(
        AuditLogModel,
        {
          companyId: u.companyId,
          userId: u.userId,
          userEmail: u.email,
          action: approveAsClientContract ? 'BOQ_APPROVED' : 'BOQ_VERSION_CREATED',
          entityType: 'boq_version',
          entityId: newVer.id,
          newValueJson: { versionLabel, isLocked: newVer.isLocked },
        },
        session
      );

      return newVer;
    });

    res.status(201).json(created);
  })
);

// Compare two BOQ versions
boqRouter.get(
  '/boq-versions/compare',
  requirePermission('boq.view'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const v1 = String(req.query.v1 || '');
    const v2 = String(req.query.v2 || '');
    if (!v1 || !v2) throw new HttpError(400, 'Both v1 and v2 version IDs are required');

    const [items1Raw, items2Raw] = await Promise.all([
      BoqItemModel.find({ boqVersionId: v1, companyId: u.companyId }).lean(),
      BoqItemModel.find({ boqVersionId: v2, companyId: u.companyId }).lean(),
    ]);

    const items1 = normalizeDocs<any>(items1Raw);
    const items2 = normalizeDocs<any>(items2Raw);
    const map1 = new Map(items1.map((i) => [i.itemCode, i]));
    const map2 = new Map(items2.map((i) => [i.itemCode, i]));
    const allCodes = Array.from(new Set([...map1.keys(), ...map2.keys()]));

    const diffs = allCodes.map((code) => {
      const a = map1.get(code);
      const b = map2.get(code);
      let changeType: 'Added' | 'Removed' | 'Modified' | 'Unchanged' = 'Unchanged';
      if (!a && b) changeType = 'Added';
      else if (a && !b) changeType = 'Removed';
      else if (
        a &&
        b &&
        (Number(a.netQty) !== Number(b.netQty) ||
          Number(a.sellingRate) !== Number(b.sellingRate) ||
          a.description !== b.description)
      ) {
        changeType = 'Modified';
      }
      return {
        itemCode: code,
        description: b?.description || a?.description || '',
        changeType,
        v1Qty: a ? Number(a.netQty) : 0,
        v2Qty: b ? Number(b.netQty) : 0,
        v1Rate: a ? Number(a.sellingRate) : 0,
        v2Rate: b ? Number(b.sellingRate) : 0,
        v1Amount: a ? Number(a.totalAmount) : 0,
        v2Amount: b ? Number(b.totalAmount) : 0,
        deltaAmount: (b ? Number(b.totalAmount) : 0) - (a ? Number(a.totalAmount) : 0),
      };
    });

    res.json({ diffs });
  })
);

// Server-side Measurement Calculation Verification
boqRouter.post(
  '/measurements/calculate',
  asyncHandler(async (req: AuthRequest, res) => {
    try {
      const calc = calculateBoqRow({
        calcMethod: (req.body.calcMethod || 'face_area') as CalcMethod,
        measurementMode: (req.body.measurementMode || 'shorthand') as MeasurementMode,
        lengthInput: String(req.body.lengthInput ?? '0'),
        widthHeightInput: String(req.body.widthHeightInput ?? '0'),
        depthInput: String(req.body.depthInput ?? '0'),
        quantity: req.body.quantity ?? 1,
        deductionQty: req.body.deductionQty ?? 0,
        deductionScope: req.body.deductionScope === 'per_item' ? 'per_item' : 'total_line',
        wastagePct: req.body.wastagePct ?? 0,
        costingMode: req.body.costingMode === 'all_inclusive' ? 'all_inclusive' : 'detailed',
        allInclusiveRate: req.body.allInclusiveRate ?? 0,
        materialRate: req.body.materialRate ?? 0,
        labourRate: req.body.labourRate ?? 0,
        sellingRate: req.body.sellingRate ?? 0,
        billingRoundingIncrement: req.body.billingRoundingIncrement ?? 0,
        customFormula: req.body.customFormula || '',
      });
      res.json(serializeMeasurementResult(calc));
    } catch (err: any) {
      throw new HttpError(400, err?.message || 'Invalid measurement input');
    }
  })
);

// Site Measurements & Rooms Overview
boqRouter.get(
  '/measurements',
  requirePermission('boq.view'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const [projRows, roomRows] = await Promise.all([
      ProjectModel.find({ companyId: u.companyId }).sort({ createdAt: -1 }).lean(),
      ProjectRoomModel.find({ companyId: u.companyId }).sort({ sortOrder: 1 }).lean(),
    ]);
    res.json({ projects: normalizeDocs(projRows), rooms: normalizeDocs(roomRows) });
  })
);

// BOQ Templates
boqRouter.get(
  '/boq-templates',
  requirePermission('boq.view'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const [tplDocs, itemDocs] = await Promise.all([
      BoqTemplateModel.find({ companyId: u.companyId }).sort({ code: 1 }).lean(),
      BoqTemplateItemModel.find({ companyId: u.companyId }).sort({ sortOrder: 1 }).lean(),
    ]);
    const tpls = normalizeDocs<any>(tplDocs);
    const items = normalizeDocs<any>(itemDocs);
    res.json(
      tpls.map((t) => ({
        ...t,
        items: items.filter((it) => it.templateId === t.id),
      }))
    );
  })
);

boqRouter.post(
  '/boq-templates',
  requirePermission('boq.edit'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const { name, projectType = 'Apartment', description = '', items = [] } = req.body;
    if (!name) throw new HttpError(400, 'Template name is required');
    const count = await BoqTemplateModel.countDocuments({ companyId: u.companyId });
    const code = `TPL-${String(count + 1).padStart(3, '0')}`;

    const created = await runInTransaction(async (session) => {
      const tpl = await createDoc<any>(
        BoqTemplateModel,
        {
          companyId: u.companyId,
          code,
          name: String(name).trim(),
          projectType,
          description,
          createdBy: u.userId,
        },
        session
      );

      if (items.length > 0) {
        await insertManyDocs(
          BoqTemplateItemModel,
          items.map((it: any, idx: number) => ({
            companyId: u.companyId,
            templateId: tpl.id,
            slNumber: idx + 1,
            itemCode: String(it.itemCode || `ITM-${idx + 1}`),
            workCategory: String(it.workCategory || 'Interior Work'),
            location: String(it.location || 'General'),
            description: String(it.description || 'Template specification'),
            calcMethod: String(it.calcMethod || 'face_area'),
            unit: String(it.unit || 'SFT'),
            wastagePct: String(it.wastagePct ?? 5),
            costingMode: String(it.costingMode || 'detailed'),
            allInclusiveRate: String(it.allInclusiveRate ?? 0),
            materialRate: String(it.materialRate ?? 0),
            labourRate: String(it.labourRate ?? 0),
            sellingRate: String(it.sellingRate ?? 0),
            sortOrder: idx + 1,
          })),
          session
        );
      }
      return tpl;
    });
    res.status(201).json(created);
  })
);

boqRouter.post(
  '/boqs/:id/apply-template',
  requirePermission('boq.edit'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const { templateId } = req.body;
    if (!templateId) throw new HttpError(400, 'templateId is required');

    const header = normalizeDoc<any>(
      await BoqHeaderModel.findOne({ _id: req.params.id, companyId: u.companyId }).lean()
    );
    if (!header || !header.activeVersionId) throw new HttpError(404, 'BOQ not found');

    const [activeVerRaw, tplItemsRaw] = await Promise.all([
      BoqVersionModel.findOne({ _id: header.activeVersionId, companyId: u.companyId }).lean(),
      BoqTemplateItemModel.find({ templateId, companyId: u.companyId }).sort({ sortOrder: 1 }).lean(),
    ]);
    const activeVer = normalizeDoc<any>(activeVerRaw);
    if (!activeVer || activeVer.isLocked) {
      throw new HttpError(409, 'Active BOQ version is locked. Clone a revision before applying a template.');
    }

    const tplItems = normalizeDocs<any>(tplItemsRaw);
    if (tplItems.length === 0) throw new HttpError(404, 'Template has no items');

    const startSl = await BoqItemModel.countDocuments({ boqVersionId: activeVer.id, companyId: u.companyId });
    const toInsert: Array<Record<string, any>> = [];
    let addCost = 0;
    let addSell = 0;

    tplItems.forEach((ti, idx) => {
      const calc = calculateBoqRow({
        calcMethod: ti.calcMethod as CalcMethod,
        measurementMode: 'shorthand',
        lengthInput: '10.0',
        widthHeightInput: '4.0',
        depthInput: '0',
        quantity: 1,
        deductionQty: 0,
        wastagePct: Number(ti.wastagePct || 5),
        costingMode: ti.costingMode === 'all_inclusive' ? 'all_inclusive' : 'detailed',
        allInclusiveRate: Number(ti.allInclusiveRate || 0),
        materialRate: Number(ti.materialRate || 0),
        labourRate: Number(ti.labourRate || 0),
        sellingRate: Number(ti.sellingRate || 0),
      });
      addCost += calc.totalCost.toNumber();
      addSell += calc.totalAmount.toNumber();
      toInsert.push({
        companyId: u.companyId,
        boqVersionId: activeVer.id,
        slNumber: startSl + idx + 1,
        itemCode: ti.itemCode,
        workCategory: ti.workCategory,
        location: ti.location,
        description: ti.description,
        calcMethod: ti.calcMethod,
        lengthInput: '10.0',
        widthHeightInput: '4.0',
        depthInput: '0',
        quantity: '1',
        unit: ti.unit,
        calculatedQty: calc.calculatedQty.toFixed(6),
        deductionQty: '0',
        deductionScope: 'total_line',
        netQty: calc.netQty.toFixed(6),
        wastagePct: ti.wastagePct,
        costingMode: ti.costingMode,
        allInclusiveRate: ti.allInclusiveRate,
        materialRate: ti.materialRate,
        labourRate: ti.labourRate,
        costRate: calc.costRate.toFixed(4),
        sellingRate: ti.sellingRate,
        totalCost: calc.totalCost.toFixed(4),
        totalAmount: calc.totalAmount.toFixed(4),
        profit: calc.profit.toFixed(4),
        remarks: 'Added from BOQ Template',
        sortOrder: startSl + idx + 1,
      });
    });

    await runInTransaction(async (session) => {
      const opt = sessionOpt(session);
      await insertManyDocs(BoqItemModel, toInsert, session);
      const nextCost = Number(activeVer.totalEstimatedCost) + addCost;
      const nextSell = Number(activeVer.totalSellingAmount) + addSell;
      await BoqVersionModel.updateOne(
        { _id: activeVer.id },
        {
          $set: {
            totalEstimatedCost: nextCost.toFixed(4),
            totalSellingAmount: nextSell.toFixed(4),
            totalProfit: (nextSell - nextCost).toFixed(4),
            version: activeVer.version + 1,
          },
        },
        opt
      );
    });

    res.json({ added: toInsert.length });
  })
);

// Material Requirements (BOM) for BOQ
boqRouter.get(
  '/boqs/:id/material-requirements',
  requirePermission('boq.view'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const header = normalizeDoc<any>(
      await BoqHeaderModel.findOne({ _id: req.params.id, companyId: u.companyId }).lean()
    );
    if (!header || !header.activeVersionId) throw new HttpError(404, 'BOQ not found');

    const [itemDocs, recipeDocs, recipeItemDocs] = await Promise.all([
      BoqItemModel.find({ boqVersionId: header.activeVersionId, companyId: u.companyId }).lean(),
      MaterialRecipeModel.find({ companyId: u.companyId }).lean(),
      MaterialRecipeItemModel.find({ companyId: u.companyId }).lean(),
    ]);

    const items = normalizeDocs<any>(itemDocs);
    const recipes = normalizeDocs<any>(recipeDocs);
    const recipeItems = normalizeDocs<any>(recipeItemDocs);

    const agg = new Map<string, { materialName: string; unit: string; netRequired: number; grossWithWastage: number }>();
    for (const bi of items) {
      const catLower = bi.workCategory.toLowerCase();
      const matchedRecipe = recipes.find(
        (r) => catLower.includes(r.workCategory.toLowerCase()) || r.workCategory.toLowerCase().includes(catLower)
      );
      if (!matchedRecipe) continue;
      const comps = recipeItems.filter((ri) => ri.recipeId === matchedRecipe.id);
      const boqQty = Number(bi.netQty || 0);
      for (const c of comps) {
        const netReq = boqQty * Number(c.qtyPerOutputUnit || 0);
        const grossReq = netReq * (1 + Number(c.wastagePct || 0) / 100);
        const key = `${c.materialName}__${c.unit}`;
        const prev = agg.get(key) || { materialName: c.materialName, unit: c.unit, netRequired: 0, grossWithWastage: 0 };
        prev.netRequired += netReq;
        prev.grossWithWastage += grossReq;
        agg.set(key, prev);
      }
    }

    res.json({
      boqCode: header.boqCode,
      requirements: Array.from(agg.values()).map((r) => ({
        ...r,
        netRequired: Number(r.netRequired.toFixed(2)),
        grossWithWastage: Number(r.grossWithWastage.toFixed(2)),
      })),
    });
  })
);
