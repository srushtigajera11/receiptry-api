import  {Router} from 'express';
import {requireAuth} from '../middleware/requireAuth.ts';
import {uploadSingleFile} from '../middleware/upload.ts';
import {getDocument, getDocumentFile, listDocuments, processDocument, uploadDocument , updateExpenseRecord,approveExpenseRecord,archiveDocument} from "../controllers/documents.controller.ts";

const router = Router();

router.get("/",requireAuth,listDocuments);
// requireAuth runs first so anonymous uploads are rejected before any bytes are parsed
router.patch("/:id/record", requireAuth, updateExpenseRecord);
router.post("/:id/approve", requireAuth, approveExpenseRecord);
router.post("/:id/archive", requireAuth, archiveDocument);
router.post("/",requireAuth,uploadSingleFile,uploadDocument);
router.get("/:id",requireAuth,getDocument);
router.get("/:id/file",requireAuth,getDocumentFile);
router.post("/:id/process",requireAuth,processDocument);

export default router;
