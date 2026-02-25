const multer = require("multer");
const { badRequest } = require("../utils/apiResponse");

// ── Allowed types ─────────────────────────────────────────────────────────────

const ALLOWED_IMAGE_TYPES = ["image/jpeg", "image/png", "image/gif", "image/webp"];
const ALLOWED_FILE_TYPES = [
  "application/pdf",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "text/plain",
  "text/csv",
];
const ALL_ALLOWED = [...ALLOWED_IMAGE_TYPES, ...ALLOWED_FILE_TYPES];

// Max sizes
const MAX_IMAGE_SIZE = 5 * 1024 * 1024;  // 5 MB
const MAX_FILE_SIZE  = 10 * 1024 * 1024; // 10 MB

// ── Storage: memory (we stream buffer to Cloudinary, nothing hits disk) ───────

const storage = multer.memoryStorage();

// ── Filter function ───────────────────────────────────────────────────────────

const fileFilter = (req, file, cb) => {
  if (!ALL_ALLOWED.includes(file.mimetype)) {
    return cb(new Error(`File type '${file.mimetype}' is not allowed`), false);
  }
  cb(null, true);
};

// ── Export configured instances ───────────────────────────────────────────────

// Single file upload — used on the upload endpoint
const uploadSingle = multer({
  storage,
  fileFilter,
  limits: { fileSize: MAX_FILE_SIZE },
}).single("file");

// Wrap multer in a promise so controllers can await it cleanly
const runUpload = (req, res) =>
  new Promise((resolve, reject) => {
    uploadSingle(req, res, (err) => {
      if (err) return reject(err);
      resolve();
    });
  });

module.exports = {
  runUpload,
  ALLOWED_IMAGE_TYPES,
  ALLOWED_FILE_TYPES,
  MAX_IMAGE_SIZE,
  MAX_FILE_SIZE,
};
