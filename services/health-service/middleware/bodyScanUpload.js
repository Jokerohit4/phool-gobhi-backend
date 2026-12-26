import multer from 'multer';
import { recordRequestError } from '../utils/logger.js';

// A front and a side JPEG, held in memory only. The app shrinks them first.
const MAX_BYTES = 5 * 1024 * 1024;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_BYTES, files: 2, fields: 2, fieldSize: 4096 },
  fileFilter: (_req, file, cb) => {
    if (['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)) return cb(null, true);
    cb(Object.assign(new Error('That image type is not accepted'), { status: 400 }));
  },
}).fields([{ name: 'front', maxCount: 1 }, { name: 'side', maxCount: 1 }]);

export function uploadBodyScanMiddleware(req, res, next) {
  upload(req, res, (err) => {
    if (!err) return next();
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ error: 'Each photo must be under 5 MB', code: 'FILE_TOO_LARGE' });
    }
    if (err.status || err instanceof multer.MulterError) {
      return res.status(400).json({ error: err.message, code: 'FILE_REJECTED' });
    }
    recordRequestError(err, req);
    return res.status(500).json({ error: 'Upload failed', code: 'UPLOAD_FAILED' });
  });
}
