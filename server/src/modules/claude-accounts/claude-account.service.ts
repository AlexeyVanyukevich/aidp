import { ConflictError, NotFoundError, ValidationError } from '../../shared/errors.js'
import { encryptSecret } from '../github/secrets.js'
import {
  ClaudeAccountRepository,
  isTakenAccountName,
  type AccountView,
} from './claude-account.repository.js'

/** Why the token of a Claude account cannot be given. */
export function checkToken(given: string): string {
  const token = given.trim()
  if (token.length === 0 || token.length > 1000 || /\s/.test(token)) {
    throw new ValidationError('The token must be 1 to 1000 characters with no whitespace', {
      field: 'token',
    })
  }
  return token
}

export class ClaudeAccountService {
  constructor(
    private readonly repository: ClaudeAccountRepository,
    /** Unset, no token can be saved. */
    private readonly secretsKey: Buffer | undefined,
  ) {}

  list(): Promise<AccountView[]> {
    return this.repository.list()
  }

  async add(givenName: string, givenToken: string): Promise<AccountView> {
    const name = givenName.trim()
    if (name.length === 0 || name.length > 60) {
      throw new ValidationError('The name must be 1 to 60 characters', { field: 'name' })
    }
    const token = checkToken(givenToken)
    const key = this.key()
    let id: string
    try {
      id = await this.repository.add(name, encryptSecret(token, key))
    } catch (error) {
      if (!isTakenAccountName(error)) throw error
      throw new ValidationError(`An account is already named ${name}`, {
        field: 'name',
        reason: 'taken',
      })
    }
    const view = await this.repository.get(id)
    if (view === undefined) throw new NotFoundError('No such account')
    return view
  }

  async replaceToken(id: string, givenToken: string): Promise<void> {
    const token = checkToken(givenToken)
    const key = this.key()
    if (!(await this.repository.replaceToken(id, encryptSecret(token, key)))) {
      throw new NotFoundError('No such account')
    }
  }

  async remove(id: string): Promise<void> {
    const account = await this.repository.get(id)
    if (account === undefined) throw new NotFoundError('No such account')
    if (account.projects.length > 0) {
      throw new ConflictError(`${account.name} is used by ${account.projects.join(', ')}`, {
        reason: 'in_use',
        projects: account.projects,
      })
    }
    try {
      await this.repository.remove(id)
    } catch (error) {
      // A project took it between the read and the delete: the database refuses.
      if ((error as { code?: string }).code !== '23503') throw error
      const now = await this.repository.get(id)
      throw new ConflictError(`${account.name} is in use`, {
        reason: 'in_use',
        projects: now?.projects ?? [],
      })
    }
  }

  private key(): Buffer {
    if (this.secretsKey === undefined) {
      throw new ConflictError('No token can be saved: SECRETS_KEY is not set', {
        reason: 'no_secrets_key',
      })
    }
    return this.secretsKey
  }
}
