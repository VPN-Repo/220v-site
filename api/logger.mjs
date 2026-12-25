import pino from "pino";

export const logger = pino({
  // Request diagnostics need the route and status, never browser credentials.
  redact: {
    paths: [
      "req.headers.cookie",
      "req.headers.authorization",
      'req.headers["x-csrf-token"]',
      'res.headers["set-cookie"]',
    ],
    remove: true,
  },
  level:
    process.env.LOG_LEVEL ||
    (process.env.NODE_ENV === "production" ? "info" : "debug"),
});
