// Shared upload caps (plan section 12, M6 zip security). Both the plain
// multipart file-size/files limits (passed to @fastify/multipart's own
// `limits` option in index.js) and the zip-extraction caps in
// routes/upload.js use these same two numbers, so "too big"/"too many"
// means the same thing everywhere in the upload path.

export const MAX_UPLOAD_BYTES = 200 * 1024 * 1024; // 200MB
export const MAX_UPLOAD_FILES = 2000;
