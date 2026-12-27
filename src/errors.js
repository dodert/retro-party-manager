/** An error whose message is safe and useful to show to the person using the web. */
export class UserError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export const notFound = () => new UserError('No hemos encontrado esta página.', 404);
