/**
 * Standard API response wrapper
 * Ensures all responses follow a consistent structure
 */

const success = (res, data = {}, message = "Success", statusCode = 200) => {
  return res.status(statusCode).json({
    status: "success",
    message,
    data,
  });
};

const created = (res, data = {}, message = "Created successfully") => {
  return res.status(201).json({
    status: "success",
    message,
    data,
  });
};

const error = (res, message = "Something went wrong", statusCode = 500, errors = null) => {
  const response = {
    status: "error",
    message,
  };
  if (errors) response.errors = errors;
  return res.status(statusCode).json(response);
};

const unauthorized = (res, message = "Unauthorized") => {
  return res.status(401).json({
    status: "error",
    message,
  });
};

const forbidden = (res, message = "Forbidden") => {
  return res.status(403).json({
    status: "error",
    message,
  });
};

const notFound = (res, message = "Resource not found") => {
  return res.status(404).json({
    status: "error",
    message,
  });
};

const badRequest = (res, message = "Bad request", errors = null) => {
  const response = {
    status: "error",
    message,
  };
  if (errors) response.errors = errors;
  return res.status(400).json(response);
};

module.exports = { success, created, error, unauthorized, forbidden, notFound, badRequest };
