// Errors the caller can act on. Anything else is a bug and becomes a generic 500.
export const fail = (status, message) => Object.assign(new Error(message), { status });
