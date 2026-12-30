import { Router } from 'express';
import { degradationsController } from './degradations.controller.js';
import { requireAuth } from '../auth/auth.middleware.js';

export const degradationsRouter = Router();
degradationsRouter.use(requireAuth);
degradationsRouter.get('/', degradationsController.list);
degradationsRouter.get('/:fmsId', degradationsController.detail);
