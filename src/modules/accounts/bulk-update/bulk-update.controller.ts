import type { Response } from 'express';
import type { AuthedRequest } from '../../auth/auth.middleware.js';
import { bulkUpdateService } from './bulk-update.service.js';

export const bulkUpdateController = {
  async upload(req: AuthedRequest, res: Response) {
    if (!req.user) {
      res.status(401).json({ error: 'Unauthenticated' });
      return;
    }
    const file = (req as AuthedRequest & { file?: { buffer: Buffer } }).file;
    if (!file) {
      res.status(400).json({ error: 'No file uploaded (field name must be "file")' });
      return;
    }
    try {
      // The uploader owns every row this writes — the audit log names them,
      // not "the system".
      const summary = await bulkUpdateService.applyWorkbook(file.buffer, {
        id: req.user.id,
        ipAddress: req.ip ?? null,
        userAgent: req.get('user-agent') ?? null,
      });
      res.status(200).json(summary);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Bulk update failed',
      });
    }
  },
};
