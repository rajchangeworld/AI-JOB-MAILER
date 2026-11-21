import mongoose from 'mongoose';
import multer from 'multer';
import { env } from '../config/env.js';
import { ApiError } from '../utils/http.js';

export function notFound(req, _res, next) {
  next(ApiError.notFound(`Route not found: ${req.method} ${req.originalUrl}`));
}

const MULTER_MESSAGES = {
  LIMIT_FILE_SIZE: 'Resume must be smaller than 5 MB',
  LIMIT_FILE_COUNT: 'Only one resume file at a time',
  LIMIT_UNEXPECTED_FILE: 'Upload the PDF in the "resume" field',
  LIMIT_FIELD_VALUE: 'One of the fields is too long',
};

/** Every error becomes { message, details? } with the right status. */
// eslint-disable-next-line no-unused-vars
export function errorHandler(err, req, res, _next) {
  let status = 500;
  let message = 'Something went wrong — please try again';
  let details;

  if (err instanceof ApiError) {
    ({ status, message, details } = err);
  } else if (err instanceof multer.MulterError) {
    status = 400;
    message = MULTER_MESSAGES[err.code] || err.message;
    details = { resume: message };
  } else if (err?.code === 11000) {
    status = 409;
    const field = Object.keys(err.keyValue || err.keyPattern || {})[0];
    message = field === 'email' ? 'This email is already registered — please log in' : 'Already exists';
    if (field) details = { [field]: message };
  } else if (err instanceof mongoose.Error.ValidationError) {
    status = 400;
    message = 'Please fix the highlighted fields';
    details = Object.fromEntries(Object.entries(err.errors).map(([path, e]) => [path, e.message]));
  } else if (err instanceof mongoose.Error.CastError) {
    status = 400;
    message = `Invalid value for ${err.path}`;
  } else if (err?.type === 'entity.parse.failed') {
    status = 400;
    message = 'Request body is not valid JSON';
  } else if (err?.type === 'entity.too.large') {
    status = 413;
    message = 'Request body is too large';
  }

  if (status >= 500 && err instanceof ApiError) {
    // deliberate 5xx (e.g. 503 "AI off" / daily AI limit): one line, no stack
    console.warn(`⚠ ${req.method} ${req.originalUrl} → ${status} ${message}`);
  } else if (status >= 500) {
    console.error(`✖ ${req.method} ${req.originalUrl}\n`, err);
    if (!env.isProd && err?.message) message = err.message; // hidden in production
  }

  res.status(status).json(details ? { message, details } : { message });
}
