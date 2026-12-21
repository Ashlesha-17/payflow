export class AppError extends Error {
  constructor(
    message: string,
    public statusCode: number,
    public code: string
  ) {
    super(message);
    this.name = this.constructor.name;
  }
}

export class ValidationError extends AppError {
  constructor(message: string) {
    super(message, 400, "VALIDATION_ERROR");
  }
}

export class NotFoundError extends AppError {
  constructor(message: string) {
    super(message, 404, "NOT_FOUND");
  }
}

export class InsufficientFundsError extends AppError {
  constructor() {
    super("Insufficient funds", 422, "INSUFFICIENT_FUNDS");
  }
}

export class IdempotencyKeyReusedError extends AppError {
  constructor() {
    super(
      "This Idempotency-Key was already used with a different request",
      422,
      "IDEMPOTENCY_KEY_REUSED"
    );
  }
}

export class UnauthorizedError extends AppError {
  constructor() {
    super("Missing or invalid API key", 401, "UNAUTHORIZED");
  }
}

export class ForbiddenError extends AppError {
  constructor() {
    super("You do not have permission to do this", 403, "FORBIDDEN");
  }
}