const cloudinary = require("../config/cloudinary");
const { Readable } = require("stream");
const { ALLOWED_IMAGE_TYPES } = require("../middleware/upload.middleware");

/**
 * Upload a file buffer to Cloudinary via a readable stream.
 * Returns the Cloudinary upload result.
 *
 * @param {Buffer} buffer     - File buffer from multer memory storage
 * @param {string} mimetype   - MIME type of the file
 * @param {string} tenantId   - Used to organise files in Cloudinary folders
 * @param {string} originalName - Original file name (for display only)
 */
const uploadToCloudinary = (buffer, mimetype, tenantId, originalName) => {
  return new Promise((resolve, reject) => {
    const isImage = ALLOWED_IMAGE_TYPES.includes(mimetype);

    const uploadOptions = {
      folder: `chatflow/${tenantId}/${isImage ? "images" : "files"}`,
      resource_type: isImage ? "image" : "raw",
      use_filename: false,      // use Cloudinary's auto-generated public_id
      unique_filename: true,
      overwrite: false,
      // For images: auto-quality optimisation
      ...(isImage && {
        quality: "auto",
        fetch_format: "auto",
      }),
    };

    const uploadStream = cloudinary.uploader.upload_stream(
      uploadOptions,
      (error, result) => {
        if (error) return reject(error);
        resolve(result);
      }
    );

    // Pipe the buffer into the upload stream
    const readableStream = new Readable();
    readableStream.push(buffer);
    readableStream.push(null);
    readableStream.pipe(uploadStream);
  });
};

/**
 * Delete a file from Cloudinary by its public_id.
 *
 * @param {string} publicId   - Cloudinary public_id
 * @param {string} mimetype   - Used to determine resource_type
 */
const deleteFromCloudinary = async (publicId, mimetype) => {
  const isImage = ALLOWED_IMAGE_TYPES.includes(mimetype);
  return cloudinary.uploader.destroy(publicId, {
    resource_type: isImage ? "image" : "raw",
  });
};

module.exports = { uploadToCloudinary, deleteFromCloudinary };
