import { AppError } from "../../errors";

// The bank answered and said no (for example, insufficient funds).
// This is a normal business answer, not a sign the bank is unhealthy.
export class ProviderDeclinedError extends AppError {
  constructor(message = "The bank declined the transaction") {
    super(message, 422, "PROVIDER_DECLINED");
  }
}

// The bank answered with an error: it did NOT process the request.
export class ProviderUnavailableError extends AppError {
  constructor(message = "The bank is unavailable") {
    super(message, 503, "PROVIDER_UNAVAILABLE");
  }
}