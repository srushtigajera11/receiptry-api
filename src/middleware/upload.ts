import type { Request, Response, NextFunction } from "express";
import multer from "multer";

export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MB

// Keeps the file in memory (≤ 10 MB) so we can check its bytes and hash it
// before anything is written to storage.
const parser = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 5 },
}).single("file");

// Parses a single multipart field named "file" and turns multer's errors into
// the API's standard error shape.
export function uploadSingleFile(req: Request, res: Response, next: NextFunction) {
  parser(req, res, (error: unknown) => {
    if (!error) return next();

    if (error instanceof multer.MulterError) {
      if (error.code === "LIMIT_FILE_SIZE") {
        return res.status(413).json({
          error: { code: "FILE_TOO_LARGE", message: "Files can be at most 10 MB." },
        });
      }
      return res.status(400).json({
        error: { code: "INVALID_UPLOAD", message: "Send exactly one file in a field named \"file\"." },
      });
    }

    return next(error);
  });
}
