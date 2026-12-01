import { Router } from 'express';
import {
  MaterialCategoryModel,
  MaterialModel,
  MaterialRateModel,
  RateHistoryModel,
  SupplierModel,
  MaterialRecipeModel,
  MaterialRecipeItemModel,
  AuditLogModel,
  createDoc,
  insertManyDocs,
  normalizeDoc,
  normalizeDocs,
} from '../../db/models.ts';
import { runInTransaction, sessionOpt } from '../../db/connection.ts';
import { CacheKeys, warmCache } from '../../lib/cache.ts';
import { AuthRequest, requireAuth, requirePermission } from '../../middleware/auth.ts';
import { asyncHandler, HttpError } from '../../middleware/errorHandler.ts';

export const materialsRouter = Router();
materialsRouter.use(requireAuth);

// Work Categories
materialsRouter.get(
  '/categories',
  requirePermission('materials.view'),
  asyncHandler(async (req: AuthRequest, res) => {
    const companyId = req.authUser!.companyId;
    const rows = await warmCache.getOrSet(CacheKeys.categories(companyId), 60_000, async () =>
      normalizeDocs(
        await MaterialCategoryModel.find({ companyId }).sort({ groupName: 1, name: 1 }).lean()
      )
    );
    res.json(rows);
  })
);

materialsRouter.post(
  '/categories',
  requirePermission('materials.edit'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const created = await createDoc(MaterialCategoryModel, {
      companyId: u.companyId,
      code: String(req.body.code || `CAT-${Date.now().toString().slice(-4)}`),
      name: String(req.body.name || '').trim(),
      groupName: String(req.body.groupName || 'Furniture and Joinery'),
      defaultCalcMethod: String(req.body.defaultCalcMethod || 'face_area'),
      defaultUnit: String(req.body.defaultUnit || 'SFT'),
      description: String(req.body.description || ''),
    });
    warmCache.invalidate(CacheKeys.categories(u.companyId));
    res.status(201).json(created);
  })
);

// Materials & Rates
materialsRouter.get(
  '/materials',
  requirePermission('materials.view'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const [matRaw, rateRaw, histRaw, supRaw] = await Promise.all([
      MaterialModel.find({ companyId: u.companyId }).sort({ code: 1 }).lean(),
      MaterialRateModel.find({ companyId: u.companyId }).lean(),
      RateHistoryModel.find({ companyId: u.companyId }).sort({ changedAt: -1 }).lean(),
      SupplierModel.find({ companyId: u.companyId }).select('name').lean(),
    ]);

    const matRows = normalizeDocs<any>(matRaw);
    const rateRows = normalizeDocs<any>(rateRaw);
    const histRows = normalizeDocs<any>(histRaw);
    const supRows = normalizeDocs<any>(supRaw);

    const supMap = new Map(supRows.map((s) => [s.id, s.name]));
    const enriched = matRows.map((m) => {
      const mRates = rateRows
        .filter((r) => r.materialId === m.id)
        .map((r) => ({ ...r, supplierName: r.supplierId ? supMap.get(r.supplierId) || 'Primary' : 'Standard' }));
      const preferred = mRates.find((r) => r.isPreferred) || mRates[0];
      const history = histRows.filter((h) => h.materialId === m.id);
      return { ...m, preferredRate: preferred || null, rates: mRates, history };
    });

    res.json(enriched);
  })
);

materialsRouter.post(
  '/materials',
  requirePermission('materials.edit'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const count = await MaterialModel.countDocuments({ companyId: u.companyId });
    const code = req.body.code || `MAT-${String(count + 1).padStart(3, '0')}`;

    const created = await createDoc<any>(MaterialModel, {
      companyId: u.companyId,
      code,
      name: String(req.body.name || '').trim(),
      categoryName: String(req.body.categoryName || 'Plywood & Boards'),
      brand: String(req.body.brand || ''),
      origin: String(req.body.origin || 'Bangladesh'),
      grade: String(req.body.grade || 'Standard'),
      thickness: String(req.body.thickness || ''),
      specification: String(req.body.specification || ''),
      unit: String(req.body.unit || 'SFT'),
    });

    if (req.body.purchaseRate !== undefined) {
      await createDoc(MaterialRateModel, {
        companyId: u.companyId,
        materialId: created.id,
        supplierId: req.body.supplierId || null,
        purchaseRate: String(req.body.purchaseRate || 0),
        labourRate: String(req.body.labourRate || 0),
        installationRate: String(req.body.installationRate || 0),
        transportCost: String(req.body.transportCost || 0),
        recommendedSellingRate: String(req.body.recommendedSellingRate || 0),
        minSellingRate: String(req.body.minSellingRate || 0),
        markupPct: String(req.body.markupPct || 25),
        effectiveDate: new Date().toISOString().slice(0, 10),
        isPreferred: true,
      });
    }

    res.status(201).json(created);
  })
);

materialsRouter.post(
  '/materials/:id/rate',
  requirePermission('materials.edit'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const materialId = req.params.id;
    const existingRate = normalizeDoc<any>(
      await MaterialRateModel.findOne({ materialId, companyId: u.companyId }).lean()
    );

    const prevPurchase = existingRate?.purchaseRate || '0';
    const prevSelling = existingRate?.recommendedSellingRate || '0';

    if (existingRate) {
      await MaterialRateModel.updateOne(
        { _id: existingRate.id },
        {
          $set: {
            purchaseRate: String(req.body.purchaseRate ?? existingRate.purchaseRate),
            labourRate: String(req.body.labourRate ?? existingRate.labourRate),
            installationRate: String(req.body.installationRate ?? existingRate.installationRate ?? 0),
            transportCost: String(req.body.transportCost ?? existingRate.transportCost ?? 0),
            recommendedSellingRate: String(req.body.recommendedSellingRate ?? existingRate.recommendedSellingRate),
            minSellingRate: String(req.body.minSellingRate ?? existingRate.minSellingRate),
            markupPct: String(req.body.markupPct ?? existingRate.markupPct ?? 25),
            effectiveDate: new Date().toISOString().slice(0, 10),
            updatedAt: new Date(),
          },
        }
      );
    } else {
      await createDoc(MaterialRateModel, {
        companyId: u.companyId,
        materialId,
        supplierId: req.body.supplierId || null,
        purchaseRate: String(req.body.purchaseRate || 0),
        labourRate: String(req.body.labourRate || 0),
        installationRate: String(req.body.installationRate || 0),
        transportCost: String(req.body.transportCost || 0),
        recommendedSellingRate: String(req.body.recommendedSellingRate || 0),
        minSellingRate: String(req.body.minSellingRate || 0),
        markupPct: String(req.body.markupPct || 25),
        effectiveDate: new Date().toISOString().slice(0, 10),
        isPreferred: true,
      });
    }

    await createDoc(RateHistoryModel, {
      companyId: u.companyId,
      materialId,
      previousPurchaseRate: prevPurchase,
      newPurchaseRate: String(req.body.purchaseRate ?? prevPurchase),
      previousSellingRate: prevSelling,
      newSellingRate: String(req.body.recommendedSellingRate ?? prevSelling),
      changedBy: u.fullName,
      reason: String(req.body.reason || 'Supplier market rate update'),
    });

    res.json({ ok: true });
  })
);

// Material Recipes (BOM)
materialsRouter.get(
  '/material-recipes',
  requirePermission('materials.view'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const [recipeDocs, itemDocs] = await Promise.all([
      MaterialRecipeModel.find({ companyId: u.companyId }).sort({ code: 1 }).lean(),
      MaterialRecipeItemModel.find({ companyId: u.companyId }).lean(),
    ]);
    const recipes = normalizeDocs<any>(recipeDocs);
    const items = normalizeDocs<any>(itemDocs);
    res.json(
      recipes.map((r) => ({
        ...r,
        items: items.filter((it) => it.recipeId === r.id),
      }))
    );
  })
);

materialsRouter.post(
  '/material-recipes',
  requirePermission('materials.edit'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const { workCategory, name, outputUnit = 'SFT', description = '', items = [] } = req.body;
    if (!workCategory || !name) throw new HttpError(400, 'Work category and recipe name are required');
    const count = await MaterialRecipeModel.countDocuments({ companyId: u.companyId });
    const code = `RCP-${String(count + 1).padStart(3, '0')}`;

    const created = await runInTransaction(async (session) => {
      const recipe = await createDoc<any>(
        MaterialRecipeModel,
        { companyId: u.companyId, code, workCategory, name, outputUnit, description },
        session
      );
      if (items.length > 0) {
        await insertManyDocs(
          MaterialRecipeItemModel,
          items.map((it: any) => ({
            companyId: u.companyId,
            recipeId: recipe.id,
            materialId: it.materialId || null,
            materialName: String(it.materialName),
            unit: String(it.unit || 'Pcs'),
            qtyPerOutputUnit: String(it.qtyPerOutputUnit || 1),
            wastagePct: String(it.wastagePct ?? 5),
          })),
          session
        );
      }
      return recipe;
    });
    res.status(201).json(created);
  })
);

materialsRouter.delete(
  '/categories/:id',
  requirePermission('materials.edit'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const cat = normalizeDoc<any>(
      await MaterialCategoryModel.findOne({ _id: req.params.id, companyId: u.companyId }).lean()
    );
    if (!cat) throw new HttpError(404, 'Work category not found');
    await MaterialCategoryModel.deleteOne({ _id: cat.id, companyId: u.companyId });
    warmCache.invalidate(CacheKeys.categories(u.companyId));
    res.json({ ok: true, id: cat.id });
  })
);

materialsRouter.delete(
  '/materials/:id',
  requirePermission('materials.edit'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const mat = normalizeDoc<any>(
      await MaterialModel.findOne({ _id: req.params.id, companyId: u.companyId }).lean()
    );
    if (!mat) throw new HttpError(404, 'Material not found');

    await runInTransaction(async (session) => {
      const opt = sessionOpt(session);
      await Promise.all([
        MaterialRateModel.deleteMany({ materialId: mat.id, companyId: u.companyId }, opt),
        RateHistoryModel.deleteMany({ materialId: mat.id, companyId: u.companyId }, opt),
        MaterialModel.deleteOne({ _id: mat.id, companyId: u.companyId }, opt),
        createDoc(
          AuditLogModel,
          {
            companyId: u.companyId,
            userId: u.userId,
            userEmail: u.email,
            action: 'MATERIAL_DELETED',
            entityType: 'material',
            entityId: mat.id,
            newValueJson: { code: mat.code, name: mat.name },
          },
          session
        ),
      ]);
    });

    res.json({ ok: true, id: mat.id });
  })
);

materialsRouter.delete(
  '/material-recipes/:id',
  requirePermission('materials.edit'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const recipe = normalizeDoc<any>(
      await MaterialRecipeModel.findOne({ _id: req.params.id, companyId: u.companyId }).lean()
    );
    if (!recipe) throw new HttpError(404, 'Material recipe not found');

    await runInTransaction(async (session) => {
      const opt = sessionOpt(session);
      await Promise.all([
        MaterialRecipeItemModel.deleteMany({ recipeId: recipe.id, companyId: u.companyId }, opt),
        MaterialRecipeModel.deleteOne({ _id: recipe.id, companyId: u.companyId }, opt),
      ]);
    });

    res.json({ ok: true, id: recipe.id });
  })
);
