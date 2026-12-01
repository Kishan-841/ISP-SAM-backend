import type { Response } from 'express';
import type { AuthedRequest } from '../../auth/auth.middleware.js';
import { exportAccounts, exportFilename } from './export.service.js';

export const exportController = {
  async download(req: AuthedRequest, res: Response) {
    if (!req.user) {
      res.status(401).json({ error: 'Unauthenticated' });
      return;
    }
    try {
      const buffer = await exportAccounts({
        requesterId: req.user.id,
        filters: {
          kittyType: typeof req.query.kittyType === 'string' ? req.query.kittyType : undefined,
          owner: typeof req.query.owner === 'string' ? req.query.owner : undefined,
          status: typeof req.query.status === 'string' ? req.query.status : undefined,
        },
      });
      res
        .status(200)
        .set({
          'Content-Type':
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          'Content-Disposition': `attachment; filename="${exportFilename()}"`,
          'Content-Length': String(buffer.byteLength),
          // The sheet is a point-in-time snapshot of live data — never let a
          // proxy or the browser hand back yesterday's download.
          'Cache-Control': 'no-store',
        })
        .send(buffer);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Export failed',
      });
    }
  },
};
