<!-- Managed by loom init 0.23.0. sha256:50790a0e6af9f17321b665dd3244cba6a0ed6b6c4dd83592032122ff778977b8 -->

# Results and failures

This reference covers what a Command hands its consumer: a declared result when it succeeds, and a failure class when it does not.

## Declare a result when the output is data

Declare `result<Value>()` or `rows<Row>()` when a script or an agent reads what the Command produces, such as a list, a record, or a computed value. Write through the semantic lanes (`out.info`, `out.success`, `out.warn`) when the Command reports on its work. A Command that only changes something, such as a deploy, declares no result and ends with `out.success`.

A result is one declaration that every projection reads, so declaring it is what makes the Command usable by machines:

- The [formatter](https://github.com/dbtlr/loomcli/blob/typescript/v0.23.0/docs/plugins/format.md) adds `--format` to every Command that declares a result, and the `json` and `jsonl` views to a record that lacks them. Under `rows()` its `jsonl` is the row view `jsonlRows()`. It adds `--fields` only where it appended at least one of those views, and `--fields` selects top-level keys of the json and jsonl output the formatter appended. A field the output lacks is a warning on stderr with exit code 0, because the action has already run. A Command, a global option, or a plugin that declares its own `fields` beside the formatter's fails the build. Rename it, under [Selecting fields](https://github.com/dbtlr/loomcli/blob/typescript/v0.23.0/docs/plugins/format.md#selecting-fields).
- A Command whose readers differ by destination names a [piped view](https://github.com/dbtlr/loomcli/blob/typescript/v0.23.0/docs/core/results.md#the-piped-view) beside its default. `.views({}, { piped: 'json' })` renders the default view at a terminal and `json`, the view the formatter appends, when stdout is not a terminal, which includes a pipe, a file, and a captured `invoke` call. A view that `--format` or an `invoke` call's `view` selects still wins in every destination. `--format`'s help then names both views. A failed run keeps the declared default's failure form, so a run that prints JSON in a pipe through its piped view writes the failure's text on stderr.
- The [manifest](https://github.com/dbtlr/loomcli/blob/typescript/v0.23.0/docs/plugins/manifest.md) publishes the view names, the piped view, and the [media type](https://github.com/dbtlr/loomcli/blob/typescript/v0.23.0/docs/core/results.md#media-types) of each view.
- An [MCP tool](https://github.com/dbtlr/loomcli/blob/typescript/v0.23.0/docs/plugins/mcp.md) call renders what the Command prints off a terminal, its piped view, or the view `mcpCommand({ view })` names. It sends that output as structured content only when the view declares `application/json`; otherwise the agent receives plain text. To give agents JSON, name `view: 'json'` in `mcpCommand` or a JSON piped view, and shape it with `json({ map })`. Without the formatter installed, list `json: json()` from `@loomcli/plugins/format` yourself.
- [`invoke`](https://github.com/dbtlr/loomcli/blob/typescript/v0.23.0/docs/core/invocation.md#invocation-by-name) captures the rendered result as the outcome's `output`.

Keep these invariants:

- Emit the result once, through `out.results`, before the action returns. The action's return value is not the result: core ignores it. A return without the call, or a second call, fails the run with `ResultError`, exit 1, under [Emitting a result](https://github.com/dbtlr/loomcli/blob/typescript/v0.23.0/docs/core/results.md#emitting-a-result).
- On a Command that declares a result, stdout carries the result and nothing else. The action's `out.print` and `out.render` write to stderr, as [Stdout belongs to the result](https://github.com/dbtlr/loomcli/blob/typescript/v0.23.0/docs/core/results.md#stdout-belongs-to-the-result) states.
- Under `rows<Row>()`, pass any iterable or async iterable. A row view writes each row as it arrives; a whole view, `json()` included, waits for the whole sequence. Under the formatter, `--format jsonl` on a `rows()` Command writes each line as its row arrives, so a run that fails partway leaves the earlier rows on stdout. A Command whose JSON Lines output must be all or nothing declares `jsonl: jsonl()` in its `views`. Declaring it opts that view out of `--fields`, which still applies to a `json` view the formatter appends, so shape the declared view's fields yourself through its `map`.
- Write through `out`, never through `console.log` or `process.stdout`, and never call `process.exit()`. Under `invoke` and an MCP tool call the run's streams are capture sinks, so a direct write to the process misses the capture, and in the MCP server it corrupts the protocol stream.
- State the row type on a pack view factory that you hoist out of the `views` record, `table<Row>({ … })`, or its columns go unchecked.

## Fail by throwing a failure class

Reporting an error does not fail the run: `out.error` writes its message and the run goes on. To fail, throw. Core reads the exit code from the thrown failure's class, so never set `process.exitCode`. An action that returns still fails when it emitted no declared result, when a write to a destination fails, or when a provided value's close throws, and a cancelled run resolves its cancellation code, such as 130 for Ctrl-C.

Choose the base by who must act:

- **`FatalError`**: the application could not do what was asked. It exits 1 unless the subclass declares another code, and its default text is the message, then each hint, with no application name. `out.fatal(message)` throws a plain one.
- **A `UsageError` subclass**: the invocation is wrong in a way no validator could see. It exits 2, and core opens each line with the application name.
- **A validator**: a rule over one input's value belongs in `validate`, not in the action. Returned issues report as an `InputError`, exit 2, before the action runs, beside every other problem, under [Issues and validator failures](https://github.com/dbtlr/loomcli/blob/typescript/v0.23.0/docs/core/validation.md#issues-and-validator-failures). An action throws `InputError` itself only for a rule over a whole list of values, and builds the failure for an omitted input with `missingInputError`, under [Interaction](https://github.com/dbtlr/loomcli/blob/typescript/v0.23.0/docs/core/interaction.md).

Declare one class for each failure a reader must tell apart:

- `static override readonly code` is the [failure code](https://github.com/dbtlr/loomcli/blob/typescript/v0.23.0/docs/core/failures.md#failure-codes) a machine reader branches on. It is kebab-case. Core checks it each time an instance is constructed, not when the class is declared, and a code outside the grammar makes that construction throw a `DeclarationError` in place of the failure. The failure form, `invoke`'s outcome, a failure encoder, and an MCP tool error all carry it.
- `static override readonly exitCode` is its [declared exit code](https://github.com/dbtlr/loomcli/blob/typescript/v0.23.0/docs/core/failures.md#declared-exit-codes), from 1 through 125. Use the `EX_*` constants core exports. Annotate the field as `FailureExitCode` (or `code` as `string`) when a subclass of your class declares another value.
- Facts a view or a script reads are `readonly` fields on the instance, not text to parse.
- List the classes each Command can raise in the `failures` of its `manifestCommand` value, one entry `{ failure: InvalidJsonError, meaning: "The document is not valid JSON." }` for each, with a one-line meaning, under [Manifest failures](https://github.com/dbtlr/loomcli/blob/typescript/v0.23.0/docs/plugins/manifest.md#manifest-failures), so an agent reads what each code means before it runs the Command.

A `FatalError`'s message is marked text that core does not escape. Pass each raw value you interpolate, such as a path the operator supplied, through `escapeControlCharacters`, which `@loomcli/core` exports, so no control character or bidirectional control reaches the terminal, as rule 5 of [Failure message voice](https://github.com/dbtlr/loomcli/blob/typescript/v0.23.0/docs/core/failures.md#failure-message-voice) requires. Then pass it through `style.escape`, so its markup displays as written; `@loomcli/core` exports `style` at module level too. Escape each value where you raise the failure, as `style.escape(escapeControlCharacters(path))` does inside the message you pass to `new FatalError`, never the whole message in a view: a first-party plugin's message wraps a path in a `nowrap` frame, and a view that escapes the message prints that frame's delimiters as text. A `FatalError` view override prints the context's `message` as it is, as [Failure views](https://github.com/dbtlr/loomcli/blob/typescript/v0.23.0/docs/core/failure-views.md#failure-views) shows.

```ts
import { Application, Command, EX_DATAERR } from "@loomcli/core";
import { FatalError, translate } from "@loomcli/core";
import { format } from "@loomcli/plugins/format";
import { table } from "@loomcli/plugins/table";

interface Entry {
  key: string;
  kind: string;
}

export class InvalidJsonError extends FatalError {
  static override readonly code = "invalid-json";
  static override readonly exitCode = EX_DATAERR;

  constructor(options?: ErrorOptions) {
    super("The document is not valid JSON. Correct its syntax.", options);
    this.name = "InvalidJsonError";
  }
}

// JSON.parse throws a SyntaxError for a malformed document.
function invalidJson(error: SyntaxError): InvalidJsonError {
  return new InvalidJsonError({ cause: error });
}

function entriesOf(document: unknown): Entry[] {
  if (typeof document !== "object" || document === null) {
    return [];
  }
  return Object.entries(document).map(([key, value]) => ({
    key,
    kind: typeof value,
  }));
}

export const keys = new Command("keys", {
  description: "List the top-level keys of a JSON document.",
})
  .argument("document", { description: "The JSON text.", required: true })
  .rows<Entry>({ views: { table: table({ columns: ["key", "kind"] }) } })
  .action(async ({ args, out }) => {
    // A malformed document throws here, and the translator answers it.
    const document: unknown = JSON.parse(args.document);
    await out.info("Read the document.");
    await out.results(entriesOf(document));
  });

// format() adds --format json and jsonl.
// When one is selected, it writes a failed run as JSON too.
export const app = new Application("doc", {
  plugins: [format()],
  translators: [translate(SyntaxError, invalidJson)],
}).command(keys);
```

## Translate a foreign throw, and let a defect stay a defect

A [translator](https://github.com/dbtlr/loomcli/blob/typescript/v0.23.0/docs/core/failures.md#translators) turns an error a library or the platform throws into one of your failure classes, so no action repeats the catch. Register it under the Application's `translators`; a plugin that wraps a client ships its own.

- The translator receives the instance typed from its key class and returns a failure, or `undefined` to pass the throw on. Pass `{ cause: error }` to keep the original; core never sets `cause` for you.
- Node's system errors are all `Error` instances told apart by `code`, so key the translation on `Error` and narrow inside it, such as `"code" in error && error.code === "ENOENT"`. The parameter is typed `Error`, which has no `code`, so `error.code` alone does not compile; narrow it, never assert it with `as`.
- The Application's list is consulted before every plugin's, and at each one the whole prototype chain is walked before the next, so your translation keyed on `Error` answers before a plugin's keyed on `SyntaxError`.
- A translator sees the error alone. When the sentence must name something only the call site knows, such as which of several files failed, catch at the call site and throw your class there.
- A throw from an action, a middleware, an input source, a row source, or a write the action awaits reaches the translators. A failure class, a cancellation, and a throw from one of Loom's contracts, such as a validator or a translator, never do.

Every throw no translator answers is a [defect](https://github.com/dbtlr/loomcli/blob/typescript/v0.23.0/docs/glossary.md#failures): an `InternalError` that exits 1. A development build, such as a source run or a run on a default `mockProcess()`, shows the author its Developer Diagnostic. A distributed build shows the operator `<application>: Something went wrong.` with no reason, under [Development builds](https://github.com/dbtlr/loomcli/blob/typescript/v0.23.0/docs/core/release-facts.md#development-builds). Do not wrap every throw in a `FatalError` that quotes `error.message`: the defect then reads as something the operator can fix, prints the engine's text, and loses its diagnostic. Translate only what the operator can act on.

The same holds for the rest of your code. A validator that throws, instead of returning issues, is a `DeclarationError`. A view, a translator, or a hook that throws is a defect. When your code catches a failure and goes on, the outcome is what your code produces, under [The ordinary failure path](https://github.com/dbtlr/loomcli/blob/typescript/v0.23.0/docs/core/failures.md#the-ordinary-failure-path), except that a failed destination write still fails the run.

## Restyle a failure with a failure view

`override(FailureClass, view)` under the Application's `views` replaces how a class renders, typed from its instances. The [failure views](https://github.com/dbtlr/loomcli/blob/typescript/v0.23.0/docs/core/failure-views.md#failure-views) page states the resolution; these are the points an author gets wrong:

- An override for a base class covers every subclass at once, and the Application's overrides win over every plugin's. So `override(UsageError, …)` restyles every exit-2 failure core raises, and it also replaces the [suggestions](https://github.com/dbtlr/loomcli/blob/typescript/v0.23.0/docs/plugins/suggestions.md) plugin's views for an unknown command and an unknown option, which then lose their `Did you mean` sentence. It does not reach a class of your own that declares exit code 2 without extending `UsageError`.
- An option that the routed Command does not take is a `MisplacedOptionError`, not an `UnknownOptionError`, when core can name a Command that takes it, under [An option the routed Command does not take](https://github.com/dbtlr/loomcli/blob/typescript/v0.23.0/docs/core/commands.md#an-option-the-routed-command-does-not-take). Its sentence names those Commands, so add no list of your own. A view or an `onFailure` hook that must cover every option a Command rejects matches both classes.
- The view owns its trailing newline, and it prints `context.hints` itself. An override that ignores them drops the lines plugins add, such as a pointer to `--help`.
- Read `context.invokedBy` before pointing at a command line: under `invoke` and an MCP tool call there is none.
- Print `context.message`, the failure's sentence in the run's language, rather than `failure.message`, which stays English. In a view for any class but `FatalError`, pass it through `style.escape`, as core's default text does; only a `FatalError`'s message is marked text. Under [`localization()`](https://github.com/dbtlr/loomcli/blob/typescript/v0.23.0/docs/plugins/localization.md), core renders Loom's own sentences in the operator's language, while the failure form, codes, JSON, and the log record stay English. Your own sentences print as written unless you register a message module and say them through phrases, under [Localization](https://github.com/dbtlr/loomcli/blob/typescript/v0.23.0/docs/core/localization.md#phrases).
- A view cannot change the exit code, which is a fact of the class.
- A defect never reaches an override in a development build. In a distributed build, `override(InternalError, …)` replaces the generic message for a defect. A declaration fault that reaches a run is a `DeclarationError`, which does not extend `InternalError`, so replace its message with `override(DeclarationError, …)`.
- Under `run()`, when the view a failed run reads declares a media type that a [failure encoder](https://github.com/dbtlr/loomcli/blob/typescript/v0.23.0/docs/core/failure-views.md#failure-encoders) answers, such as the formatter's `application/json`, the encoder writes the failure form on stderr and no view renders. A failed run reads the view a middleware assigned, as `--format json` does, else an invocation's starting view, else the declared default. It never reads the piped view. So a script that asked for `--format json` reads JSON on failure too, and a run that prints JSON in a pipe only through its piped view writes the failure's text.

## Print Loom's text in a view that replaces its own

When you replace a view of a plugin or a prompt, some of its data is a sentence of Loom's: the `notes` of `serviceInstall`, `serviceStatus`, `skillStatus`, and `agentHookStatus`, the `issue` of `questionFrame` and `questionLine`, the `hint` of a `refine` row, and the `answer` of a confirm question's `answeredLine`. The data is English, so its JSON is the same in every locale. Read it through `localizedText(data, member, context)`, which answers the run's language. A view that reads the member directly stays in English, with no warning.

```ts
import { escapeControlCharacters, localizedText, override } from "@loomcli/core";
import { serviceStatus } from "@loomcli/plugins/service/views";

export const briefStatus = override(serviceStatus, {
  render: (status, context) =>
    [`${status.label}: ${status.state}`, ...localizedText(status, "notes", context)]
      .map((line) => `${context.style.escape(escapeControlCharacters(line))}\n`)
      .join(""),
});
```

- Pass the data the view received. A spread keeps the translations of its lists and loses those of its strings, and a list you filter or map loses its own. To hand a changed copy to Loom's view, put the translated text in the copy.
- Test it with a whole run: install `localization()` with a phrasebook and set `mockProcess({ locale: 'de-DE' })`.
- Data you make yourself, for a view of your own or to draw one of Loom's, carries a translation only when you make it with `phrasedData` from phrases of your own, under [Translated text in a view's data](https://github.com/dbtlr/loomcli/blob/typescript/v0.23.0/docs/core/localization.md#translated-text-in-a-views-data).

## Write the message in the failure voice

Every operator message says what went wrong and what to do instead. [Failure message voice](https://github.com/dbtlr/loomcli/blob/typescript/v0.23.0/docs/core/failures.md#failure-message-voice) states the rules Loom's own messages follow; Loom cannot check yours, so apply them yourself:

- Name the specific thing in the first part, such as the path, the file, or the key, and give an action or the accepted form in the second: `Path not found: "user.nme". Run doc keys to list the keys at the root.`
- Repeat an input's value only when you know it is not a secret, and pass what you repeat through `escapeControlCharacters`, and, in a `FatalError`'s message, then `style.escape`.
- Quote no text you did not write, such as a cause's message, an engine reason, or a stack. It can leak a path or a value, it changes between runtimes, and it gives the operator no step to take.
- Give a defect no operator message of your own. The operator cannot fix it, so let core report it.
