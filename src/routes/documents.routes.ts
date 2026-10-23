import  {Router} from 'express';
import {requireAuth} from '../middleware/requireAuth.js';
import {listDocuments} from "../controllers/documents.controller.js";

const router = Router();

router.get("/",requireAuth,listDocuments);
export default router;
