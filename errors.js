export class WalletBalanceError extends Error {
  constructor(message, { cause, details } = {}) {
    super(message, { cause });
    this.name = 'WalletBalanceError';
    this.code = 'WalletBalanceError';
    this.details = details;
  }
}

export class AaveQueryError extends Error {
  constructor(message, { cause, details } = {}) {
    super(message, { cause });
    this.name = 'AaveQueryError';
    this.code = 'AaveQueryError';
    this.details = details;
  }
}
