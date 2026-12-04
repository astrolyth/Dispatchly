import { Router } from 'express';
import { requireAuth } from '../middleware/auth.ts';
import { guardIdParams } from '../middleware/idParams.ts';
import { deleteAttachment, downloadAttachment } from '../controllers/attachmentController.ts';

// Ticket attachments by id; the controller checks ticket visibility on every request.
const router = Router();
guardIdParams(router);
router.use(requireAuth);

router.get('/:id/download', downloadAttachment);
router.delete('/:id', deleteAttachment);

export default router;
