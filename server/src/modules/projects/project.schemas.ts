import { Type } from 'typebox'
import { NonBlankString, Uuid } from '../../shared/schemas.js'
import { BATCH_SUGGESTS } from '../../shared/vocabulary.js'

const SetupCommand = Type.Union([Type.String({ maxLength: 500 }), Type.Null()])

export const CreateProjectBody = Type.Object(
  {
    key: Type.String({ pattern: '^[A-Z][A-Z0-9]{1,9}$' }),
    name: NonBlankString({ maxLength: 100 }),
    // Absolute by the rules of the server's OS, which the service checks, naming the reason.
    // Omitted: the board keeps the clone.
    repo_path: Type.Optional(Type.String({ minLength: 1, maxLength: 1000 })),
    github_repo: Type.String({ pattern: '^[^/\\s]+/[^/\\s]+$', maxLength: 200 }),
    base_branch: NonBlankString({ maxLength: 200 }),
    setup_command: Type.Optional(SetupCommand),
  },
  { additionalProperties: false },
)

export const UpdateProjectBody = Type.Object(
  {
    setup_command: Type.Optional(SetupCommand),
    batch_suggest: Type.Optional(Type.Union(BATCH_SUGGESTS.map((value) => Type.Literal(value)))),
    run_limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })),
    test_timeout_seconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 86400 })),
    // Null: the board's default image. No space, and no leading dash a docker command would take
    // as a flag.
    run_image: Type.Optional(
      Type.Union([Type.String({ maxLength: 300, pattern: '^[^\\s-][^\\s]*$' }), Type.Null()]),
    ),
    // Each name, and how many, are checked in the service so a refusal names the name.
    container_env: Type.Optional(Type.Array(Type.String({ maxLength: 200 }), { maxItems: 200 })),
    // Checked in the service: `account` needs an account's id, `machine` takes none.
    claude_signin: Type.Optional(Type.Union([Type.Literal('machine'), Type.Literal('account')])),
    claude_account_id: Type.Optional(Uuid),
    // Null: switch to the clone the board keeps.
    repo_path: Type.Optional(
      Type.Union([Type.String({ minLength: 1, maxLength: 1000 }), Type.Null()]),
    ),
  },
  { additionalProperties: false, minProperties: 1 },
)

export const ProjectKeyParams = Type.Object({ key: Type.String() })

// Trimmed, then 1 to 255 characters: the service checks, after trimming.
export const GithubTokenBody = Type.Object(
  { token: Type.String() },
  { additionalProperties: false },
)

// Blankness and length are checked in the service so a refusal names the field.
export const StartBody = Type.Object(
  { description_md: Type.String() },
  { additionalProperties: false },
)

export const LinkBody = Type.Object(
  { target: Type.String({ maxLength: 100 }), note: Type.String({ maxLength: 5000 }) },
  { additionalProperties: false },
)

export const LinkParams = Type.Object({ key: Type.String(), target: Type.String() })

// Length and blankness are checked in the service so a refusal names its field.
export const AddTestCommandBody = Type.Object(
  { name: Type.String({ maxLength: 2000 }), command: Type.String({ maxLength: 5000 }) },
  { additionalProperties: false },
)

export const UpdateTestCommandBody = Type.Object(
  {
    name: Type.Optional(Type.String({ maxLength: 2000 })),
    command: Type.Optional(Type.String({ maxLength: 5000 })),
    is_default: Type.Optional(Type.Literal(true)),
  },
  { additionalProperties: false, minProperties: 1 },
)

export const TestCommandParams = Type.Object({ key: Type.String(), id: Uuid })

export const MemberParams = Type.Object({ key: Type.String(), userId: Uuid })

// Blankness and length are checked in the service, after trimming, so a refusal names the field.
export const LessonBody = Type.Object({ text: Type.String() }, { additionalProperties: false })

// The id is checked in the service: anything that is not one names no lesson.
export const LessonParams = Type.Object({ key: Type.String(), id: Type.String() })
