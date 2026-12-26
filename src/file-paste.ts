// Files copied on this computer and pasted into the remote one. The app sends them; here is
// when, what is shown meanwhile, and the paste on the other side once they have arrived.
import type { LocalFiles } from "./clipboard-sync";

export type SendResult = { ok: true } | { ok: false; error?: string };
export interface FilePasteDeps {
  // Resolves when the files are the remote clipboard; no error when it was cancelled.
  send(target: string, files: string, again: boolean): Promise<SendResult>;
  cancel(): void;
  // `fraction` is how much has arrived; undefined takes the progress away.
  progress(text?: string, fraction?: number): void;
  notify(text: string): void;
  setTimeout(callback: () => void, ms: number): unknown;
}
export interface PasteInto {
  target: string;
  // Whether the remote clipboard holds the files now.
  done(sent: boolean): void;
  // Presses the paste keys of the remote computer.
  paste(): void;
}

interface Job {
  files: string;
  into: PasteInto;
  // The person has pressed something else since.
  moved: boolean;
  shown: boolean;
}

export const PASTE_AGAIN =
  "파일을 보냈습니다. 붙여넣을 곳에서 한 번 더 붙여넣으세요";
// A paste that is done sooner shows no progress.
export const SHOW_AFTER_MS = 400;
// A key whose keyup never came does not hold the paste back for longer.
export const KEYS_UP_MS = 2000;

export function createFilePaste(deps: FilePasteDeps) {
  // The keys held down on this computer.
  const down = new Set<string>();
  let keysUp: (() => void) | undefined;
  let job: Job | undefined;

  const label = (files: LocalFiles) =>
    files.count === 1 ? "파일 보내는 중" : `파일 ${files.count}개 보내는 중`;

  return {
    // `again`: the remote clipboard still holds the files sent last, so that they go only if
    // they have changed.
    async start(files: LocalFiles, again: boolean, into: PasteInto) {
      // The paste keys once more, maybe elsewhere: that is where the files go.
      if (job?.files === files.id) return void (job.moved = false);
      const mine: Job = { files: files.id, into, moved: false, shown: false };
      job = mine;
      deps.setTimeout(() => {
        if (job !== mine) return;
        mine.shown = true;
        deps.progress(label(files), 0);
      }, SHOW_AFTER_MS);
      let result: SendResult;
      try {
        result = await deps.send(into.target, files.id, again);
      } catch {
        result = { ok: false, error: "파일을 보내지 못했습니다" };
      }
      if (job !== mine) return;
      // The paste keys are often still down. Pressed now, they would come up on the remote
      // computer under the person's fingers, and a repeating V would type itself.
      if (result.ok && !mine.moved && down.size)
        await new Promise<void>((resolve) => {
          keysUp = resolve;
          deps.setTimeout(resolve, KEYS_UP_MS);
        });
      if (job !== mine) return;
      job = undefined;
      deps.progress();
      into.done(result.ok);
      if (!result.ok) return void (result.error && deps.notify(result.error));
      if (mine.moved) deps.notify(PASTE_AGAIN);
      else into.paste();
    },
    progress(sent: number, total: number) {
      if (job?.shown) deps.progress(undefined, total ? sent / total : 1);
    },
    // The session is over, or the person gave it up.
    cancel() {
      const given = job;
      if (!given) return;
      job = undefined;
      deps.progress();
      deps.cancel();
      given.into.done(false);
    },
    // What the person does meanwhile: a key or a click may have moved the place to paste to.
    keydown(event: { code: string; repeat: boolean }) {
      if (event.repeat) return;
      down.add(event.code);
      if (job) job.moved = true;
    },
    keyup(event: { code: string }) {
      down.delete(event.code);
      // Browsers on a Mac send no keyup for a key pressed with Command.
      if (event.code.startsWith("Meta")) down.clear();
      if (!down.size) keysUp?.();
    },
    pointerdown() {
      if (job) job.moved = true;
    },
    blur() {
      down.clear();
      keysUp?.();
    },
  };
}
