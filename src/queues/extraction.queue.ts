import {Queue} from "bullmq";
import { redisConnection } from "../lib/redis.ts";

export const EXTRACTION_QUEUE_NAME = "document-extraction";

export interface ExtractionJobData{
    documentId : string;
    organizationId : string;
}

export const extractionQueue = new Queue<ExtractionJobData>(
    EXTRACTION_QUEUE_NAME,
    {
        connection: redisConnection,
        defaultJobOptions: {
            attempts:3,
            backoff:{
                type :"exponential",
                delay:2000,
            },
            removeOnComplete:100,
            removeOnFail:500,
        },
    },
);