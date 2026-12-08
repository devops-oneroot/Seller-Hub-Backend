// Lets route handlers be async: any thrown error becomes a JSON 500 instead of crashing the request.
export const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

export function errorHandler(err, req, res, next) { // eslint-disable-line no-unused-vars
  console.error(`[${req.method} ${req.originalUrl}]`, err.message);
  res.status(err.status || 500).json({ error: err.message });
}
