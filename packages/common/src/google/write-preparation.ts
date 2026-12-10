import type { GoogleError } from "./catalog.js";

/** A preparation refusal, before a transport dispatch. */
export class GooglePreparationError extends Error {
  constructor(readonly error: GoogleError) {
    super(error.message);
    this.name = "GooglePreparationError";
  }
}
