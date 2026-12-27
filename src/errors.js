/** An error whose message, translated, is safe and useful to show to the person using the web. */
export class UserError extends Error {
  constructor(message, { params = {}, status = 400 } = {}) {
    super(message);
    this.params = params;
    this.status = status;
  }
}

export const notFound = () => new UserError('We could not find this page.', { status: 404 });
