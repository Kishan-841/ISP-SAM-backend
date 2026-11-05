import { Router } from 'express';
import { leadsController } from './leads.controller.js';
import { mspLeadsController } from './msp-leads.controller.js';
import { requireAuth } from '../auth/auth.middleware.js';

export const leadsRouter = Router();
leadsRouter.use(requireAuth);

// Populate the dropdown on /create-lead.
leadsRouter.get('/bdms', leadsController.listBdms);

// Submit the form.
leadsRouter.post('/', leadsController.create);

// "Leads I created" history widget — raw dispatch rows.
leadsRouter.get('/dispatches', leadsController.listDispatches);

// "My Leads" page — dispatch rows joined with current CRM owner + stage.
leadsRouter.get('/my', leadsController.listMyLeads);

// MSP leads — the same page raises these, but they go to the MSP CRM (a
// different product) and their TL does the assigning, so they get their own
// endpoints rather than a mode flag on the ILL ones.
leadsRouter.post('/msp', mspLeadsController.create);
leadsRouter.get('/msp', mspLeadsController.list);
// "Refresh status" — the sweep runs every 5 minutes, this is the manual nudge.
leadsRouter.post('/msp/sync', mspLeadsController.sync);
