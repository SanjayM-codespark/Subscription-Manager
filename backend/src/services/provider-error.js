export class ProviderError extends Error {
  /** permanent errors are never retried */
  constructor(message, { permanent = false } = {}) {
    super(message);
    this.permanent = permanent;
  }
}
