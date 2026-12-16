// A medical document can be attached to one of the caller's own injuries
// (MedicalDocument.injuryId, optional, ON DELETE SET NULL): a report, X-ray or
// scan for it. Pinned: the link is optional; another account's injury is a 404,
// never an attach; a bad or over-full link is rejected BEFORE any bytes are
// stored; and the list can be narrowed to one injury.
// Run with: node --experimental-test-module-mocks --test
import { test, before, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';

let controller;
let created;
let listQueries;
let saved;
let injuryOwner; // userId that owns injury id 7
let attachedCount;

const href = (p) => new URL(p, import.meta.url).href;

before(async () => {
  mock.module('@prisma/client', {
    exports: {
      PrismaClient: class {
        constructor() {
          this.injuryRestriction = {
            findFirst: async (q) => (q.where.id === 7 && q.where.userId === injuryOwner ? { id: 7 } : null),
          };
          this.medicalDocument = {
            count: async () => attachedCount,
            create: async ({ data }) => {
              created.push(data);
              return { id: 1, createdAt: new Date('2026-12-16'), ...data };
            },
            findMany: async (q) => {
              listQueries.push(q);
              return [{ id: 1, storagePath: 'medical/1/x.jpg', title: 'X-ray', injuryId: q.where.injuryId ?? null }];
            },
          };
        }
      },
    },
  });
  mock.module(href('../utils/analytics.js'), { exports: { track: () => {} } });
  mock.module(href('../services/ledger/nutritionService.js'), {
    exports: { saveMeal: async () => ({}), logSavedMeal: async () => ({}), listSavedMeals: async () => [], getDayTotals: async () => ({ kcal: 0 }) },
  });
  mock.module(href('../services/ledger/ledgerIntakeService.js'), {
    exports: { saveIntake: async () => ({}), getSetupState: async () => ({ missing: [] }) },
  });
  mock.module(href('../services/ledger/foodRequestService.js'), {
    exports: { requestFood: async () => ({}), listRequests: async () => [], listQueue: async () => [], resolveRequest: async () => ({}) },
  });
  mock.module(href('../services/ledger/medicalDocumentStorage.js'), {
    exports: {
      MAX_UPLOAD_BYTES: 10 * 1024 * 1024,
      isAllowedMimeType: () => true,
      isAllowedReportMimeType: () => true,
      saveDocument: async () => { saved.push('bytes'); return 'medical/1/new.jpg'; },
      savePlanNote: async () => 'medical/1/note.json',
      signedDocumentUrl: async () => 'https://signed.example/x',
      deleteObjects: async () => {},
      deleteUserObjects: async () => {},
    },
  });
  controller = await import('../controllers/ledgerController.js');
});

beforeEach(() => {
  created = []; listQueries = []; saved = []; injuryOwner = 1; attachedCount = 0;
});

const res = () => {
  const out = { statusCode: 200, body: undefined };
  return { out, status(c) { out.statusCode = c; return this; }, json(b) { out.body = b; return out; } };
};
const file = { buffer: Buffer.from('jpg'), mimetype: 'image/jpeg', size: 3 };
const upload = (body = {}, userId = 1) => ({ userId, body: { kind: 'scan', title: 'X-ray', ...body }, file, params: {}, query: {} });

test('no injury: stored unlinked', async () => {
  const r = res();
  await controller.uploadMedicalDocument(upload(), r);
  assert.equal(r.out.statusCode, 200);
  assert.equal(created[0].injuryId, null);
  assert.equal(saved.length, 1);
});

test('own injury: stored with the link', async () => {
  const r = res();
  await controller.uploadMedicalDocument(upload({ injuryId: '7' }), r);
  assert.equal(r.out.statusCode, 200);
  assert.equal(created[0].injuryId, 7);
});

test("someone else's injury: 404 and no bytes stored", async () => {
  injuryOwner = 2;
  const r = res();
  await controller.uploadMedicalDocument(upload({ injuryId: '7' }), r);
  assert.equal(r.out.statusCode, 404);
  assert.equal(saved.length, 0);
  assert.equal(created.length, 0);
});

test('bad injury id: 400 and no bytes stored', async () => {
  for (const bad of ['abc', '-1', '1.5', '0']) {
    const r = res();
    await controller.uploadMedicalDocument(upload({ injuryId: bad }), r);
    assert.equal(r.out.statusCode, 400, bad);
  }
  assert.equal(saved.length, 0);
});

test('a full injury refuses another file before storing it', async () => {
  attachedCount = 20;
  const r = res();
  await controller.uploadMedicalDocument(upload({ injuryId: '7' }), r);
  assert.equal(r.out.statusCode, 400);
  assert.equal(saved.length, 0);
});

test('list can be narrowed to one injury, and the path never leaves the service', async () => {
  const r = res();
  await controller.listMedicalDocuments({ userId: 1, query: { injuryId: '7' }, params: {}, body: {} }, r);
  assert.equal(listQueries[0].where.injuryId, 7);
  assert.equal(r.out.body.data?.[0]?.storagePath ?? r.out.body[0]?.storagePath, undefined);
});

test('an unfiltered list has no injury filter', async () => {
  const r = res();
  await controller.listMedicalDocuments({ userId: 1, query: {}, params: {}, body: {} }, r);
  assert.equal('injuryId' in listQueries[0].where, false);
});
