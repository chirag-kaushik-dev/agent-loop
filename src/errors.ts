/** The run never started: auth, config, or environment. Exit code 1. */
export class StartupError extends Error {
  readonly isRetryable: boolean;

  constructor(message: string, isRetryable = false) {
    super(message);
    this.name = "StartupError";
    this.isRetryable = isRetryable;
  }
}

/** The run started and then failed, or the reviewer never returned valid JSON. Exit code 2. */
export class RunFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RunFailure";
  }
}
