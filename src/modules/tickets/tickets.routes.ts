import { Router } from 'express';
import { ticketsController } from './tickets.controller.js';
import { requireAuth, requireRole } from '../auth/auth.middleware.js';

export const ticketsRouter = Router();
ticketsRouter.use(requireAuth);
ticketsRouter.get('/', ticketsController.list);
// Declared before '/:accountId'-shaped routes would be, so "sync" can never
// be read as an account id.
ticketsRouter.post('/sync', requireRole('ADMIN'), ticketsController.sync);
ticketsRouter.get('/account/:accountId', ticketsController.forAccount);
// Last: a bare segment here is a complaint number, so it must not shadow
// '/sync' or '/account/...'.
ticketsRouter.get('/:complaintNo', ticketsController.detail);
