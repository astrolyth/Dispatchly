import { Router } from 'express';
import { inboundEmail } from '../controllers/emailController.ts';

const router = Router();

// No auth — this is a webhook endpoint
router.post('/inbound', inboundEmail);

export default router;
