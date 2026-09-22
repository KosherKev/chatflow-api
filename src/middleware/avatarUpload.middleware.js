const multer = require("multer");
const { ALLOWED_IMAGE_TYPES, MAX_IMAGE_SIZE } = require("./upload.middleware");

// Profile picture upload: images only, memory storage (streamed straight to
// Cloudinary, nothing hits disk), single field "file" — same field name the
// message-attachment upload uses, so both clients share one convention.
const uploadSingle = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_IMAGE_SIZE, files: 1 },
  fileFilter: (req, file, cb) => {
    if (!ALLOWED_IMAGE_TYPES.includes(file.mimetype)) {
      return cb(
        Object.assign(new Error("Only JPEG, PNG, GIF or WEBP images are supported."), {
          code: "BAD_FILE_TYPE",
        }),
        false
      );
    }
    cb(null, true);
  },
}).single("file");

// Wrap multer in a promise so controllers can await it and return JSON errors
// instead of multer's default HTML/plaintext error page.
const runAvatarUpload = (req, res) =>
  new Promise((resolve, reject) => {
    uploadSingle(req, res, (err) => (err ? reject(err) : resolve()));
  });

module.exports = { runAvatarUpload };
