import  {Router} from 'express';
import {requireAuth} from '../middleware/requireAuth.js';
import {uploadSingleFile} from '../middleware/upload.js';
import {getDocumentFile, listDocuments, uploadDocument} from "../controllers/documents.controller.js";

const router = Router();

router.get("/",requireAuth,listDocuments);
// requireAuth runs first so anonymous uploads are rejected before any bytes are parsed
router.post("/",requireAuth,uploadSingleFile,uploadDocument);
router.get("/:id/file",requireAuth,getDocumentFile);
export default router;
