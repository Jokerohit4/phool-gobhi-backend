import { recordRequestError } from '../utils/logger.js';
import { recordAudit } from '../services/auditService.js';
import * as injuries from '../services/safety/injuryService.js';

const send = (res, err) => {
  recordRequestError(err);
  res.status(err.status || 500).json({ error: err.status && err.status < 500 ? err.message : 'Server error' });
};
const wrap = (fn, { audit } = {}) => async (req, res) => {
  try {
    const out = await fn(req);
    if (audit) recordAudit({ userId: req.userId, actorId: req.userId, action: audit, dataType: 'personalisation' });
    if (out === undefined) return res.status(204).end();
    return res.status(out.__status || 200).json({ data: out.__status ? out.value : out });
  } catch (err) { return send(res, err); }
};

export const options = wrap(() => injuries.injuryOptions());
export const list = wrap((req) => injuries.listInjuries(req.userId, { includeResolved: req.query.includeResolved === 'true' }));
export const create = wrap(async (req) => ({ __status: 201, value: await injuries.createInjury(req.userId, req.body) }), { audit: 'write' });
export const update = wrap((req) => injuries.updateInjury(req.userId, req.params.id, req.body), { audit: 'write' });
export const resolve = wrap((req) => injuries.resolveInjury(req.userId, req.params.id), { audit: 'write' });
export const remove = wrap((req) => injuries.deleteInjury(req.userId, req.params.id), { audit: 'write' });
export const interpret = wrap((req) => injuries.interpretInjuryText(req.body?.text));
export const routine = wrap((req) => injuries.suggestRoutine(req.userId));
export const saveRoutine = wrap(async (req) => ({ __status: 201, value: await injuries.saveSuggestedRoutine(req.userId) }), { audit: 'write' });
