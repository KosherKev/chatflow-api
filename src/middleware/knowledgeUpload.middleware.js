const multer = require("multer");

// Knowledge files (AI plan A1): .txt / .md / .csv only, memory storage, 1 MB.
// Checked by extension (browsers send inconsistent MIME types for .md/.csv) and
// then strictly decoded as UTF-8 in the controller, so a renamed binary is refused.
const ALLOWED_EXT = [".txt", ".md", ".markdown", ".csv"];
const MAX_BYTES = 1024 * 1024;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_BYTES, files: 1 },
  fileFilter: (req, file, cb) => {
    const name = String(file.originalname || "").toLowerCase();
    if (!ALLOWED_EXT.some((e) => name.endsWith(e))) {
      return cb(Object.assign(new Error("Only .txt, .md and .csv files are supported."), { code: "BAD_FILE_TYPE" }), false);
    }
    cb(null, true);
  },
});

const knowledgeFile = (req, res, next) =>
  upload.single("file")(req, res, (err) => {
    if (!err) return next();
    const tooBig = err.code === "LIMIT_FILE_SIZE";
    return res.status(tooBig ? 413 : 400).json({
      status: "error",
      code: tooBig ? "TOO_LARGE" : err.code || "UPLOAD_ERROR",
      message: tooBig ? "That file is too large (limit 1 MB)." : err.message,
    });
  });

module.exports = { knowledgeFile };
