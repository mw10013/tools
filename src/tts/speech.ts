import { randomUUID } from "node:crypto";
import {
  link,
  lstat,
  mkdir,
  open,
  readdir,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, resolve } from "node:path";

import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

/**
 * The supported models, by the name the CLI takes; `aura-2` means English. Voices are the
 * feminine English voices Cloudflare serves for each model, and help and validation read the
 * same lists. Estimates use the published per-character rates.
 *
 * @see https://developers.cloudflare.com/workers-ai/models/aura-1/
 * @see https://developers.cloudflare.com/workers-ai/models/aura-2-en/
 * @see https://developers.deepgram.com/docs/tts-models
 * @see https://developers.cloudflare.com/workers-ai/platform/pricing/
 */
export const MODELS = {
  "aura-1": {
    id: "@cf/deepgram/aura-1",
    voices: ["asteria", "athena", "hera", "luna", "stella"],
    neuronsPerCharacter: 1.36364,
    usdPerCharacter: 0.000015,
  },
  "aura-2": {
    id: "@cf/deepgram/aura-2-en",
    voices: [
      "amalthea",
      "andromeda",
      "asteria",
      "athena",
      "aurora",
      "callista",
      "cora",
      "cordelia",
      "delia",
      "electra",
      "harmonia",
      "helena",
      "hera",
      "iris",
      "janus",
      "juno",
      "luna",
      "minerva",
      "ophelia",
      "pandora",
      "phoebe",
      "thalia",
      "theia",
      "vesta",
    ],
    neuronsPerCharacter: 2.72727,
    usdPerCharacter: 0.00003,
  },
} as const;

type ModelName = keyof typeof MODELS;
export const MODEL_NAMES = Object.keys(MODELS) as readonly ModelName[];
export const VOICES: readonly string[] = [
  ...new Set(Object.values(MODELS).flatMap((model) => model.voices)),
];

/** Every request's ceiling: past it the request is abandoned, though it may still be charged. */
const DEADLINE_MS = 60_000;

const MAX_AUDIO_BYTES = 10 * 1024 * 1024;

export class SpeechError extends Schema.TaggedError<SpeechError>()(
  "SpeechError",
  {
    message: Schema.String,
  },
) {}

/** Unicode code points, not UTF-16 units: what the length rule and the estimates count. */
export const countCharacters = (text: string): number =>
  // oxlint-disable-next-line typescript/no-misused-spread -- code points are the unit counted
  [...text].length;

export const SpeechText = Schema.String.check(
  Schema.makeFilter(
    (text: string) => /\S/u.test(text) || "text must contain non-whitespace",
  ),
  Schema.makeFilter(
    (text: string) =>
      countCharacters(text) <= 500 || "text must be at most 500 code points",
  ),
);

const AccountId = Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/iu));
export const speechAccount = Config.schema(
  AccountId,
  "CLOUDFLARE_ACCOUNT_ID",
).pipe(
  Effect.mapError(
    () =>
      new SpeechError({
        message: "Set CLOUDFLARE_ACCOUNT_ID to a 32-character hexadecimal ID.",
      }),
  ),
);

export const speechToken = Config.Redacted("CLOUDFLARE_API_TOKEN").pipe(
  Effect.mapError(
    () =>
      new SpeechError({
        message: "Set CLOUDFLARE_API_TOKEN in the environment.",
      }),
  ),
  Effect.filterOrFail(
    (token) => /\S/u.test(Redacted.value(token)),
    () => new SpeechError({ message: "CLOUDFLARE_API_TOKEN is blank." }),
  ),
);

export const estimate = (model: ModelName, characters: number) => ({
  estimatedNeurons:
    Math.round(characters * MODELS[model].neuronsPerCharacter * 100) / 100,
  estimatedUsd: characters * MODELS[model].usdPerCharacter,
});

const readAudio = async (response: Response): Promise<Uint8Array> => {
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (response.body) {
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > MAX_AUDIO_BYTES)
        throw new SpeechError({
          message: "Audio exceeds the local 10 MiB limit.",
        });
      chunks.push(chunk);
    }
  }
  if (!size)
    throw new SpeechError({
      message: "Cloudflare returned an empty audio body.",
    });
  return Buffer.concat(chunks, size);
};

const isCode = (error: unknown, code: string) =>
  error instanceof Error && "code" in error && error.code === code;

/**
 * Speaks `text` into the MP3 at `output`, with a `.metadata.json` sidecar.
 *
 * Every request is metered, so: one request and never a retry; a timeout or transport failure says
 * it may have been charged; `output` is refused before the request if it exists, and published
 * by a hard link from a staging file, so a race never overwrites either. Failures carry fixed
 * messages, since a raw transport error can carry the token.
 */
export const synthesize = Effect.fn("Tts.synthesize")(function* (options: {
  readonly account: string;
  readonly token: Redacted.Redacted;
  readonly model: ModelName;
  readonly speaker: string;
  readonly text: string;
  readonly output: string;
}) {
  const { account, token, model, speaker, text, output } = options;
  return yield* Effect.tryPromise({
    try: async (signal) => {
      const staging = resolve(dirname(output), `.speech-${randomUUID()}.part`);
      await mkdir(dirname(output), { recursive: true });
      const existing = await lstat(output).catch((error: unknown) => {
        if (!isCode(error, "ENOENT")) throw error;
      });
      if (existing)
        throw new SpeechError({
          message: `${output} already exists; choose another path.`,
        });
      await (await open(staging, "wx", 0o600)).close();
      try {
        const started = performance.now();
        const deadline = AbortSignal.timeout(DEADLINE_MS);
        let bytes: Uint8Array;
        let ray: string | null;
        try {
          const response = await fetch(
            `https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${MODELS[model].id}`,
            {
              method: "POST",
              redirect: "error",
              signal: AbortSignal.any([signal, deadline]),
              headers: {
                Authorization: `Bearer ${Redacted.value(token)}`,
                "Content-Type": "application/json",
                Accept: "audio/mpeg",
              },
              body: JSON.stringify({ text, speaker, encoding: "mp3" }),
            },
          );
          if (!response.ok) {
            await response.body?.cancel();
            throw new SpeechError({
              message: `Cloudflare returned HTTP ${String(response.status)}. Check credentials, permissions, or service availability; no retry was sent.`,
            });
          }
          if (
            response.headers
              .get("content-type")
              ?.split(";")[0]
              ?.trim()
              .toLowerCase() !== "audio/mpeg"
          ) {
            await response.body?.cancel();
            throw new SpeechError({
              message:
                "Cloudflare did not return audio/mpeg; no audio file was published.",
            });
          }
          ray = response.headers.get("cf-ray");
          bytes = await readAudio(response);
        } catch (error) {
          if (error instanceof SpeechError) throw error;
          throw new SpeechError({
            message: deadline.aborted
              ? "Speech request exceeded 60 seconds. It may have been charged; no retry was sent."
              : "Speech transport failed. It may have been charged; no retry was sent.",
          });
        }

        try {
          await writeFile(staging, bytes);
          await link(staging, output);
        } catch {
          throw new SpeechError({
            message:
              "Audio was received but could not be published without overwriting. The request may have been charged.",
          });
        }
        const metadata = {
          createdAt: new Date().toISOString(),
          output,
          model: MODELS[model].id,
          speaker,
          text,
          characters: countCharacters(text),
          bytes: bytes.byteLength,
          elapsedMs: Math.round(performance.now() - started),
          cfRay: ray,
        };
        const metadataSaved = await writeFile(
          output.replace(/\.mp3$/u, ".metadata.json"),
          `${JSON.stringify(metadata, null, 2)}\n`,
          { flag: "wx", mode: 0o600 },
        ).then(
          () => true,
          () => false,
        );
        return { ...metadata, metadataSaved };
      } finally {
        await unlink(staging).catch(() => null);
      }
    },
    catch: (error) =>
      error instanceof SpeechError
        ? error
        : new SpeechError({
            message: "Cannot prepare the output directory and staging file.",
          }),
  });
});

const speechExcerpt = (text: string): string => {
  const slug = text
    .normalize("NFC")
    .toLowerCase()
    .replaceAll(/['’]/gu, "")
    .replaceAll(/[^\p{L}\p{M}\p{N}]+/gu, "-")
    .replaceAll(/^-|-$/gu, "");
  // oxlint-disable-next-line typescript/no-misused-spread -- the cut is at 80 code points
  const points = [...slug];
  if (points.length <= 80) return slug || "speech";
  const prefix = points.slice(0, 80).join("");
  if (points[80] === "-") return prefix;
  const boundary = prefix.lastIndexOf("-");
  return boundary > 0 ? prefix.slice(0, boundary) : prefix;
};

const readFolders = async (root: string) => {
  const entries = await readdir(root, { withFileTypes: true }).catch(
    (error: unknown) => {
      if (isCode(error, "ENOENT")) return [];
      throw error;
    },
  );
  return entries.flatMap((entry) => {
    const match =
      entry.isDirectory() &&
      /^(?<day>\d{8})-(?<sequence>\d+)-/u.exec(entry.name);
    return match
      ? [
          {
            name: entry.name,
            day: Number(match.groups?.day),
            sequence: Number(match.groups?.sequence),
          },
        ]
      : [];
  });
};

// Folders are numbered by UTC date, then one past that day's highest number.
export const recordingOutput = async (
  root: string,
  text: string,
  reserve: boolean,
): Promise<string> => {
  const day = new Date().toISOString().slice(0, 10).replaceAll("-", "");
  const excerpt = speechExcerpt(text);
  if (reserve) await mkdir(root, { recursive: true });
  const highest = (await readFolders(root)).reduce(
    (maximum, entry) =>
      entry.day === Number(day) ? Math.max(maximum, entry.sequence) : maximum,
    0,
  );
  const folder = resolve(
    root,
    `${day}-${String(highest + 1).padStart(2, "0")}-${excerpt}`,
  );
  if (reserve) await mkdir(folder);
  return resolve(folder, `${excerpt}.mp3`);
};

export const latestRecording = async (
  root: string,
  sequence?: number,
): Promise<string> => {
  const candidates = (await readFolders(root))
    .filter((entry) => sequence === undefined || entry.sequence === sequence)
    .toSorted(
      (a, b) =>
        b.day - a.day ||
        b.sequence - a.sequence ||
        b.name.localeCompare(a.name),
    );
  for (const folder of candidates) {
    const audio = (
      await readdir(resolve(root, folder.name), { withFileTypes: true })
    )
      .filter((file) => file.isFile() && file.name.endsWith(".mp3"))
      .map((file) => file.name)
      .toSorted()[0];
    if (audio !== undefined) return resolve(root, folder.name, audio);
  }
  throw new Error("No recording found");
};
