import  {Router} from 'express';
import {requireAuth} from '../middleware/requireAuth.ts';
import {uploadSingleFile} from '../middleware/upload.ts';
import {getDocumentFile, listDocuments, uploadDocument} from "../controllers/documents.controller.ts";

const router = Router();

router.get("/",requireAuth,listDocuments);
// requireAuth runs first so anonymous uploads are rejected before any bytes are parsed
router.post("/",requireAuth,uploadSingleFile,uploadDocument);
router.get("/:id/file",requireAuth,getDocumentFile);
export default router;
