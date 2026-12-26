import { recordRequestError } from '../utils/logger.js';
import { analyseBodyScan, parseScanMetadata } from '../services/bodyScanService.js';

const LANGS = ['en', 'hi', 'hinglish'];

export const analyse = async (req, res) => {
  try {
    // Agreed to on the scan's first screen, every time, because the photos
    // leave our service.
    if (req.body?.photoConsent !== 'true') {
      return res.status(403).json({
        error: 'Please agree to send your photos for analysis first.',
        code: 'PHOTO_CONSENT_REQUIRED',
      });
    }
    const front = req.files?.front?.[0];
    const side = req.files?.side?.[0];
    if (!front || !side) {
      return res.status(400).json({ error: 'A front and a side photo are needed', code: 'NO_PHOTO' });
    }
    const metadata = parseScanMetadata(req.body.metadata);
    const lang = String(req.headers['accept-language'] || '').toLowerCase();
    const data = await analyseBodyScan({ front, side, metadata, lang: LANGS.includes(lang) ? lang : 'en' });
    return res.json({ data });
  } catch (err) {
    if (!err.status || err.status >= 500) recordRequestError(err, req);
    return res.status(err.status || 500).json({ error: err.status ? err.message : 'Server error', code: err.code });
  }
};
