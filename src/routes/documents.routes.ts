import  {Router} from 'express';
import {requireAuth} from '../middleware/requireAuth.ts';
import {uploadSingleFile} from '../middleware/upload.ts';
import {completeUpload, createUploadSession} from "../controllers/uploads.controller.ts";
import {getDocument, getDocumentFile, getDocumentPage, listDocuments, processDocument, uploadDocument} from "../controllers/documents.controller.ts";
import {approveExpenseRecord, updateExpenseRecord} from "../controllers/expenses.controller.ts";
import {archiveDocument, deleteDocument, dismissDuplicates, raiseDispute, reopenDocument, resolveDispute, restoreDocument} from "../controllers/workflow.controller.ts";

const router = Router();

router.get("/",requireAuth,listDocuments);
// Direct-to-storage uploads: signed PUT URL, then confirm. Declared before /:id routes.
router.post("/uploads",requireAuth,createUploadSession);
router.post("/uploads/complete",requireAuth,completeUpload);
// requireAuth runs first so anonymous uploads are rejected before any bytes are parsed
router.patch("/:id/record", requireAuth, updateExpenseRecord);
router.post("/:id/approve", requireAuth, approveExpenseRecord);
router.post("/:id/archive", requireAuth, archiveDocument);
// Exceptions: disputes with the supplier, duplicates, undoing mistakes
router.post("/:id/disputes", requireAuth, raiseDispute);
router.post("/:id/disputes/resolve", requireAuth, resolveDispute);
router.post("/:id/duplicates/dismiss", requireAuth, dismissDuplicates);
router.post("/:id/restore", requireAuth, restoreDocument);
router.post("/:id/reopen", requireAuth, reopenDocument);
router.delete("/:id", requireAuth, deleteDocument);
router.post("/",requireAuth,uploadSingleFile,uploadDocument);
router.get("/:id",requireAuth,getDocument);
router.get("/:id/file",requireAuth,getDocumentFile);
router.get("/:id/pages/:page",requireAuth,getDocumentPage);
router.post("/:id/process",requireAuth,processDocument);

export default router;
